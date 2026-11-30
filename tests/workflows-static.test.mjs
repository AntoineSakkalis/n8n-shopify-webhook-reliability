import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { loadWorkflow, validateWorkflow, WORKFLOW_FILES } from '../scripts/validate-workflows.mjs';
import { normalizeShopifyOrder } from '../server/shopify-order.mjs';
import { signWebhookPayload } from '../server/webhook-gateway.mjs';
import { SECRET, shopifyHeaders, shopifyOrder } from './helpers.mjs';

const intake = () => loadWorkflow(WORKFLOW_FILES.intake);
const replay = () => loadWorkflow(WORKFLOW_FILES.replay);
const nodeOf = (workflow, name) => {
  const node = workflow.nodes.find((n) => n.name === name);
  assert.ok(node, `node "${name}" not found`);
  return node;
};

describe('n8n workflows: static validation', () => {
  it('accepts both published workflows', () => {
    assert.deepEqual(validateWorkflow(intake(), 'intake'), []);
    assert.deepEqual(validateWorkflow(replay(), 'replay'), []);
  });

  // Each mutation reintroduces a defect: the validator has to name it, or it proves nothing.
  const mutations = [
    ['IF v1 schema', 'intake', /IF v1 schema/, (w) => {
      nodeOf(w, 'HMAC Valide ?').parameters.conditions = {
        boolean: [{ value1: '={{ $json.hmacValid }}', value2: true }],
      };
    }],
    ['IF without operator', 'intake', /operator must be/, (w) => {
      delete nodeOf(w, 'HMAC Valide ?').parameters.conditions.conditions[0].operator;
    }],
    ['IF comparing a constant', 'intake', /must be an expression/, (w) => {
      nodeOf(w, 'HMAC Valide ?').parameters.conditions.conditions[0].leftValue = 'true';
    }],
    ["require('crypto')", 'intake', /require\(\) is blocked/, (w) => {
      nodeOf(w, 'Comparer HMAC et Normaliser').parameters.jsCode += "\nrequire('crypto');";
    }],
    ['$env', 'intake', /\$env is blocked/, (w) => {
      nodeOf(w, 'Livrer vers API Cible').parameters.url = '={{ $env.ERP_BASE_URL }}';
    }],
    ['JSON.stringify fallback', 'intake', /never rebuild signed bytes/, (w) => {
      nodeOf(w, 'Controler Enveloppe Signee').parameters.jsCode += '\nJSON.stringify(item.json.body)';
    }],
    ['no raw body', 'intake', /neither raw body/, (w) => {
      nodeOf(w, 'Webhook Shopify Orders Paid').parameters.options = {};
    }],
    ['webhook without webhookId', 'intake', /without webhookId/, (w) => {
      delete nodeOf(w, 'Webhook Shopify Orders Paid').webhookId;
    }],
    ['HMAC of a string', 'intake', /binaryData must be true/, (w) => {
      nodeOf(w, 'HMAC SHA-256 Octets Bruts').parameters.binaryData = false;
    }],
    ['HMAC secret without credential', 'intake', /must come from a credential/, (w) => {
      delete nodeOf(w, 'HMAC SHA-256 Octets Bruts').credentials;
    }],
    ['credential carrying a value', 'intake', /reference only/, (w) => {
      nodeOf(w, 'HMAC SHA-256 Octets Bruts').credentials.crypto.data = { hmacSecret: 'x' };
    }],
    ['invalid HMAC branch continuing', 'intake', /reachable without a valid HMAC/, (w) => {
      w.connections['HMAC Valide ?'].main[1] = w.connections['HMAC Valide ?'].main[0];
    }],
    ['missing signature branch continuing', 'intake', /reachable without raw body/, (w) => {
      w.connections['Enveloppe Signee ?'].main[1] = w.connections['Enveloppe Signee ?'].main[0];
    }],
    ['401 answered as 200', 'intake', /Repondre 401: wrong status code/, (w) => {
      nodeOf(w, 'Repondre 401').parameters.options.responseCode = 200;
    }],
    ['delivery before the answer', 'intake', /called before the 200/, (w) => {
      w.connections['Persister Evenement et Livraison'].main[0].push({
        node: 'Livrer vers API Cible', type: 'main', index: 0,
      });
    }],
    ['answer before persistence', 'intake', /200 before commit/, (w) => {
      w.connections['Payload Valide ?'].main[0].push({
        node: 'Repondre 200 Immediat', type: 'main', index: 0,
      });
    }],
    ['duplicates delivered again', 'intake', /called for a duplicate/, (w) => {
      const { main } = w.connections['Nouvelle Livraison ?'];
      main[1] = main[0];
    }],
    ['retryOnFail', 'intake', /retryOnFail is not allowed/, (w) => {
      nodeOf(w, 'Livrer vers API Cible').retryOnFail = true;
    }],
    ['continueErrorOutput', 'intake', /continueErrorOutput is not allowed/, (w) => {
      nodeOf(w, 'Livrer vers API Cible').onError = 'continueErrorOutput';
    }],
    ['lost Idempotency-Key header', 'intake', /Idempotency-Key header missing/, (w) => {
      nodeOf(w, 'Livrer vers API Cible').parameters.headerParameters.parameters = [];
    }],
    ['idempotency key in the body', 'replay', /must not carry the idempotency key/, (w) => {
      nodeOf(w, 'Rejouer vers API Cible').parameters.jsonBody =
        '={{ ({ idempotencyKey: $json.idempotency_key }) }}';
    }],
    ['no HTTP timeout', 'replay', /timeout must be/, (w) => {
      delete nodeOf(w, 'Rejouer vers API Cible').parameters.options.timeout;
    }],
    ['execution outliving its lease', 'intake', /shorter than the two-minute lease/, (w) => {
      delete w.settings.executionTimeout;
    }],
    ['binary stored inside json', 'intake', /binaryMode/, (w) => {
      w.settings.binaryMode = 'combined';
    }],
    ['SQL built with an expression', 'intake', /never expressions/, (w) => {
      nodeOf(w, 'Marquer Delivered').parameters.query += ' -- {{ $json.error }}';
    }],
    ['missing SQL parameter', 'intake', /SQL parameter\(s\) given/, (w) => {
      nodeOf(w, 'Marquer Delivered').parameters.options.queryReplacement = '={{ [$json.deliveryId] }}';
    }],
    ['no event deduplication', 'intake', /no event deduplication/, (w) => {
      const { parameters } = nodeOf(w, 'Persister Evenement et Livraison');
      parameters.query = parameters.query.replace('ON CONFLICT (event_id) DO NOTHING', '');
    }],
    ['claim without SKIP LOCKED', 'replay', /lacks SKIP LOCKED/, (w) => {
      const { parameters } = nodeOf(w, 'Reserver Lot DLQ');
      parameters.query = parameters.query.replace('FOR UPDATE SKIP LOCKED', '');
    }],
    ['claim without max_attempts', 'replay', /max_attempts bound/, (w) => {
      const { parameters } = nodeOf(w, 'Reserver Lot DLQ');
      parameters.query = parameters.query.replace('attempts < max_attempts', 'TRUE');
    }],
    ['finalization without lease', 'replay', /by id and lease token/, (w) => {
      const { parameters } = nodeOf(w, 'Finaliser Ligne');
      parameters.query = parameters.query.replace('AND lease_token = $2::uuid', 'AND $2 IS NOT NULL');
    }],
    ['failed finalization stopping the loop', 'replay', /must not stop the loop/, (w) => {
      delete nodeOf(w, 'Finaliser Ligne').onError;
    }],
    ['batch finalization', 'replay', /one by one/, (w) => {
      nodeOf(w, 'Boucle Ligne par Ligne').parameters.batchSize = 10;
    }],
    ['replay webhook without authentication', 'replay', /neither raw body/, (w) => {
      nodeOf(w, 'Webhook Rejeu Autorise').parameters.authentication = 'none';
    }],
    ['dangling connection', 'replay', /connected to unknown/, (w) => {
      w.connections['Resumer Rejeu'].main[0][0].node = 'Nulle Part';
    }],
    ['unreachable node', 'replay', /unreachable from any trigger/, (w) => {
      delete w.connections['Resumer Rejeu'];
    }],
    ['reference to a renamed node', 'replay', /reference to unknown node/, (w) => {
      const { parameters } = nodeOf(w, 'Classer Issue Rejeu');
      parameters.jsCode = parameters.jsCode.replace('Boucle Ligne par Ligne', 'Ancien Nom');
    }],
    ['pinned customer data', 'intake', /pinned data/, (w) => {
      w.pinData = { 'Webhook Shopify Orders Paid': [{ json: {} }] };
    }],
  ];
  for (const [name, kind, expected, mutate] of mutations) {
    it(`rejects: ${name}`, () => {
      const workflow = kind === 'intake' ? intake() : replay();
      mutate(workflow);
      assert.match(validateWorkflow(workflow, kind).join('\n'), expected);
    });
  }
});

