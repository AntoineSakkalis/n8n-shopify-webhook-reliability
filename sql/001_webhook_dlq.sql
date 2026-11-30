-- 1. Transport ledger: one row per Shopify event, whatever happens to it next.
--    A redelivered event hits ON CONFLICT (event_id) DO NOTHING.
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id          TEXT PRIMARY KEY,
  webhook_id        TEXT,
  topic             TEXT NOT NULL,
  shop_domain       TEXT,
  external_order_id TEXT NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Business deliveries: one row per order, even when two distinct events describe it.
--
--    processing ──> delivered
--        │
--        └──> pending_dlq ──> delivered | discarded
--
--    The row is created already leased by the execution that accepted the webhook. If n8n dies
--    after answering 200, the lease expires and workflow 02 moves the row to the DLQ.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  first_event_id    TEXT NOT NULL REFERENCES webhook_events (event_id),
  topic             TEXT NOT NULL,
  external_order_id TEXT NOT NULL,
  -- Derived by the database, so no caller can send a different key for the same order.
  -- It carries no UNIQUE constraint of its own: (topic, external_order_id) already implies it, and
  -- a second unique index would raise 23505 in races that ON CONFLICT does not arbitrate.
  idempotency_key   TEXT GENERATED ALWAYS AS ('shopify:' || topic || ':' || external_order_id) STORED,
  amount_cents      BIGINT NOT NULL CHECK (amount_cents >= 0),
  currency          TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status            TEXT NOT NULL CHECK (status IN ('processing', 'delivered', 'pending_dlq', 'discarded')),
  lease_token       UUID,
  lease_expires_at  TIMESTAMPTZ,
  http_attempts     INTEGER NOT NULL DEFAULT 0,
  last_http_status  INTEGER,
  last_error        TEXT,
  erp_record_id     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at      TIMESTAMPTZ,
  CONSTRAINT webhook_deliveries_business_key UNIQUE (topic, external_order_id),
  CONSTRAINT webhook_deliveries_lease CHECK (
    (status = 'processing' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (status <> 'processing' AND lease_token IS NULL AND lease_expires_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_lease
  ON webhook_deliveries (lease_expires_at) WHERE status = 'processing';

-- 3. Dead-letter queue: deliveries whose bounded retries failed, or whose execution died.
--
--    pending ──> processing ──> replayed
--       ▲            │
--       └────────────┴──> discarded   (attempts >= max_attempts, terminal)
--
--    retryable = FALSE: the target API refused the order for good (400, 409, 422...). Replay leaves
--    such a row alone until someone fixes the cause and sets retryable back to TRUE.
CREATE TABLE IF NOT EXISTS webhook_dlq (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id       BIGINT NOT NULL UNIQUE REFERENCES webhook_deliveries (id),
  idempotency_key   TEXT NOT NULL,
  external_order_id TEXT NOT NULL,
  amount_cents      BIGINT NOT NULL CHECK (amount_cents >= 0),
  currency          TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'processing', 'replayed', 'discarded')),
  retryable         BOOLEAN NOT NULL DEFAULT TRUE,
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts      INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  lease_token       UUID,
  lease_expires_at  TIMESTAMPTZ,
  last_http_status  INTEGER,
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  replayed_at       TIMESTAMPTZ,
  discarded_at      TIMESTAMPTZ,
  CONSTRAINT webhook_dlq_lease CHECK (
    (status = 'processing' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (status <> 'processing' AND lease_token IS NULL AND lease_expires_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_webhook_dlq_open
  ON webhook_dlq (created_at, id) WHERE status IN ('pending', 'processing');
