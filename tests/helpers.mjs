import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockErpServer } from '../server/mock-erp.mjs';
import { createWebhookGateway, signWebhookPayload } from '../server/webhook-gateway.mjs';

export const SECRET = 'synthetic_hmac_secret_for_tests';
export const CONTROL_TOKEN = 'synthetic_control_token_for_tests';

export function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhook-proof-'));
  return { dir, remove: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

/** Trimmed-down but realistic Shopify `orders/paid` payload (synthetic data). */
export function shopifyOrder(id, totalPrice, overrides = {}) {
  return {
    id,
    admin_graphql_api_id: `gid://shopify/Order/${id}`,
    name: `#${String(id).slice(-4)}`,
    currency: 'EUR',
    total_price: totalPrice,
    financial_status: 'paid',
    note: 'Livraison à l’étage — « fragile » ✓',
    line_items: [{ id: 1, title: 'Article de démonstration', quantity: 1, price: totalPrice }],
    ...overrides,
  };
}

export function shopifyHeaders(rawBody, { eventId, webhookId, secret = SECRET, ...extra } = {}) {
  return {
    'content-type': 'application/json',
    'x-shopify-topic': 'orders/paid',
    'x-shopify-shop-domain': 'demo-synthetic.myshopify.com',
    'x-shopify-event-id': eventId ?? `evt-${Math.random().toString(36).slice(2)}`,
    'x-shopify-webhook-id': webhookId ?? `wh-${Math.random().toString(36).slice(2)}`,
    'x-shopify-hmac-sha256': signWebhookPayload(rawBody, secret),
    ...extra,
  };
}

/** Starts an isolated mock ERP (data + control planes) and a gateway on ephemeral ports. */
export async function startStack({ erp: erpOptions = {}, gateway: gatewayOptions = {} } = {}) {
  const tmp = makeTempDir();
  const stateFile = path.join(tmp.dir, 'gateway-state.json');
  const erp = createMockErpServer({
    dataFile: path.join(tmp.dir, 'erp-db.json'),
    control: { port: 0, token: CONTROL_TOKEN },
    ...erpOptions,
  });
  const erpInfo = await erp.start();
  const erpUrl = `http://127.0.0.1:${erpInfo.port}`;
  const controlUrl = `http://127.0.0.1:${erpInfo.controlPort}`;

  const stack = { erpUrl, controlUrl, stateFile };
  let gateway;

  stack.startGateway = async (overrides = {}) => {
    gateway = createWebhookGateway({
      erpBaseUrl: erpUrl,
      webhookSecret: SECRET,
      stateFile,
      retryBaseDelayMs: 5,
      ...gatewayOptions,
      ...overrides,
    });
    stack.gatewayUrl = `http://127.0.0.1:${(await gateway.start()).port}`;
  };
  stack.stopGateway = () => gateway.stop();

  stack.post = async (rawBody, headers) => {
    const res = await fetch(`${stack.gatewayUrl}/webhooks/shopify-order`, {
      method: 'POST',
      headers,
      body: rawBody,
    });
    return { status: res.status, body: await res.json() };
  };
  stack.sendOrder = (order, options) => {
    const raw = Buffer.from(JSON.stringify(order));
    return stack.post(raw, shopifyHeaders(raw, options));
  };
  stack.replay = async () =>
    (await fetch(`${stack.gatewayUrl}/dlq/replay`, { method: 'POST' })).json();
  stack.state = async () => (await fetch(`${stack.gatewayUrl}/state`)).json();
  stack.records = async () => (await (await fetch(`${erpUrl}/erp/orders`)).json()).records;

  const control = (method, route, body) =>
    fetch(`${controlUrl}${route}`, {
      method,
      headers: { 'x-control-token': CONTROL_TOKEN, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then((res) => res.json());
  stack.armFault = (orderId, mode, times = 1) =>
    control('POST', '/control/faults', { orderId: String(orderId), mode, times });
  stack.clearFaults = () => control('DELETE', '/control/faults');
  stack.calls = async (orderId) =>
    (await control('GET', `/control/calls${orderId ? `?orderId=${orderId}` : ''}`)).calls;

  stack.close = async () => {
    await gateway.stop();
    await erp.stop();
    tmp.remove();
  };

  await stack.startGateway();
  return stack;
}
