import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildCredentials, WORKFLOW_IDS } from '../scripts/n8n-bootstrap.mjs';
import { loadWorkflow, WORKFLOW_FILES } from '../scripts/validate-workflows.mjs';

const read = (file) =>
  fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const ENV = {
  PROOF_WORKFLOWS_DIR: '/workflows',
  PROOF_DB_HOST: 'postgres',
  PROOF_DB_PORT: '5432',
  PROOF_DB_NAME: 'n8n_proof',
  PROOF_DB_USER: 'n8n_proof',
  PROOF_DB_PASSWORD: 'pw',
  PROOF_SHOPIFY_HMAC_SECRET: 'hmac',
  PROOF_REPLAY_TOKEN: 'token',
};

describe('Stack configuration', () => {
  it('bootstraps every credential and workflow the stack refers to', () => {
    const workflows = Object.values(WORKFLOW_FILES).map(loadWorkflow);
    assert.deepEqual(workflows.map((w) => w.id).sort(), [...WORKFLOW_IDS].sort());

    const provisioned = new Map(buildCredentials(ENV).map((c) => [c.id, c]));
    const used = new Set();
    for (const workflow of workflows) {
      for (const node of workflow.nodes) {
        for (const [type, { id, name }] of Object.entries(node.credentials ?? {})) {
          const credential = provisioned.get(id);
          assert.deepEqual([credential?.type, credential?.name], [type, name], node.name);
          used.add(id);
        }
      }
    }
    assert.deepEqual([...used].sort(), [...provisioned.keys()].sort());
  });

  it('refuses to bootstrap with a missing secret', () => {
    for (const name of Object.keys(ENV)) {
      assert.throws(() => buildCredentials({ ...ENV, [name]: '' }), new RegExp(name));
    }
  });

  it('gives the bootstrap every variable it requires', () => {
    const compose = read('docker-compose.yml');
    for (const name of Object.keys(ENV)) {
      assert.match(compose, new RegExp(`^\\s+${name}: \\S+`, 'm'));
    }
  });

  it('pins every image to an exact version, n8n 2.x included', () => {
    const compose = read('docker-compose.yml');
    const images = [...compose.matchAll(/^\s*(?:image|x-n8n-image): (?:&\S+ )?([^*\s]\S*)$/gm)].map(
      (m) => m[1],
    );
    assert.equal(images.length, 3);
    for (const image of images) assert.match(image, /:\d+\.\d+(\.\d+)?(-alpine)?$/);
    assert.ok(images.some((image) => /^n8nio\/n8n:2\.\d+\.\d+$/.test(image)));
  });

  it('publishes ports on loopback only', () => {
    const ports = [...read('docker-compose.yml').matchAll(/^\s+- "([\d.:]+:\d+)"$/gm)];
    assert.equal(ports.length, 4);
    for (const [, port] of ports) assert.match(port, /^127\.0\.0\.1:/);
  });

  it('covers every query parameter and column of the workflows in the SQL schema', () => {
    const schema = read('sql/001_webhook_dlq.sql');
    const columns = {};
    for (const [, table, body] of schema.matchAll(
      /CREATE TABLE IF NOT EXISTS (\w+) \(\r?\n([\s\S]*?)\r?\n\);/g,
    )) {
      columns[table] = [...body.matchAll(/^ {2}([a-z_]+)\s+[A-Z]/gm)].map((m) => m[1]);
    }
    assert.deepEqual(Object.keys(columns), ['webhook_events', 'webhook_deliveries', 'webhook_dlq']);

    for (const workflow of Object.values(WORKFLOW_FILES).map(loadWorkflow)) {
      for (const { name, parameters } of workflow.nodes.filter((n) => n.parameters.query)) {
        const { query } = parameters;
        for (const [, table, list] of query.matchAll(/INSERT INTO (\w+)\s*\(([^)]+)\)/g)) {
          for (const column of list.split(',').map((c) => c.trim())) {
            assert.ok(columns[table]?.includes(column), `${name}: ${table}.${column}`);
          }
        }
        for (const [, table, set] of query.matchAll(
          /UPDATE (\w+)(?: AS \w+)?\s+SET ([\s\S]*?)\s+(?:FROM|WHERE) /g,
        )) {
          for (const [, column] of set.matchAll(/(?:^|,)\s*([a-z_]+) = /g)) {
            assert.ok(columns[table]?.includes(column), `${name}: ${table}.${column}`);
          }
        }
      }
    }
  });
});
