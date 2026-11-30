/**
 * End-to-end proof against the REAL stack of docker-compose.yml: n8n on :5678, PostgreSQL, mock ERP.
 * Nothing is simulated on the n8n side: webhooks go through HTTP, states are read with psql.
 *
 *   docker compose up -d && npm run test:docker
 *
 * Needs the docker CLI. Truncates the proof tables of the local stack before running.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signWebhookPayload } from '../server/webhook-gateway.mjs';
import { shopifyHeaders, shopifyOrder } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const env = process.env;
const N8N_URL = env.N8N_URL ?? 'http://localhost:5678';
const ERP_URL = env.ERP_URL ?? 'http://localhost:4101';
const CONTROL_URL = env.ERP_CONTROL_URL ?? 'http://localhost:4102';
const SECRET = env.SHOPIFY_WEBHOOK_SECRET ?? 'synthetic_hmac_secret_local_only';
const CONTROL_TOKEN = env.MOCK_ERP_CONTROL_TOKEN ?? 'synthetic_control_token_local_only';
const REPLAY_TOKEN = env.DLQ_REPLAY_TOKEN ?? 'synthetic_replay_token_local_only';

const SHOPIFY_TIMEOUT_MS = 5000;
const ACK_BUDGET_MS = Number(env.E2E_ACK_BUDGET_MS ?? 500);
const STARTUP_TIMEOUT_MS = 240_000;

// ------------------------------------------------------------------------------ infrastructure

const docker = (...args) =>
  execFileSync('docker', args, { cwd: ROOT, encoding: 'utf8', timeout: 120_000 }).trim();
const compose = (...args) => docker('compose', ...args);
const psql = (statement) =>
  compose(
    ...['exec', '-T', 'postgres', 'psql', '-U', 'n8n_proof', '-d', 'n8n_proof'],
    ...['-v', 'ON_ERROR_STOP=1', '-qtA', '-c', statement],
  );
const rows = (query) => JSON.parse(psql(`SELECT COALESCE(json_agg(t), '[]') FROM (${query}) AS t`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, probe, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await probe();
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
    }
    await sleep(250);
  }
}

const WEBHOOK_URL = `${N8N_URL}/webhook/shopify-order-paid`;
const post = async (body, headers, url = WEBHOOK_URL) => {
  const startedAt = performance.now();
  const res = await fetch(url, {
    method: 'POST',
    body,
    headers,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  const ms = performance.now() - startedAt;
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not every n8n answer is JSON (403 of the header authentication).
  }
  return { status: res.status, body: parsed, ms };
};

const waitForN8n = () =>
  waitFor(
    'n8n readiness and webhook registration',
    async () => {
      const ready = await fetch(`${N8N_URL}/healthz/readiness`);
      if (!ready.ok) return false;
      // 404 until the production webhook is registered, then 401: the request is unsigned.
      const { status } = await post('{}', { 'content-type': 'application/json' });
      return status === 401;
    },
    STARTUP_TIMEOUT_MS,
  );
const waitForErp = () =>
  waitFor('mock ERP', async () => (await fetch(`${ERP_URL}/health`)).ok, 60_000);

// ------------------------------------------------------------------------------ domain helpers

const RUN = Date.now();
let sequence = 0;
/** Unique per run, and below 2^53. */
const newOrderId = () => {
  sequence += 1;
  return RUN * 100 + sequence;
};
const expectedOrders = new Map();

function signed(order, options = {}) {
  const raw = Buffer.from(JSON.stringify(order));
  const eventId = options.eventId ?? `evt-${order.id}`;
  return { raw, headers: shopifyHeaders(raw, { secret: SECRET, ...options, eventId }) };
}
async function sendOrder(id, totalPrice = '10.00', options = {}) {
  const { raw, headers } = signed(shopifyOrder(id, totalPrice), options);
  const res = await post(raw, headers);
  if (res.status === 200) {
    const [units, cents = ''] = totalPrice.split('.');
    expectedOrders.set(String(id), Number(units) * 100 + Number(cents.padEnd(2, '0')));
  }
  return res;
}

