import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * One-shot provisioning of the n8n instance, run inside the n8n image before the server starts:
 * credentials (from the environment, never from the repository), workflows, publication.
 * Self-contained: only this file is mounted in the container.
 */
export const WORKFLOW_IDS = ['shopifyOrderSync', 'shopifyDlqReplay'];

const REQUIRED_ENV = [
  'PROOF_WORKFLOWS_DIR',
  'PROOF_DB_HOST',
  'PROOF_DB_PORT',
  'PROOF_DB_NAME',
  'PROOF_DB_USER',
  'PROOF_DB_PASSWORD',
  'PROOF_SHOPIFY_HMAC_SECRET',
  'PROOF_REPLAY_TOKEN',
];

/** The ids and names are those the workflows reference. */
export function buildCredentials(env) {
  const missing = REQUIRED_ENV.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Missing environment variable(s): ${missing.join(', ')}`);

  return [
    {
      id: 'proofPostgresDb1',
      name: 'Proof PostgreSQL',
      type: 'postgres',
      data: {
        host: env.PROOF_DB_HOST,
        port: Number(env.PROOF_DB_PORT),
        database: env.PROOF_DB_NAME,
        user: env.PROOF_DB_USER,
        password: env.PROOF_DB_PASSWORD,
        maxConnections: 20,
        allowUnauthorizedCerts: false,
        ssl: 'disable',
      },
    },
    {
      id: 'proofShopifyHmac',
      name: 'Shopify HMAC Secret',
      type: 'crypto',
      data: { hmacSecret: env.PROOF_SHOPIFY_HMAC_SECRET },
    },
    {
      id: 'proofReplayToken',
      name: 'DLQ Replay Token',
      type: 'httpHeaderAuth',
      data: { name: 'X-Replay-Token', value: env.PROOF_REPLAY_TOKEN },
    },
  ];
}

function n8n(args, { capture = false } = {}) {
  console.log(`[bootstrap] n8n ${args.join(' ')}`);
  const result = spawnSync('n8n', args, {
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`n8n ${args[0]} exited with code ${result.status}`);
  return result.stdout ?? '';
}

function publishedIds() {
  const output = n8n(['list:workflow', '--active=true', '--onlyId'], { capture: true });
  return WORKFLOW_IDS.filter((id) => output.includes(id));
}

export function bootstrap(env) {
  const credentials = buildCredentials(env);

  // Importing again would unpublish the workflows of a running instance.
  if (publishedIds().length === WORKFLOW_IDS.length) {
    console.log('[bootstrap] already provisioned (docker compose down -v to start over)');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'n8n-bootstrap-'));
  try {
    const file = path.join(dir, 'credentials.json');
    fs.writeFileSync(file, JSON.stringify(credentials), { mode: 0o600 });
    n8n(['import:credentials', `--input=${file}`]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  n8n(['import:workflow', '--separate', `--input=${env.PROOF_WORKFLOWS_DIR}`]);
  for (const id of WORKFLOW_IDS) n8n(['publish:workflow', `--id=${id}`]);

  const published = publishedIds();
  if (published.length !== WORKFLOW_IDS.length) {
    throw new Error(`Published ${JSON.stringify(published)}, expected ${WORKFLOW_IDS}`);
  }
  console.log('[bootstrap] credentials, workflows and webhooks are ready');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    bootstrap(process.env);
  } catch (err) {
    console.error(`[bootstrap] ${err.message}`);
    process.exit(1);
  }
}
