import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createWebhookGateway, signWebhookPayload } from '../server/webhook-gateway.mjs';
import { makeTempDir, SECRET, shopifyHeaders, shopifyOrder, startStack } from './helpers.mjs';

const statuses = (calls) => calls.map((c) => c.status);

describe('Node prototype: signature and payload validation', () => {
  let stack;
  beforeEach(async () => {
    stack = await startStack();
  });
  afterEach(() => stack.close());

  it('rejects a missing, malformed, wrong-secret or tampered signature with 401', async () => {
    const raw = Buffer.from(JSON.stringify(shopifyOrder(5001, '99.00')));
    const valid = shopifyHeaders(raw);

    const { 'x-shopify-hmac-sha256': _removed, ...unsigned } = valid;
    const tampered = Buffer.from(raw.toString().replace('99.00', '00.01'));
    const attempts = [
      [raw, unsigned],
      [raw, { ...valid, 'x-shopify-hmac-sha256': 'not-a-signature' }],
      [raw, shopifyHeaders(raw, { secret: 'another_secret' })],
      [tampered, valid],
      [Buffer.alloc(0), { ...valid, 'x-shopify-hmac-sha256': signWebhookPayload('', SECRET) }],
    ];
    for (const [body, headers] of attempts) {
      const res = await stack.post(body, headers);
      assert.equal(res.status, 401);
      assert.equal(res.body.error, 'INVALID_HMAC_SIGNATURE');
    }
    assert.equal((await stack.calls()).length, 0);
  });

  it('verifies the bytes received, not a re-serialization of the JSON', async () => {
    const order = shopifyOrder(5002, '10.00');
    const pretty = Buffer.from(`${JSON.stringify(order, null, 4)}\r\n`);
    const compact = Buffer.from(JSON.stringify(order));

    assert.equal((await stack.post(pretty, shopifyHeaders(pretty))).status, 201);
    const signedCompact = signWebhookPayload(compact, SECRET);
    const mismatch = { ...shopifyHeaders(pretty), 'x-shopify-hmac-sha256': signedCompact };
    assert.equal((await stack.post(pretty, mismatch)).status, 401);
  });

  it('rejects signed but invalid payloads with 400 and a precise reason', async () => {
    const order = (overrides) => shopifyOrder(5003, '10.00', overrides);
    const cases = [
      [order({ id: undefined, admin_graphql_api_id: undefined }), {}, 'INVALID_ORDER_ID'],
      [order({ id: -1, admin_graphql_api_id: undefined }), {}, 'INVALID_ORDER_ID'],
      [order({ id: 42 }), {}, 'INVALID_ORDER_ID'],
      [order({ total_price: undefined }), {}, 'INVALID_TOTAL_PRICE'],
      [order({ total_price: 10 }), {}, 'INVALID_TOTAL_PRICE'],
      [order({ total_price: '-10.00' }), {}, 'INVALID_TOTAL_PRICE'],
      [order({ total_price: '10.001' }), {}, 'INVALID_TOTAL_PRICE'],
      [order({ currency: undefined }), {}, 'UNSUPPORTED_CURRENCY'],
      [order({ currency: 'JPY' }), {}, 'UNSUPPORTED_CURRENCY'],
      [order(), { 'x-shopify-topic': 'orders/updated' }, 'UNSUPPORTED_TOPIC'],
      [
        order(),
        { 'x-shopify-event-id': '', 'x-shopify-webhook-id': '' },
        'INVALID_EVENT_ID',
      ],
      [[], {}, 'INVALID_PAYLOAD'],
    ];
    for (const [payload, extraHeaders, reason] of cases) {
      const raw = Buffer.from(JSON.stringify(payload));
      const res = await stack.post(raw, { ...shopifyHeaders(raw), ...extraHeaders });
      assert.deepEqual([res.status, res.body.error], [400, reason]);
    }
    const notJson = Buffer.from('{"id": 1');
    assert.equal((await stack.post(notJson, shopifyHeaders(notJson))).body.error, 'INVALID_JSON');
    const notUtf8 = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]);
    assert.equal((await stack.post(notUtf8, shopifyHeaders(notUtf8))).body.error, 'INVALID_JSON');
    assert.equal((await stack.calls()).length, 0);
  });

  it('keeps a 64-bit order id exact', async () => {
    // JSON.parse turns 820982911946154508 into ...500: only the GraphQL id is exact.
    const raw = Buffer.from(
      '{"id":820982911946154508,"admin_graphql_api_id":"gid://shopify/Order/820982911946154508",' +
        '"total_price":"398.00","currency":"EUR"}',
    );
    assert.equal((await stack.post(raw, shopifyHeaders(raw))).status, 201);
    assert.equal((await stack.records())[0].orderId, '820982911946154508');
  });

  it('caps the request body at 256 KB, declared or streamed (413)', async () => {
    const tooBig = Buffer.alloc(256 * 1024 + 1, 0x20);
    const declared = await stack.post(tooBig, shopifyHeaders(tooBig));
    assert.deepEqual([declared.status, declared.body.error], [413, 'PAYLOAD_TOO_LARGE']);

    const { port } = new URL(stack.gatewayUrl);
    const rawRequest = (header, send) =>
      new Promise((resolve, reject) => {
        const socket = net.connect(Number(port), '127.0.0.1', () => {
          socket.write(`POST /webhooks/shopify-order HTTP/1.1\r\nHost: x\r\n${header}\r\n\r\n`);
          send(socket);
        });
        socket.setTimeout(3000, () => socket.destroy(new Error('no answer')));
        socket.once('data', (data) => {
          resolve(data.toString());
          socket.destroy();
        });
        socket.once('error', reject);
      });

    // A declared oversize is refused before a single body byte arrives.
    assert.match(await rawRequest('Content-Length: 10485760', () => {}), /^HTTP\/1\.1 413 /);

    // Without Content-Length, the limit applies while the chunks arrive.
    const streamed = await rawRequest('Transfer-Encoding: chunked', (socket) => {
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      for (let i = 0; i < 5; i += 1) {
        socket.write(`${chunk.length.toString(16)}\r\n`);
        socket.write(chunk);
        socket.write('\r\n');
      }
    });
    assert.match(streamed, /^HTTP\/1\.1 413 /);

    const json = Buffer.from(JSON.stringify(shopifyOrder(5004, '1.00')));
    const limit = Buffer.concat([json, Buffer.alloc(256 * 1024 - json.length, 0x20)]);
    assert.equal((await stack.post(limit, shopifyHeaders(limit))).status, 201);
  });
});