/** Runs a Code node with the globals of the n8n task runner: no require, process or $env. */
function runCode(workflow, name, { input, nodes = {}, runIndex = 0 }) {
  const accessor = (items) => ({ first: (branch) => items[branch ?? 0], all: () => items });
  const context = vm.createContext({
    $input: { first: () => input[0], all: () => input },
    $: (nodeName) => {
      assert.ok(nodes[nodeName], `unexpected read of "${nodeName}"`);
      return accessor(nodes[nodeName]);
    },
    $runIndex: runIndex,
    Buffer,
    TextDecoder,
  });
  const { jsCode } = nodeOf(workflow, name).parameters;
  const output = vm.runInContext(`(function () {${jsCode}\n})()`, context);
  return structuredClone(JSON.parse(JSON.stringify(output)));
}

/** Plays the signature part of workflow 01, with Node's crypto in place of the Crypto node. */
function receive(rawBody, headers, binary = undefined) {
  const workflow = intake();
  const webhookItem = {
    json: { headers, body: { id: 'never read', total_price: '0.01', currency: 'EUR' } },
    binary: binary ?? { data: { data: rawBody.toString('base64'), mimeType: 'application/json' } },
  };
  const [envelope] = runCode(workflow, 'Controler Enveloppe Signee', { input: [webhookItem] });
  if (!envelope.json.signed) return { status: 401 };

  const signedBytes = Buffer.from(envelope.binary.data.data, 'base64');
  const computedHmac = signWebhookPayload(signedBytes, SECRET);
  const [result] = runCode(workflow, 'Comparer HMAC et Normaliser', {
    input: [{ json: { ...envelope.json, computedHmac } }],
    nodes: { 'Controler Enveloppe Signee': [envelope] },
  });
  if (result.json.hmacValid !== true) return { status: 401 };
  if (result.json.payloadValid !== true) return { status: 400, reason: result.json.reason };
  return { status: 200, event: result.json.event };
}

