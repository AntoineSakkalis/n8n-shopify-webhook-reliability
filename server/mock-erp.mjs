import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { loadJsonState, saveJsonState } from './durable-json.mjs';
import {
  closeServer,
  listen,
  PayloadTooLargeError,
  readRawBody,
  rejectOversizedBody,
  runCli,
  sendJson,
} from './http-utils.mjs';
import { isMainModule } from './is-main.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const HTTP_FAULTS = new Set(['400', '409', '422', '429', '500', '503']);
const FAULT_MODES = new Set([...HTTP_FAULTS, 'write-then-drop', 'drop-before-write', 'hang']);

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Mock target API (zero dependencies). Two separate listeners:
 *
 * - Data plane: what an integration may call. `POST /erp/orders` deduplicates on the
 *   `Idempotency-Key` HEADER only. Neither the body nor `orderId` is a fallback, so a caller that
 *   loses the header, or changes its value between two tries, creates a visible error or duplicate.
 * - Control plane (optional, own port, token required): fault injection and call log for tests.
 *   Nothing on the data plane can trigger a fault.
 *
 * Records, faults and the call log are persisted, so counts stay exact across a restart.
 */
export function createMockErpServer({
  port = 0,
  host = '127.0.0.1',
  dataFile,
  control = null,
  commitLatencyMs = 0,
}) {
  if (control && !control.token) throw new Error('The control plane requires a token');

  const state = loadJsonState(dataFile, {
    createDefault: () => ({ records: [], faults: {}, calls: [] }),
    isValid: (s) =>
      isPlainObject(s) &&
      Array.isArray(s.records) &&
      Array.isArray(s.calls) &&
      isPlainObject(s.faults),
  });
  const persist = () => saveJsonState(dataFile, state);
  const inFlightKeys = new Set();

  /** Consumes one occurrence of the fault armed for this order ("*" targets every order). */
  function takeFault(orderId) {
    const slot = Object.hasOwn(state.faults, orderId) ? orderId : '*';
    if (!Object.hasOwn(state.faults, slot)) return 'none';
    const fault = state.faults[slot];
    if (fault.remaining !== null) {
      fault.remaining -= 1;
      if (fault.remaining <= 0) delete state.faults[slot];
    }
    return fault.mode;
  }

  async function createOrder(req, res) {
    let body;
    try {
      body = JSON.parse((await readRawBody(req, MAX_BODY_BYTES)).toString('utf8'));
    } catch (err) {
      if (err instanceof PayloadTooLargeError) return rejectOversizedBody(req, res);
      return sendJson(res, 400, { error: 'INVALID_JSON' });
    }

    const idempotencyKey = String(req.headers['idempotency-key'] ?? '').trim();
    const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : '';
    const call = {
      seq: state.calls.length + 1,
      at: new Date().toISOString(),
      orderId,
      idempotencyKey: idempotencyKey || null,
      bodyCarriesKey: isPlainObject(body) && 'idempotencyKey' in body,
      fault: 'none',
      status: null,
    };
    state.calls.push(call);

    const reply = (status, payload) => {
      call.status = status;
      persist();
      sendJson(res, status, payload);
    };

    if (!idempotencyKey) return reply(400, { error: 'MISSING_IDEMPOTENCY_KEY' });

    const { amountCents, currency } = body ?? {};
    const isValidOrder =
      orderId !== '' &&
      Number.isSafeInteger(amountCents) &&
      amountCents >= 0 &&
      typeof currency === 'string' &&
      /^[A-Z]{3}$/.test(currency);
    if (!isValidOrder) return reply(422, { error: 'INVALID_ORDER' });

    call.fault = takeFault(orderId);
    if (HTTP_FAULTS.has(call.fault)) {
      return reply(Number(call.fault), { error: `INJECTED_FAULT_${call.fault}` });
    }
    if (call.fault === 'drop-before-write' || call.fault === 'hang') {
      call.status = 0;
      persist();
      if (call.fault === 'drop-before-write') req.socket.destroy();
      return undefined; // "hang": the caller's own timeout has to end the request.
    }

    const existing = state.records.find((r) => r.idempotencyKey === idempotencyKey);
    if (existing) {
      const isSameOrder =
        existing.orderId === orderId &&
        existing.amountCents === amountCents &&
        existing.currency === currency;
      return isSameOrder
        ? reply(200, { status: 'ALREADY_EXISTS', record: existing })
        : reply(422, { error: 'IDEMPOTENCY_KEY_REUSED' });
    }
    if (inFlightKeys.has(idempotencyKey)) {
      return reply(409, { error: 'CONCURRENT_IN_FLIGHT_CONFLICT' });
    }

    inFlightKeys.add(idempotencyKey);
    try {
      if (commitLatencyMs > 0) await new Promise((r) => setTimeout(r, commitLatencyMs));
      const record = {
        erpRecordId: `ERP-${String(state.records.length + 1).padStart(4, '0')}`,
        orderId,
        amountCents,
        currency,
        idempotencyKey,
        createdAt: new Date().toISOString(),
      };
      state.records.push(record);

      if (call.fault === 'write-then-drop') {
        // The order is committed, but the caller never learns it.
        call.status = 0;
        persist();
        req.socket.destroy();
        return undefined;
      }
      return reply(201, { status: 'CREATED', record });
    } finally {
      inFlightKeys.delete(idempotencyKey);
    }
  }

  async function handleData(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, recordCount: state.records.length });
    }
    if (req.method === 'GET' && url.pathname === '/erp/orders') {
      return sendJson(res, 200, { records: state.records });
    }
    if (req.method === 'POST' && url.pathname === '/erp/orders') return createOrder(req, res);
    return sendJson(res, 404, { error: 'NOT_FOUND' });
  }

  const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();

  async function handleControl(req, res) {
    const token = req.headers['x-control-token'] ?? '';
    if (!crypto.timingSafeEqual(sha256(token), sha256(control.token))) {
      return sendJson(res, 401, { error: 'INVALID_CONTROL_TOKEN' });
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/control/calls') {
      const orderId = url.searchParams.get('orderId');
      const calls = orderId ? state.calls.filter((c) => c.orderId === orderId) : state.calls;
      return sendJson(res, 200, { count: calls.length, calls });
    }
    if (req.method === 'POST' && url.pathname === '/control/faults') {
      const body = JSON.parse((await readRawBody(req, MAX_BODY_BYTES)).toString('utf8'));
      const { orderId, mode, times = 1 } = body;
      const isValid =
        typeof orderId === 'string' &&
        orderId !== '' &&
        FAULT_MODES.has(mode) &&
        (times === null || (Number.isInteger(times) && times > 0));
      if (!isValid) return sendJson(res, 400, { error: 'INVALID_FAULT' });
      state.faults[orderId] = { mode, remaining: times };
      persist();
      return sendJson(res, 200, { orderId, ...state.faults[orderId] });
    }
    if (req.method === 'DELETE' && url.pathname === '/control/faults') {
      state.faults = {};
      persist();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'NOT_FOUND' });
  }

  const guard = (handler) => (req, res) => {
    handler(req, res).catch((err) => {
      sendJson(res, 500, { error: 'INTERNAL', detail: err.message });
    });
  };
  const dataServer = http.createServer(guard(handleData));
  const controlServer = control ? http.createServer(guard(handleControl)) : null;

  return {
    async start() {
      const info = { host, port: await listen(dataServer, port, host), dataFile };
      if (controlServer) {
        info.controlPort = await listen(controlServer, control.port ?? 0, host);
      }
      return info;
    },
    async stop() {
      const servers = [dataServer, controlServer].filter((s) => s?.listening);
      await Promise.all(servers.map(closeServer));
    },
  };
}

if (isMainModule(import.meta.url)) {
  const { env } = process;
  runCli('mock-erp', () =>
    createMockErpServer({
      port: Number(env.MOCK_ERP_PORT ?? 4101),
      host: env.HOST || '127.0.0.1',
      dataFile: env.MOCK_ERP_DATA ?? path.resolve('data/erp-db.json'),
      // Without a token, the control plane does not exist at all.
      control: env.MOCK_ERP_CONTROL_TOKEN
        ? { port: Number(env.MOCK_ERP_CONTROL_PORT ?? 4102), token: env.MOCK_ERP_CONTROL_TOKEN }
        : null,
    }),
  );
}