describe('Node prototype: delivery, retries and idempotency', () => {
  let stack;
  beforeEach(async () => {
    stack = await startStack();
  });
  afterEach(() => stack.close());

  it('writes once for concurrent deliveries of one order, with exactly one ERP call', async () => {
    const order = shopifyOrder(6001, '249.00');
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => stack.sendOrder(order, { eventId: `evt-6001-${i}` })),
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 201]);
    assert.deepEqual(statuses(await stack.calls('6001')), [201]);
    assert.deepEqual(
      (await stack.records()).map((r) => [r.orderId, r.amountCents, r.currency]),
      [['6001', 24900, 'EUR']],
    );
  });

  it('carries deduplication in the Idempotency-Key header only', async () => {
    await stack.armFault(6002, '503', 2);
    await stack.sendOrder(shopifyOrder(6002, '10.00'));

    const calls = await stack.calls('6002');
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.idempotencyKey, 'shopify:orders/paid:6002');
      assert.equal(call.bodyCarriesKey, false);
    }
  });

  it('recovers 503 -> 200 without any DLQ row', async () => {
    await stack.armFault(6003, '503', 1);
    const res = await stack.sendOrder(shopifyOrder(6003, '10.00'));
    assert.deepEqual([res.status, res.body.status, res.body.attempts], [201, 'COMMITTED', 2]);
    assert.deepEqual(statuses(await stack.calls('6003')), [503, 201]);
    assert.deepEqual((await stack.state()).dlq, []);
  });

  it('retries 429 as transient', async () => {
    await stack.armFault(6004, '429', 1);
    assert.equal((await stack.sendOrder(shopifyOrder(6004, '10.00'))).status, 201);
    assert.deepEqual(statuses(await stack.calls('6004')), [429, 201]);
  });

  for (const status of ['400', '409', '422']) {
    it(`never retries a ${status}, on reception or on replay`, async () => {
      await stack.armFault(6005, status, null);
      const res = await stack.sendOrder(shopifyOrder(6005, '10.00'));
      assert.deepEqual(
        [res.status, res.body.status, res.body.retryable, res.body.attempts],
        [202, 'ENQUEUED_DLQ', false, 1],
      );

      const replay = await stack.replay();
      assert.deepEqual([replay.replayedCount, replay.remainingPending], [0, 1]);
      assert.deepEqual(statuses(await stack.calls('6005')), [Number(status)]);
    });
  }

  it('does not duplicate when the ERP commits, then drops the connection', async () => {
    await stack.armFault(6006, 'write-then-drop');
    const res = await stack.sendOrder(shopifyOrder(6006, '145.00'));
    assert.deepEqual([res.status, res.body.attempts], [201, 2]);
    assert.deepEqual(statuses(await stack.calls('6006')), [0, 200]);
    assert.equal((await stack.records()).length, 1);
  });
});

