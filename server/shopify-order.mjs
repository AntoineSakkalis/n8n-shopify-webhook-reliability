/**
 * Normalizes a signed Shopify `orders/paid` delivery.
 *
 * The n8n workflow embeds the same rules in its Code node, because Code nodes cannot import
 * project files. `tests/workflows-static.test.mjs` runs both on the same inputs to keep them equal.
 */
export const SUPPORTED_TOPICS = ['orders/paid'];

// Only currencies with two minor digits: 1 JPY or 1 TND is not 100 minor units.
export const SUPPORTED_CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'CAD'];

const headerValue = (headers, name) =>
  typeof headers?.[name] === 'string' ? headers[name].trim() : '';

/**
 * Shopify order IDs are 64-bit integers, and JSON.parse silently rounds those above 2^53.
 * Such an ID is only accepted through the exact string in `admin_graphql_api_id`.
 */
function readOrderId(payload) {
  const gid = /^gid:\/\/shopify\/Order\/([1-9]\d{0,19})$/.exec(payload.admin_graphql_api_id ?? '');
  const exactId = gid ? gid[1] : '';
  const { id } = payload;

  if (typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id)) {
    return exactId && exactId !== id ? '' : id;
  }
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return '';
  if (Number.isSafeInteger(id)) {
    return exactId && exactId !== String(id) ? '' : String(id);
  }
  return exactId && Number(exactId) === id ? exactId : '';
}

/** "249.00" -> 24900, on digits only: no decimal float ever touches an amount. */
function readAmountCents(totalPrice) {
  const match =
    typeof totalPrice === 'string' ? /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(totalPrice) : null;
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

export function normalizeShopifyOrder(headers, payload) {
  const reject = (reason) => ({ ok: false, reason });

  const webhookId = headerValue(headers, 'x-shopify-webhook-id');
  const eventId = headerValue(headers, 'x-shopify-event-id') || webhookId;
  if (!eventId || eventId.length > 200 || webhookId.length > 200) return reject('INVALID_EVENT_ID');

  const topic = headerValue(headers, 'x-shopify-topic');
  if (!SUPPORTED_TOPICS.includes(topic)) return reject('UNSUPPORTED_TOPIC');

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return reject('INVALID_PAYLOAD');
  }

  const externalOrderId = readOrderId(payload);
  if (!externalOrderId) return reject('INVALID_ORDER_ID');

  const amountCents = readAmountCents(payload.total_price);
  if (amountCents === null) return reject('INVALID_TOTAL_PRICE');

  if (!SUPPORTED_CURRENCIES.includes(payload.currency)) return reject('UNSUPPORTED_CURRENCY');

  return {
    ok: true,
    event: {
      eventId,
      webhookId: webhookId || null,
      topic,
      shopDomain: headerValue(headers, 'x-shopify-shop-domain') || null,
      externalOrderId,
      amountCents,
      currency: payload.currency,
      idempotencyKey: `shopify:${topic}:${externalOrderId}`,
    },
  };
}