describe('n8n workflow 01: Code nodes executed outside n8n', () => {
  const raw = Buffer.from(JSON.stringify(shopifyOrder(9001, '249.90')));

  it('accepts a signed Shopify delivery', () => {
    const headers = shopifyHeaders(raw, { eventId: 'evt-1', webhookId: 'wh-1' });
    assert.deepEqual(receive(raw, headers), {
      status: 200,
      event: {
        eventId: 'evt-1',
        webhookId: 'wh-1',
        topic: 'orders/paid',
        shopDomain: 'demo-synthetic.myshopify.com',
        externalOrderId: '9001',
        amountCents: 24990,
        currency: 'EUR',
      },
    });
  });

  it('refuses a missing, empty, malformed or wrong signature, or a missing raw body', () => {
    const valid = shopifyHeaders(raw);
    const { 'x-shopify-hmac-sha256': _removed, ...unsigned } = valid;
    const signature = (value) => ({ ...valid, 'x-shopify-hmac-sha256': value });
    const other = signWebhookPayload('other bytes', SECRET);

    assert.equal(receive(raw, unsigned).status, 401);
    assert.equal(receive(raw, signature('')).status, 401);
    assert.equal(receive(raw, signature('invalid')).status, 401);
    assert.equal(receive(raw, signature(other)).status, 401);
    assert.equal(receive(raw, signature([other, other])).status, 401);
    assert.equal(receive(raw, valid, {}).status, 401);
    assert.equal(receive(raw, valid, { data: { data: '' } }).status, 401);
    assert.equal(receive(Buffer.from('{}'), valid).status, 401);
  });

  it('refuses a multipart upload that impersonates the raw body', () => {
    // n8n ignores rawBody on multipart requests: a file named "data" replaces the signed bytes,
    // while the form fields would become json.body.
    const valid = shopifyHeaders(raw);
    const multipart = { ...valid, 'content-type': 'multipart/form-data; boundary=x' };
    assert.equal(receive(raw, multipart).status, 401);
    const uploaded = { data: { id: 'filesystem-v2:x', data: 'filesystem-v2' } };
    assert.equal(receive(raw, valid, uploaded).status, 401);
  });

  it('reads the order from the signed bytes, never from the parsed body', () => {
    assert.equal(receive(raw, shopifyHeaders(raw)).event.amountCents, 24990);
  });

  it('applies exactly the rules of server/shopify-order.mjs', () => {
    const order = (overrides) => shopifyOrder(9002, '10.00', overrides);
    const payloads = [
      order(),
      order({ id: '9002' }),
      order({ id: 9003 }),
      order({ id: 0, admin_graphql_api_id: undefined }),
      order({ id: 1.5, admin_graphql_api_id: undefined }),
      order({ id: '01', admin_graphql_api_id: undefined }),
      order({ id: undefined }),
      order({ id: null }),
      order({ admin_graphql_api_id: undefined }),
      order({ id: Number('820982911946154508'), admin_graphql_api_id: undefined }),
      order({
        id: Number('820982911946154508'),
        admin_graphql_api_id: 'gid://shopify/Order/820982911946154508',
      }),
      ...['0', '0.00', '1', '1.5', '19.99', '999999999999.99', '1e3', '-1', '1.234', '', ' 1', '1,00']
        .map((total_price) => order({ total_price })),
      ...[10, null, undefined, {}].map((total_price) => order({ total_price })),
      ...['EUR', 'USD', 'GBP', 'CHF', 'CAD', 'JPY', 'eur', '', null, undefined, ['EUR']]
        .map((currency) => order({ currency })),
      [], null, 'text', 12, true,
    ];
    const headerSets = [
      {},
      { 'x-shopify-event-id': '' },
      { 'x-shopify-webhook-id': '' },
      { 'x-shopify-event-id': '', 'x-shopify-webhook-id': '' },
      { 'x-shopify-event-id': 'e'.repeat(201) },
      { 'x-shopify-webhook-id': 'w'.repeat(201) },
      { 'x-shopify-topic': 'orders/updated' },
      { 'x-shopify-topic': '' },
      { 'x-shopify-shop-domain': '' },
    ];

    let accepted = 0;
    let rejected = 0;
    for (const payload of payloads) {
      for (const overrides of headerSets) {
        const body = Buffer.from(JSON.stringify(payload));
        const headers = { ...shopifyHeaders(body), ...overrides };
        const expected = normalizeShopifyOrder(headers, JSON.parse(body.toString()));
        const actual = receive(body, headers);
        if (expected.ok) {
          accepted += 1;
          const { idempotencyKey: _derivedBySql, ...event } = expected.event;
          assert.deepEqual(actual, { status: 200, event });
        } else {
          rejected += 1;
          assert.deepEqual(actual, { status: 400, reason: expected.reason });
        }
      }
    }
    assert.ok(accepted > 50 && rejected > 50, `unbalanced inputs: ${accepted}/${rejected}`);
  });

  it('rejects signed bytes that are not valid UTF-8 JSON', () => {
    for (const body of [Buffer.from('{"id":'), Buffer.from([0x22, 0xff, 0x22])]) {
      assert.deepEqual(receive(body, shopifyHeaders(body)), { status: 400, reason: 'INVALID_JSON' });
    }
  });

  it('classifies every delivery outcome, within three attempts', () => {
    const classify = (response, runIndex) =>
      runCode(intake(), 'Classer Issue Livraison', {
        input: [{ json: response }],
        nodes: {
          'Persister Evenement et Livraison': [{ json: { delivery_id: '7', lease_token: 'lease' } }],
        },
        runIndex,
      })[0].json;

    const created = classify({ statusCode: 201, body: { record: { erpRecordId: 'ERP-1' } } }, 1);
    assert.deepEqual(
      [created.delivered, created.retry, created.erpRecordId, created.error, created.attempt],
      [true, false, 'ERP-1', null, 2],
    );
    assert.equal(classify({ statusCode: 200 }, 0).delivered, true);

    const network = { error: { code: 'ECONNRESET', message: 'socket hang up' } };
    for (const response of [{ statusCode: 429 }, { statusCode: 500 }, { statusCode: 503 }, network]) {
      const outcomes = [0, 1, 2].map((run) => classify(response, run));
      assert.deepEqual(outcomes.map((o) => o.retry), [true, true, false]);
      assert.deepEqual(outcomes.map((o) => o.backoffSeconds), [1, 2, 4]);
      assert.ok(outcomes.every((o) => o.retryable && !o.delivered));
    }
    assert.equal(classify(network, 0).error, 'NETWORK_ECONNRESET');
    assert.equal(classify({ error: 'timeout' }, 0).error, 'NETWORK_timeout');

    for (const statusCode of [204, 301, 400, 401, 404, 409, 422]) {
      const outcome = classify({ statusCode, body: {} }, 0);
      assert.deepEqual(
        [outcome.delivered, outcome.retry, outcome.retryable, outcome.error],
        [false, false, false, `HTTP_${statusCode}`],
      );
    }
  });
});