describe('Node prototype: timeout towards the target API', () => {
  it('aborts a hanging call, then treats it as a retryable failure', async () => {
    const stack = await startStack({ gateway: { erpTimeoutMs: 150, maxRetries: 2 } });
    try {
      await stack.armFault(6101, 'hang', null);
      const res = await stack.sendOrder(shopifyOrder(6101, '10.00'));
      assert.deepEqual(
        [res.status, res.body.lastError, res.body.retryable],
        [202, 'ERP_TIMEOUT', true],
      );
      assert.equal((await stack.calls('6101')).length, 2);
    } finally {
      await stack.close();
    }
  });
});

describe('Node prototype: DLQ and controlled replay', () => {
  let stack;
  beforeEach(async () => {
    stack = await startStack();
  });
  afterEach(() => stack.close());

  it('captures a persistent 503, survives a restart, then replays exactly once', async () => {
    await stack.armFault(7001, '503', null);
    const res = await stack.sendOrder(shopifyOrder(7001, '580.00'));
    assert.deepEqual([res.status, res.body.retryable], [202, true]);
    assert.deepEqual(statuses(await stack.calls('7001')), [503, 503, 503]);

    await stack.stopGateway();
    await stack.startGateway();
    await stack.clearFaults();

    assert.equal((await stack.replay()).replayedCount, 1);
    assert.equal((await stack.replay()).replayedCount, 0);
    assert.deepEqual(statuses(await stack.calls('7001')), [503, 503, 503, 201]);
    assert.equal((await stack.state()).dlq[0].status, 'replayed');
  });

  it('creates one write, with one ERP call, for two concurrent replays', async () => {
    await stack.armFault(7002, '503', 3);
    await stack.sendOrder(shopifyOrder(7002, '10.00'));

    const replays = await Promise.all([stack.replay(), stack.replay()]);
    assert.deepEqual(replays.map((r) => r.replayedCount).sort(), [0, 1]);
    assert.deepEqual(statuses(await stack.calls('7002')), [503, 503, 503, 201]);
    assert.equal((await stack.records()).length, 1);
  });

  it('shares the lock between replay and reception of the same order', async () => {
    await stack.close();
    stack = await startStack({ erp: { commitLatencyMs: 80 } });
    await stack.armFault(7003, '503', 3);
    await stack.sendOrder(shopifyOrder(7003, '10.00'), { eventId: 'evt-7003-a' });

    // Without a shared lock, the second delivery would hit the ERP during the replay (409).
    const [replay, redelivery] = await Promise.all([
      stack.replay(),
      new Promise((r) => setTimeout(r, 30)).then(() =>
        stack.sendOrder(shopifyOrder(7003, '10.00'), { eventId: 'evt-7003-b' }),
      ),
    ]);
    assert.equal(replay.replayedCount, 1);
    assert.deepEqual([redelivery.status, redelivery.body.status], [200, 'DUPLICATE_SKIPPED']);
    assert.deepEqual(statuses(await stack.calls('7003')), [503, 503, 503, 201]);
  });

  it('does not deliver a DLQ order again when Shopify redelivers it', async () => {
    await stack.armFault(7004, '503', null);
    await stack.sendOrder(shopifyOrder(7004, '10.00'), { eventId: 'evt-7004-a' });
    const res = await stack.sendOrder(shopifyOrder(7004, '10.00'), { eventId: 'evt-7004-b' });
    assert.deepEqual([res.status, res.body.status], [200, 'ALREADY_IN_DLQ']);
    assert.equal((await stack.calls('7004')).length, 3);
    assert.equal((await stack.state()).dlq.length, 1);
  });

  it('counts failed replays and discards the row at maxAttempts', async () => {
    await stack.stopGateway();
    await stack.startGateway({ maxAttempts: 2 });
    await stack.armFault(7005, '503', null);
    await stack.sendOrder(shopifyOrder(7005, '10.00'));

    const first = await stack.replay();
    assert.deepEqual([first.failedCount, first.discardedCount], [1, 0]);
    const second = await stack.replay();
    assert.deepEqual([second.failedCount, second.discardedCount], [0, 1]);

    await stack.clearFaults();
    assert.equal((await stack.replay()).replayedCount, 0);
    const [row] = (await stack.state()).dlq;
    assert.deepEqual([row.status, row.attempts, row.maxAttempts], ['discarded', 2, 2]);
    assert.equal((await stack.calls('7005')).length, 3 + 2);
  });

  it('keeps replaying the other rows when one row fails', async () => {
    for (const id of [7006, 7007, 7008]) {
      await stack.armFault(id, '503', id === 7007 ? null : 3);
      await stack.sendOrder(shopifyOrder(id, '10.00'));
    }
    const replay = await stack.replay();
    assert.deepEqual([replay.replayedCount, replay.failedCount], [2, 1]);
    assert.deepEqual(
      (await stack.state()).dlq.map((d) => d.status),
      ['replayed', 'pending', 'replayed'],
    );
  });

  it('reconciles amounts per order and in total, to the cent', async () => {
    await stack.sendOrder(shopifyOrder(7101, '249.00'));
    await stack.armFault(7102, '503', 3);
    await stack.sendOrder(shopifyOrder(7102, '580.5'));
    await stack.armFault(7103, 'write-then-drop');
    // 19.99 * 100 is 1998.9999... in floating point: the cent must not be lost.
    await stack.sendOrder(shopifyOrder(7103, '19.99'));
    await stack.replay();

    const records = await stack.records();
    const byOrder = Object.fromEntries(records.map((r) => [r.orderId, r.amountCents]));
    assert.deepEqual(byOrder, { 7101: 24900, 7102: 58050, 7103: 1999 });
    assert.equal(records.reduce((sum, r) => sum + r.amountCents, 0), 84949);
  });
});

describe('Node prototype: state file integrity', () => {
  it('refuses to start on a damaged state file, and leaves it untouched', () => {
    const tmp = makeTempDir();
    try {
      const stateFile = path.join(tmp.dir, 'state.json');
      const damaged = ['', '{"processedKeys": {"shopify', 'null', '[]', '{"dlq":[],"auditLog":[]}'];
      for (const content of damaged) {
        fs.writeFileSync(stateFile, content);
        assert.throws(
          () => createWebhookGateway({ erpBaseUrl: 'http://x', webhookSecret: SECRET, stateFile }),
          { code: 'STATE_FILE_CORRUPTED' },
        );
        assert.equal(fs.readFileSync(stateFile, 'utf8'), content);
      }
    } finally {
      tmp.remove();
    }
  });
});
