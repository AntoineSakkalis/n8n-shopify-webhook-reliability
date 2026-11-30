# n8n-shopify-webhook-reliability — Workspace Index

- **Purpose:** Engineering proof repository. Zero secrets, zero client data, zero npm dependencies (Node >= 20 built-in test runner).
- **Node prototype + static workflow checks (no Docker):** `npm test`, `npm run validate:workflows`
- **Real n8n + Postgres + Mock ERP:** `docker compose up -d`, then `npm run test:docker` (truncates the local proof tables)
- **Importable n8n workflows:** `workflows/01-shopify-order-sync-hardened.json`, `workflows/02-dlq-controlled-replay.json`
- **Normalization rules exist twice** (`server/shopify-order.mjs` and the Code node of workflow 01): change both, `tests/workflows-static.test.mjs` compares them.
- **Changing the pinned n8n version:** re-check node type versions in `scripts/validate-workflows.mjs`.