describe('n8n workflow 02: Code nodes executed outside n8n', () => {
  it('links each outcome to the row of the current iteration', () => {
    const row = { dlq_id: '3', lease_token: 'lease-3' };
    const classify = (response) =>
      runCode(replay(), 'Classer Issue Rejeu', {
        input: [{ json: response }],
        // Output 0 is "done", output 1 is the current row.
        nodes: { 'Boucle Ligne par Ligne': [undefined, { json: row }] },
      })[0].json;

    const ok = classify({ statusCode: 200, body: { record: { erpRecordId: 'ERP-9' } } });
    assert.deepEqual(
      [ok.dlqId, ok.leaseToken, ok.delivered, ok.erpRecordId],
      ['3', 'lease-3', true, 'ERP-9'],
    );
    assert.deepEqual(
      [503, 429, 400, 409, 422].map((statusCode) => classify({ statusCode }).retryable),
      [true, true, false, false, false],
    );
    assert.equal(classify({ error: { code: 'ECONNREFUSED' } }).retryable, true);
  });

  it('summarizes the run, including rows whose finalization failed', () => {
    const summarize = (claimed, finalized) =>
      runCode(replay(), 'Resumer Rejeu', {
        input: finalized.map((json) => ({ json })),
        nodes: {
          'Reserver Lot DLQ': claimed.map((json) => ({ json })),
          'Recuperer Livraisons Orphelines': [{ json: { recovered_count: 1 } }],
          'Ecarter Lignes Epuisees': [{ json: { discarded_count: 2 } }],
        },
      })[0].json;

    const base = { orphansRecovered: 1, exhaustedDiscarded: 2 };
    assert.deepEqual(summarize([{}], [{}]), {
      ...base, claimed: 0, replayed: 0, pending: 0, discarded: 0, unfinalized: 0,
    });
    const rows = [1, 2, 3, 4, 5].map((dlq_id) => ({ dlq_id }));
    const finalized = [
      { dlq_id: 1, dlq_status: 'replayed' },
      { dlq_id: 2, dlq_status: 'pending' },
      { dlq_id: 3, dlq_status: 'discarded' },
      { message: 'connection lost', error: {} },
      {},
    ];
    assert.deepEqual(summarize(rows, finalized), {
      ...base, claimed: 5, replayed: 1, pending: 1, discarded: 1, unfinalized: 2,
    });
  });
});
