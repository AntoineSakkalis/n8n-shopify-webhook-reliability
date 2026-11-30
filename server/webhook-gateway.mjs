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
import { normalizeShopifyOrder } from './shopify-order.mjs';

const AUDIT_LOG_LIMIT = 1000;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Signs raw bytes (Buffer). A string is signed as its UTF-8 bytes. */
export function signWebhookPayload(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

export function verifyWebhookHmac(rawBody, receivedSignature, secret) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) return false;
  if (typeof receivedSignature !== 'string' || !receivedSignature || !secret) return false;
  const expected = Buffer.from(signWebhookPayload(rawBody, secret), 'utf8');
  const received = Buffer.from(receivedSignature, 'utf8');
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

/** Only 429, 5xx and network failures (0) may succeed later. 400, 409 and 422 never will. */
export function isTransientStatus(status) {
  return status === 0 || status === 429 || status >= 500;
}

/**
 * Node reference prototype of the reliability rules that the n8n workflows implement.
 * It is NOT the n8n stack: its state is one JSON file, and it attempts the delivery before
 * answering HTTP (the n8n workflow persists, answers 200, then delivers).
 */
export function createWebhookGateway({
  port = 0,
  host = '127.0.0.1',
  erpBaseUrl,
  webhookSecret,
  stateFile,
  maxRetries = 3,
  retryBaseDelayMs = 20,
  erpTimeoutMs = 5000,
  maxBodyBytes = 256 * 1024,
  maxAttempts = 5,
}) {
  if (!webhookSecret) throw new Error('webhookSecret is required');

  const state = loadJsonState(stateFile, {
    createDefault: () => ({ processedKeys: {}, dlq: [], auditLog: [] }),
    isValid: (s) =>
      isPlainObject(s) &&
      isPlainObject(s.processedKeys) &&
      Array.isArray(s.dlq) &&
      Array.isArray(s.auditLog),
  });
  const persist = () => saveJsonState(stateFile, state);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function audit(entry) {
    state.auditLog.push({ ts: new Date().toISOString(), ...entry });
    if (state.auditLog.length > AUDIT_LOG_LIMIT) {
      state.auditLog.splice(0, state.auditLog.length - AUDIT_LOG_LIMIT);
    }
  }

  // One lock per idempotency key, shared by webhook reception and DLQ replay.
  const keyLocks = new Map();
  async function withKeyLock(key, task) {
    const current = (keyLocks.get(key) ?? Promise.resolve()).then(task);
    const tail = current.catch(() => {});
    keyLocks.set(key, tail);
    try {
      return await current;
    } finally {
      if (keyLocks.get(key) === tail) keyLocks.delete(key);
    }
  }

  async function deliverToErp(order, maxTries) {
    let status = 0;
    let error = 'UNKNOWN';

    for (let attempt = 1; attempt <= maxTries; attempt += 1) {
      try {
        const res = await fetch(`${erpBaseUrl}/erp/orders`, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(erpTimeoutMs),
          headers: { 'content-type': 'application/json', 'idempotency-key': order.idempotencyKey },
          body: JSON.stringify({
            orderId: order.externalOrderId,
            amountCents: order.amountCents,
            currency: order.currency,
          }),
        });
        status = res.status;
        error = `HTTP_${status}`;
        if (status === 200 || status === 201) {
          return { ok: true, status, attempts: attempt, data: await res.json() };
        }
        await res.arrayBuffer();
      } catch (err) {
        status = 0;
        error =
          err.name === 'TimeoutError' ? 'ERP_TIMEOUT' : `NETWORK_${err.cause?.code ?? err.name}`;
      }

      if (!isTransientStatus(status)) {
        return { ok: false, status, attempts: attempt, error, retryable: false };
      }
      if (attempt < maxTries) await sleep(retryBaseDelayMs * 2 ** (attempt - 1));
    }

    return { ok: false, status, attempts: maxTries, error, retryable: true };
  }

  function markProcessed(order, delivery) {
    state.processedKeys[order.idempotencyKey] = {
      externalOrderId: order.externalOrderId,
      erpRecordId: delivery.data?.record?.erpRecordId ?? null,
      erpStatus: delivery.data?.status ?? 'OK',
      committedAt: new Date().toISOString(),
    };
  }

  function receive(order) {
    const { idempotencyKey, externalOrderId, eventId } = order;

    return withKeyLock(idempotencyKey, async () => {
      if (Object.hasOwn(state.processedKeys, idempotencyKey)) {
        audit({ externalOrderId, eventId, outcome: 'DUPLICATE_SKIPPED' });
        persist();
        return { httpStatus: 200, body: { status: 'DUPLICATE_SKIPPED', idempotencyKey } };
      }
      // Already captured: only a controlled replay may deliver it from now on.
      if (state.dlq.some((d) => d.idempotencyKey === idempotencyKey)) {
        audit({ externalOrderId, eventId, outcome: 'ALREADY_IN_DLQ' });
        persist();
        return { httpStatus: 200, body: { status: 'ALREADY_IN_DLQ', idempotencyKey } };
      }

      const delivery = await deliverToErp(order, maxRetries);
      if (delivery.ok) {
        const recovered = delivery.data?.status === 'ALREADY_EXISTS';
        markProcessed(order, delivery);
        audit({
          externalOrderId,
          eventId,
          outcome: recovered ? 'RECOVERED_IDEMPOTENT' : 'COMMITTED',
          attempts: delivery.attempts,
        });
        persist();
        const { erpRecordId } = state.processedKeys[idempotencyKey];
        return {
          httpStatus: 201,
          body: { status: 'COMMITTED', erpRecordId, attempts: delivery.attempts },
        };
      }

      state.dlq.push({
        dlqId: `DLQ-${String(state.dlq.length + 1).padStart(3, '0')}`,
        idempotencyKey,
        externalOrderId,
        amountCents: order.amountCents,
        currency: order.currency,
        eventId,
        status: 'pending',
        retryable: delivery.retryable,
        attempts: 0,
        maxAttempts,
        lastStatus: delivery.status,
        lastError: delivery.error,
        createdAt: new Date().toISOString(),
      });
      audit({ externalOrderId, eventId, outcome: 'ENQUEUED_DLQ', lastError: delivery.error });
      persist();
      return {
        httpStatus: 202,
        body: {
          status: 'ENQUEUED_DLQ',
          idempotencyKey,
          lastError: delivery.error,
          retryable: delivery.retryable,
          attempts: delivery.attempts,
        },
      };
    });
  }

  function replayOne(item, seenAttempts) {
    return withKeyLock(item.idempotencyKey, async () => {
      // A concurrent replay may have handled this row while we waited for the lock.
      if (item.status !== 'pending' || item.attempts !== seenAttempts) return 'skipped';

      // Counted and persisted before the call: a crash mid-replay still consumes the attempt.
      item.attempts += 1;
      persist();

      const delivery = await deliverToErp(item, 1);
      item.lastStatus = delivery.status;
      if (delivery.ok) {
        item.status = 'replayed';
        item.lastError = null;
        item.replayedAt = new Date().toISOString();
        markProcessed(item, delivery);
      } else {
        item.lastError = delivery.error;
        item.retryable = delivery.retryable;
        if (item.attempts >= item.maxAttempts) {
          item.status = 'discarded';
          item.discardedAt = new Date().toISOString();
        }
      }

      const result = delivery.ok ? 'replayed' : item.status === 'discarded' ? 'discarded' : 'failed';
      audit({
        externalOrderId: item.externalOrderId,
        dlqId: item.dlqId,
        outcome: `DLQ_REPLAY_${result.toUpperCase()}`,
        attempts: item.attempts,
      });
      persist();
      return result;
    });
  }

  async function replayDlq() {
    const candidates = state.dlq
      .filter((d) => d.status === 'pending' && d.retryable)
      .map((item) => ({ item, seenAttempts: item.attempts }));

    const counts = { replayed: 0, failed: 0, discarded: 0, skipped: 0 };
    for (const { item, seenAttempts } of candidates) {
      counts[await replayOne(item, seenAttempts)] += 1;
    }
    return {
      replayedCount: counts.replayed,
      failedCount: counts.failed,
      discardedCount: counts.discarded,
      skippedCount: counts.skipped,
      remainingPending: state.dlq.filter((d) => d.status === 'pending').length,
    };
  }

  async function receiveWebhook(req, res) {
    const rawBody = await readRawBody(req, maxBodyBytes);

    // HMAC on the exact bytes received, before any decoding or parsing.
    if (!verifyWebhookHmac(rawBody, req.headers['x-shopify-hmac-sha256'], webhookSecret)) {
      return sendJson(res, 401, { error: 'INVALID_HMAC_SIGNATURE' });
    }

    let payload;
    try {
      payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON' });
    }

    const normalized = normalizeShopifyOrder(req.headers, payload);
    if (!normalized.ok) return sendJson(res, 400, { error: normalized.reason });

    const result = await receive(normalized.event);
    return sendJson(res, result.httpStatus, result.body);
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        processedCount: Object.keys(state.processedKeys).length,
        pendingDlq: state.dlq.filter((d) => d.status === 'pending').length,
      });
    }
    if (req.method === 'GET' && url.pathname === '/state') return sendJson(res, 200, state);
    if (req.method === 'POST' && url.pathname === '/webhooks/shopify-order') {
      return receiveWebhook(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/dlq/replay') {
      return sendJson(res, 200, await replayDlq());
    }
    return sendJson(res, 404, { error: 'NOT_FOUND' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (err instanceof PayloadTooLargeError) return rejectOversizedBody(req, res);
      console.error(JSON.stringify({ service: 'webhook-gateway', error: err.message }));
      return sendJson(res, 500, { error: 'INTERNAL' });
    });
  });

  return {
    start: async () => ({ host, port: await listen(server, port, host), erpBaseUrl, stateFile }),
    stop: async () => {
      if (server.listening) await closeServer(server);
    },
  };
}

if (isMainModule(import.meta.url)) {
  const { env } = process;
  runCli('webhook-gateway', () =>
    createWebhookGateway({
      port: Number(env.GATEWAY_PORT ?? 4100),
      host: env.HOST || '127.0.0.1',
      erpBaseUrl: env.ERP_BASE_URL ?? 'http://127.0.0.1:4101',
      webhookSecret: env.WEBHOOK_SECRET ?? 'synthetic_demo_secret_change_me',
      stateFile: env.GATEWAY_STATE ?? path.resolve('data/gateway-state.json'),
    }),
  );
}