const control = async (method, route, body) => {
  const res = await fetch(`${CONTROL_URL}${route}`, {
    method,
    headers: { 'x-control-token': CONTROL_TOKEN, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(res.status, 200, `${method} ${route}`);
  return res.json();
};
const armFault = (id, mode, times = 1) =>
  control('POST', '/control/faults', { orderId: String(id), mode, times });
const clearFaults = () => control('DELETE', '/control/faults');
const callsFor = async (id) => (await control('GET', `/control/calls?orderId=${id}`)).calls;
const callStatuses = async (id) => (await callsFor(id)).map((c) => c.status);
const recordsFor = async (id) => {
  const { records } = await (await fetch(`${ERP_URL}/erp/orders`)).json();
  return records.filter((r) => r.orderId === String(id));
};

const deliveryOf = (id) =>
  rows(`SELECT * FROM webhook_deliveries WHERE external_order_id = '${id}'`)[0];
const dlqOf = (id) => rows(`SELECT * FROM webhook_dlq WHERE external_order_id = '${id}'`)[0];
const waitForStatus = (id, status) =>
  waitFor(`order ${id} to be ${status}`, () => {
    const delivery = deliveryOf(id);
    return delivery?.status === status ? delivery : false;
  });

const replay = async (headers = { 'x-replay-token': REPLAY_TOKEN }) =>
  post('{}', { 'content-type': 'application/json', ...headers }, `${N8N_URL}/webhook/dlq-replay`);
async function replayOk() {
  const res = await replay();
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

/** Puts orders in the DLQ: the three first calls fail, so a later replay may succeed. */
async function sendToDlq(ids, times = 3) {
  for (const id of ids) await armFault(id, '503', times);
  await Promise.all(ids.map((id) => sendOrder(id)));
  for (const id of ids) await waitForStatus(id, 'pending_dlq');
}
const expireLease = (table, id) =>
  psql(
    `UPDATE ${table} SET lease_expires_at = NOW() - interval '1 second' ` +
      `WHERE external_order_id = '${id}' AND status = 'processing'`,
  );

// --------------------------------------------------------------------------------------- tests

describe('n8n + PostgreSQL + mock ERP (docker compose)', { timeout: 900_000 }, () => {
  before(
    async () => {
      await waitForErp();
      await waitForN8n();
      await clearFaults();
      psql('TRUNCATE webhook_dlq, webhook_deliveries, webhook_events RESTART IDENTITY');
    },
    { timeout: STARTUP_TIMEOUT_MS + 60_000 },
  );
  after(() => clearFaults());

  it('runs the pinned n8n 2.x image, with both workflows published by the bootstrap', () => {
    const image = compose('config', '--images').split(/\r?\n/).find((i) => i.includes('n8nio/n8n'));
    const version = compose('exec', '-T', 'n8n', 'n8n', '--version');
    assert.match(version, /^2\.\d+\.\d+$/m);
    assert.equal(image, `n8nio/n8n:${version.split(/\r?\n/).at(-1)}`);

    const published = compose(
      ...['exec', '-T', 'postgres', 'psql', '-U', 'n8n_proof', '-d', 'n8n', '-qtA', '-c'],
      'SELECT id FROM workflow_entity WHERE "activeVersionId" IS NOT NULL ORDER BY id',
    );
    assert.deepEqual(published.split(/\r?\n/).sort(), ['shopifyDlqReplay', 'shopifyOrderSync']);
  });

  describe('signature', () => {
    const refused = async (label, body, headers) => {
      const res = await post(body, headers);
      assert.equal(res.status, 401, `${label}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(res.body, { error: 'INVALID_HMAC_SIGNATURE' }, label);
    };

    it('answers 401 to a missing or invalid HMAC, and persists nothing', async () => {
      const id = newOrderId();
      const { raw, headers } = signed(shopifyOrder(id, '99.00'));
      const { 'x-shopify-hmac-sha256': _removed, ...unsigned } = headers;
      const withSignature = (value) => ({ ...headers, 'x-shopify-hmac-sha256': value });
      const tampered = Buffer.from(raw.toString().replaceAll('99.00', '00.01'));

      await refused('missing header', raw, unsigned);
      await refused('empty header', raw, withSignature(''));
      await refused('malformed', raw, withSignature('not-a-signature'));
      await refused('wrong secret', raw, withSignature(signWebhookPayload(raw, 'other_secret')));
      await refused('tampered body', tampered, headers);
      await refused('no raw body', '', withSignature(signWebhookPayload('', SECRET)));

      assert.deepEqual(rows(`SELECT 1 FROM webhook_events WHERE external_order_id = '${id}'`), []);
      assert.deepEqual(await callsFor(id), []);
    });

    it('verifies the raw bytes, not a re-serialization of the JSON', async () => {
      const id = newOrderId();
      const order = shopifyOrder(id, '42.50');
      const pretty = Buffer.from(`${JSON.stringify(order, null, 4)}\r\n`);
      const headers = shopifyHeaders(pretty, { secret: SECRET, eventId: `evt-${id}` });

      const compact = signWebhookPayload(Buffer.from(JSON.stringify(order)), SECRET);
      await refused('re-serialized', pretty, { ...headers, 'x-shopify-hmac-sha256': compact });

      const res = await post(pretty, headers);
      assert.deepEqual([res.status, res.body], [200, { status: 'ACCEPTED' }]);
      expectedOrders.set(String(id), 4250);
      await waitForStatus(id, 'delivered');
    });

    it('refuses a multipart upload replaying signed bytes next to forged fields', async () => {
      const id = newOrderId();
      const { raw, headers } = signed(shopifyOrder(id, '10.00'));
      const { 'content-type': _json, ...signedHeaders } = headers;
      const form = new FormData();
      form.set('data', new Blob([raw], { type: 'application/json' }), 'data.json');
      form.set('id', String(id));
      form.set('total_price', '0.01');
      form.set('currency', 'EUR');
      await refused('multipart', form, signedHeaders);
      assert.equal(deliveryOf(id), undefined);
    });
  });

  it('answers 400 to signed but invalid payloads, and persists nothing', async () => {
    const id = newOrderId();
    const order = (overrides) => shopifyOrder(id, '10.00', overrides);
    const cases = [
      [order({ id: undefined, admin_graphql_api_id: undefined }), {}, 'INVALID_ORDER_ID'],
      [order({ total_price: '10.001' }), {}, 'INVALID_TOTAL_PRICE'],
      [order({ total_price: 10 }), {}, 'INVALID_TOTAL_PRICE'],
      [order({ currency: 'JPY' }), {}, 'UNSUPPORTED_CURRENCY'],
      [order(), { 'x-shopify-topic': 'orders/updated' }, 'UNSUPPORTED_TOPIC'],
      [order(), { 'x-shopify-event-id': '', 'x-shopify-webhook-id': '' }, 'INVALID_EVENT_ID'],
    ];
    for (const [payload, extra, reason] of cases) {
      const { raw, headers } = signed(payload, { eventId: `evt-${id}` });
      const res = await post(raw, { ...headers, ...extra });
      assert.deepEqual([res.status, res.body], [400, { error: reason }]);
    }
    assert.deepEqual(rows(`SELECT 1 FROM webhook_events WHERE event_id = 'evt-${id}'`), []);
  });

  it('delivers a valid order with one call, the Idempotency-Key header and the exact amount', async () => {
    const id = newOrderId();
    const res = await sendOrder(id, '249.90', { webhookId: `wh-${id}` });
    assert.deepEqual([res.status, res.body], [200, { status: 'ACCEPTED' }]);

    const delivery = await waitForStatus(id, 'delivered');
    const [event] = rows(`SELECT * FROM webhook_events WHERE event_id = 'evt-${id}'`);
    assert.deepEqual(
      [event.webhook_id, event.topic, event.external_order_id],
      [`wh-${id}`, 'orders/paid', String(id)],
    );
    const [call, ...others] = await callsFor(id);
    assert.deepEqual(others, []);
    assert.deepEqual(
      [call.status, call.idempotencyKey, call.bodyCarriesKey],
      [201, `shopify:orders/paid:${id}`, false],
    );
    const [record] = await recordsFor(id);
    assert.deepEqual([record.amountCents, record.currency], [24990, 'EUR']);
    assert.deepEqual(
      [delivery.amount_cents, delivery.http_attempts, delivery.last_http_status],
      [24990, 1, 201],
    );
    assert.deepEqual(
      [delivery.erp_record_id, delivery.lease_token, delivery.idempotency_key],
      [record.erpRecordId, null, call.idempotencyKey],
    );
    assert.equal(dlqOf(id), undefined);
  });

  it('creates one write for concurrent deliveries of the same event and of the same order', async () => {
    const id = newOrderId();
    const results = await Promise.all([
      sendOrder(id, '10.00', { eventId: `evt-${id}-a` }),
      sendOrder(id, '10.00', { eventId: `evt-${id}-a` }),
      sendOrder(id, '10.00', { eventId: `evt-${id}-b` }),
      sendOrder(id, '10.00', { eventId: `evt-${id}-b` }),
    ]);
    assert.deepEqual(
      results.map((r) => `${r.status} ${r.body.status}`).sort(),
      ['200 ACCEPTED', '200 DUPLICATE_EVENT', '200 DUPLICATE_EVENT', '200 DUPLICATE_ORDER'],
    );
    await waitForStatus(id, 'delivered');
    await sleep(1500);
    assert.deepEqual(await callStatuses(id), [201]);
    assert.equal((await recordsFor(id)).length, 1);
    const count = (table) =>
      rows(`SELECT COUNT(*)::int AS n FROM ${table} WHERE external_order_id = '${id}'`)[0].n;
    assert.deepEqual([count('webhook_events'), count('webhook_deliveries')], [2, 1]);

    // Late redelivery by Shopify, long after the fact.
    const late = await sendOrder(id, '10.00', { eventId: `evt-${id}-a` });
    assert.deepEqual([late.status, late.body.status], [200, 'DUPLICATE_EVENT']);
    assert.deepEqual(await callStatuses(id), [201]);
  });

  for (const status of ['503', '429', '500']) {
    it(`recovers ${status} -> 201 by itself, without any DLQ row`, async () => {
      const id = newOrderId();
      await armFault(id, status, 1);
      await sendOrder(id);
      const delivery = await waitForStatus(id, 'delivered');
      assert.deepEqual(await callStatuses(id), [Number(status), 201]);
      assert.equal(delivery.http_attempts, 2);
      assert.equal(dlqOf(id), undefined);
    });
  }

  it('does not duplicate when the ERP commits, then drops the connection', async () => {
    const id = newOrderId();
    await armFault(id, 'write-then-drop');
    await sendOrder(id, '145.00');
    const delivery = await waitForStatus(id, 'delivered');
    assert.deepEqual(await callStatuses(id), [0, 200]);
    const keys = new Set((await callsFor(id)).map((c) => c.idempotencyKey));
    assert.deepEqual([...keys], [`shopify:orders/paid:${id}`]);
    assert.equal((await recordsFor(id)).length, 1);
    assert.equal(delivery.http_attempts, 2);
    assert.equal(dlqOf(id), undefined);
  });

  for (const status of ['400', '409', '422']) {
    it(`never retries a ${status}: one call, a non-retryable DLQ row, ignored by replay`, async () => {
      const id = newOrderId();
      await armFault(id, status, null);
      await sendOrder(id);
      expectedOrders.delete(String(id));

      const delivery = await waitForStatus(id, 'pending_dlq');
      assert.deepEqual(
        [delivery.http_attempts, delivery.last_http_status],
        [1, Number(status)],
      );
      const { claimed } = await replayOk();
      assert.equal(claimed, 0);
      const row = dlqOf(id);
      assert.deepEqual(
        [row.status, row.retryable, row.attempts, row.last_error],
        ['pending', false, 0, `HTTP_${status}`],
      );
      assert.deepEqual(await callStatuses(id), [Number(status)]);
    });
  }

  it('answers 200 before calling a hanging ERP, then queues the order when retries time out', async () => {
    const ids = Array.from({ length: 5 }, newOrderId);
    for (const id of ids) await armFault(id, 'hang', null);

    const timings = [];
    for (const id of ids) {
      const res = await sendOrder(id);
      assert.deepEqual([res.status, res.body], [200, { status: 'ACCEPTED' }]);
      timings.push(res.ms);
    }
    const sorted = [...timings].sort((a, b) => a - b);
    const summary = timings.map((ms) => `${Math.round(ms)} ms`).join(', ');
    console.log(`Acknowledgement times while the ERP hangs: ${summary}`);
    assert.ok(sorted.at(-1) < SHOPIFY_TIMEOUT_MS, `slower than Shopify allows: ${summary}`);
    assert.ok(sorted[2] < ACK_BUDGET_MS, `median above ${ACK_BUDGET_MS} ms: ${summary}`);

    // Acknowledged, persisted, leased, but not delivered yet.
    const last = deliveryOf(ids.at(-1));
    assert.equal(last.status, 'processing');
    assert.ok(last.lease_token && last.lease_expires_at);

    for (const id of ids) {
      const delivery = await waitForStatus(id, 'pending_dlq');
      assert.equal(delivery.http_attempts, 3);
      assert.match(delivery.last_error, /^NETWORK_/);
      assert.equal((await callsFor(id)).length, 3);
      assert.equal(dlqOf(id).retryable, true);
    }

    await clearFaults();
    const bilan = await replayOk();
    assert.deepEqual([bilan.claimed, bilan.replayed, bilan.unfinalized], [5, 5, 0]);
    for (const id of ids) assert.equal((await callsFor(id)).length, 4);
  });

  it('protects the replay webhook with a token', async () => {
    for (const headers of [{}, { 'x-replay-token': 'wrong' }]) {
      assert.equal((await replay(headers)).status, 403);
    }
  });

  it('stores a persistent 503 in the DLQ, survives a restart of every container, then replays', async () => {
    const id = newOrderId();
    await sendToDlq([id], null);
    assert.deepEqual(await callStatuses(id), [503, 503, 503]);
    const before = dlqOf(id);
    assert.deepEqual(
      [before.status, before.attempts, before.max_attempts, before.retryable],
      ['pending', 0, 5, true],
    );
    assert.deepEqual(
      [before.last_http_status, before.last_error, before.amount_cents],
      [503, 'HTTP_503', 1000],
    );

    // n8n last: it exits at startup when its database is not there yet.
    const [n8n, erp, postgres] = ['n8n', 'mock-erp', 'postgres'].map((s) => compose('ps', '-aq', s));
    docker('stop', n8n);
    docker('restart', erp, postgres);
    await waitForErp();
    await waitFor('PostgreSQL', () => psql('SELECT 1') === '1');
    docker('start', n8n);
    await waitForN8n();
    assert.deepEqual(dlqOf(id), before);

    const duplicate = await sendOrder(id);
    assert.deepEqual([duplicate.status, duplicate.body.status], [200, 'DUPLICATE_EVENT']);

    await clearFaults();
    const first = await replayOk();
    assert.deepEqual([first.claimed, first.replayed], [1, 1]);
    const second = await replayOk();
    assert.deepEqual([second.claimed, second.replayed], [0, 0]);

    assert.deepEqual(await callStatuses(id), [503, 503, 503, 201]);
    assert.equal((await recordsFor(id)).length, 1);
    const row = dlqOf(id);
    assert.deepEqual([row.status, row.attempts, row.lease_token], ['replayed', 1, null]);
    assert.equal(deliveryOf(id).status, 'delivered');
  });

  it('creates one write per order for concurrent replays, with one call each', async () => {
    const ids = Array.from({ length: 6 }, newOrderId);
    await sendToDlq(ids);

    const summaries = await Promise.all([replayOk(), replayOk(), replayOk()]);
    const total = (key) => summaries.reduce((sum, s) => sum + s[key], 0);
    assert.deepEqual([total('claimed'), total('replayed'), total('unfinalized')], [6, 6, 0]);
    for (const id of ids) {
      assert.deepEqual(await callStatuses(id), [503, 503, 503, 201]);
      assert.equal((await recordsFor(id)).length, 1);
      const row = dlqOf(id);
      assert.deepEqual([row.status, row.attempts], ['replayed', 1]);
    }
  });

  it('leaves a single row to exactly one of two concurrent replays', async () => {
    const id = newOrderId();
    await sendToDlq([id]);
    const summaries = await Promise.all([replayOk(), replayOk()]);
    assert.deepEqual(summaries.map((s) => s.replayed).sort(), [0, 1]);
    assert.deepEqual(await callStatuses(id), [503, 503, 503, 201]);
    assert.equal((await recordsFor(id)).length, 1);
  });

  it('finalizes the other rows when one delivery of the batch fails', async () => {
    const ids = Array.from({ length: 3 }, newOrderId);
    await sendToDlq(ids);
    await armFault(ids[1], '503', 1);

    const bilan = await replayOk();
    assert.deepEqual([bilan.claimed, bilan.replayed, bilan.pending], [3, 2, 1]);
    assert.deepEqual(ids.map((id) => dlqOf(id).status), ['replayed', 'pending', 'replayed']);

    assert.equal((await replayOk()).replayed, 1);
    assert.equal(dlqOf(ids[1]).attempts, 2);
  });

  it('finalizes the other rows when PostgreSQL refuses one, then recovers it once its lease expires', async () => {
    const ids = Array.from({ length: 3 }, newOrderId);
    await sendToDlq(ids);
    psql(`
      CREATE FUNCTION e2e_refuse() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN RAISE EXCEPTION ''refused by the test''; END';
      CREATE TRIGGER e2e_refuse BEFORE UPDATE ON webhook_dlq FOR EACH ROW
        WHEN (OLD.external_order_id = '${ids[1]}' AND NEW.status = 'replayed')
        EXECUTE FUNCTION e2e_refuse();
    `);
    try {
      const bilan = await replayOk();
      assert.deepEqual([bilan.claimed, bilan.replayed, bilan.unfinalized], [3, 2, 1]);
      assert.deepEqual(ids.map((id) => dlqOf(id).status), ['replayed', 'processing', 'replayed']);
    } finally {
      psql('DROP FUNCTION e2e_refuse() CASCADE');
    }

    assert.equal((await replayOk()).claimed, 0, 'a live lease must be respected');
    expireLease('webhook_dlq', ids[1]);
    assert.equal((await replayOk()).replayed, 1);
    assert.deepEqual(await callStatuses(ids[1]), [503, 503, 503, 201, 200]);
    assert.equal((await recordsFor(ids[1])).length, 1);
    assert.equal(dlqOf(ids[1]).attempts, 2);
  });

  it('discards a row for good once max_attempts is reached', async () => {
    const id = newOrderId();
    await sendToDlq([id], null);
    expectedOrders.delete(String(id));
    psql(`UPDATE webhook_dlq SET max_attempts = 2 WHERE external_order_id = '${id}'`);

    const first = await replayOk();
    assert.deepEqual([first.claimed, first.pending, first.discarded], [1, 1, 0]);
    const second = await replayOk();
    assert.deepEqual([second.claimed, second.pending, second.discarded], [1, 0, 1]);

    await clearFaults();
    assert.equal((await replayOk()).claimed, 0);
    const row = dlqOf(id);
    assert.deepEqual([row.status, row.attempts], ['discarded', 2]);
    assert.ok(row.discarded_at);
    assert.equal(deliveryOf(id).status, 'discarded');
    assert.equal((await callsFor(id)).length, 3 + 2);
    assert.deepEqual(await recordsFor(id), []);
  });

  it('discards a row whose last allowed attempt died with its worker', async () => {
    const id = newOrderId();
    await sendToDlq([id], null);
    expectedOrders.delete(String(id));
    psql(
      `UPDATE webhook_dlq SET status = 'processing', attempts = max_attempts, ` +
        `lease_token = gen_random_uuid(), lease_expires_at = NOW() - interval '1 second' ` +
        `WHERE external_order_id = '${id}'`,
    );
    const bilan = await replayOk();
    assert.deepEqual([bilan.exhaustedDiscarded, bilan.claimed], [1, 0]);
    assert.deepEqual([dlqOf(id).status, deliveryOf(id).status], ['discarded', 'discarded']);
    await clearFaults();
  });

  it('loses nothing when n8n is killed between its 200 and the delivery', async () => {
    const id = newOrderId();
    await armFault(id, 'hang', null);
    assert.equal((await sendOrder(id, '77.70')).status, 200);
    await waitFor('the first call', async () => (await callsFor(id)).length > 0);

    const container = compose('ps', '-aq', 'n8n');
    docker('kill', container);
    docker('start', container);
    await waitForN8n();
    const callsBeforeRecovery = (await callsFor(id)).length;
    assert.equal(deliveryOf(id).status, 'processing');

    // Whatever the restart took, the lease is still running at this point.
    psql(
      `UPDATE webhook_deliveries SET lease_expires_at = NOW() + interval '2 minutes' ` +
        `WHERE external_order_id = '${id}' AND status = 'processing'`,
    );
    const tooEarly = await replayOk();
    assert.deepEqual([tooEarly.orphansRecovered, tooEarly.claimed], [0, 0]);

    await clearFaults();
    expireLease('webhook_deliveries', id);
    const bilan = await replayOk();
    assert.deepEqual([bilan.orphansRecovered, bilan.claimed, bilan.replayed], [1, 1, 1]);
    assert.equal((await callsFor(id)).length, callsBeforeRecovery + 1);
    assert.equal((await recordsFor(id)).length, 1);
    assert.deepEqual([deliveryOf(id).status, dlqOf(id).status], ['delivered', 'replayed']);
  });

  it('refuses a call without Idempotency-Key, even with the key in the body', async () => {
    const body = JSON.stringify({
      orderId: String(newOrderId()),
      amountCents: 100,
      currency: 'EUR',
      idempotencyKey: 'in-body',
    });
    const res = await fetch(`${ERP_URL}/erp/orders`, { method: 'POST', body });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'MISSING_IDEMPOTENCY_KEY');
  });

  it('reconciles every order of this run, to the cent', async () => {
    const { records } = await (await fetch(`${ERP_URL}/erp/orders`)).json();
    const mine = records.filter((r) => Number(r.orderId) > RUN * 100);
    const byOrder = Object.fromEntries(mine.map((r) => [r.orderId, r.amountCents]));
    assert.equal(mine.length, Object.keys(byOrder).length, 'an order was written twice');
    assert.deepEqual(byOrder, Object.fromEntries(expectedOrders));

    const delivered = rows(
      `SELECT external_order_id, amount_cents FROM webhook_deliveries WHERE status = 'delivered'`,
    );
    assert.deepEqual(
      Object.fromEntries(delivered.map((d) => [d.external_order_id, d.amount_cents])),
      byOrder,
    );
    assert.deepEqual(rows(`SELECT id FROM webhook_deliveries WHERE status = 'processing'`), []);
    assert.deepEqual(rows(`SELECT id FROM webhook_dlq WHERE status = 'processing'`), []);

    const { calls } = await control('GET', '/control/calls');
    const mineCalls = calls.filter((c) => Number(c.orderId) > RUN * 100 && c.idempotencyKey);
    for (const call of mineCalls) {
      assert.equal(call.idempotencyKey, `shopify:orders/paid:${call.orderId}`);
      assert.equal(call.bodyCarriesKey, false);
    }
    const total = mine.reduce((sum, r) => sum + r.amountCents, 0);
    console.log(
      `Reconciled ${mine.length} orders, ${(total / 100).toFixed(2)} EUR, ${mineCalls.length} ERP calls.`,
    );
  });
});
