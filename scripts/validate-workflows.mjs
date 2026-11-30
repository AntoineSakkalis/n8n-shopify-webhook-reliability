import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../server/is-main.mjs';

export const WORKFLOWS_DIR = fileURLToPath(new URL('../workflows/', import.meta.url));
export const WORKFLOW_FILES = {
  intake: '01-shopify-order-sync-hardened.json',
  replay: '02-dlq-controlled-replay.json',
};

export function loadWorkflow(file) {
  return JSON.parse(fs.readFileSync(`${WORKFLOWS_DIR}${file}`, 'utf8'));
}

const TYPE = (name) => `n8n-nodes-base.${name}`;
const TRIGGERS = [TYPE('webhook'), TYPE('manualTrigger'), TYPE('scheduleTrigger')];
const OUTPUT_COUNT = { [TYPE('if')]: 2, [TYPE('splitInBatches')]: 2 };

// Type versions checked against the source of the image pinned in docker-compose.yml.
const ALLOWED_VERSIONS = {
  [TYPE('webhook')]: [2.1],
  [TYPE('manualTrigger')]: [1],
  [TYPE('scheduleTrigger')]: [1.2],
  [TYPE('code')]: [2],
  [TYPE('if')]: [2.2],
  [TYPE('crypto')]: [2],
  [TYPE('postgres')]: [2.6],
  [TYPE('httpRequest')]: [4.2],
  [TYPE('respondToWebhook')]: [1.4],
  [TYPE('splitInBatches')]: [3],
  [TYPE('wait')]: [1.1],
};

const FORBIDDEN = [
  [/\brequire\s*\(/, 'require() is blocked in Code nodes'],
  [/\bimport\s*\(/, 'import() is blocked in Code nodes'],
  [/\$env\b/, '$env is blocked by default in n8n 2.x'],
  [/\bprocess\s*\./, 'process is not available in Code nodes'],
  [/JSON\s*\.\s*stringify/, 'JSON.stringify must never rebuild signed bytes'],
];

/** Every string found anywhere in a value. */
function* stringsOf(value) {
  if (typeof value === 'string') yield value;
  else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) yield* stringsOf(child);
  }
}

/** Edges as { from, output, to }. */
export function edgesOf(workflow) {
  return Object.entries(workflow.connections ?? {}).flatMap(([from, { main = [] }]) =>
    main.flatMap((targets, output) => (targets ?? []).map((t) => ({ from, output, to: t.node }))),
  );
}

/** Names reachable from `starts`, following only the edges accepted by `keep`. */
export function reachable(workflow, starts, keep = () => true) {
  const edges = edgesOf(workflow).filter(keep);
  const seen = new Set(starts);
  const queue = [...starts];
  while (queue.length > 0) {
    const name = queue.shift();
    for (const { from, to } of edges) {
      if (from === name && !seen.has(to)) {
        seen.add(to);
        queue.push(to);
      }
    }
  }
  return seen;
}

function checkStructure(workflow, report) {
  const names = workflow.nodes.map((n) => n.name);
  const ids = workflow.nodes.map((n) => n.id);
  if (new Set(names).size !== names.length) report('duplicate node name');
  if (new Set(ids).size !== ids.length) report('duplicate node id');
  if (!workflow.id) report('missing workflow id (needed by the bootstrap)');
  if (Object.keys(workflow.pinData ?? {}).length > 0) report('pinned data must not be published');
  if (workflow.settings?.binaryMode !== 'separate') report('binaryMode must be "separate"');
  if (!(workflow.settings?.executionTimeout < 120)) {
    report('executionTimeout must be shorter than the two-minute lease');
  }

  for (const node of workflow.nodes) {
    const versions = ALLOWED_VERSIONS[node.type];
    if (!versions) report(`${node.name}: unexpected node type ${node.type}`);
    else if (!versions.includes(node.typeVersion)) {
      report(`${node.name}: unchecked typeVersion ${node.typeVersion}`);
    }
    if (!Array.isArray(node.position) || node.position.length !== 2) {
      report(`${node.name}: invalid position`);
    }
    for (const text of stringsOf(node.parameters)) {
      for (const [pattern, why] of FORBIDDEN) if (pattern.test(text)) report(`${node.name}: ${why}`);
    }
    for (const credential of Object.values(node.credentials ?? {})) {
      const extra = Object.keys(credential).filter((k) => k !== 'id' && k !== 'name');
      if (extra.length > 0) report(`${node.name}: credential must be a reference only`);
    }
  }

  for (const [from, { main = [] }] of Object.entries(workflow.connections)) {
    const source = workflow.nodes.find((n) => n.name === from);
    if (!source) {
      report(`connection from unknown node "${from}"`);
      continue;
    }
    const outputs = OUTPUT_COUNT[source.type] ?? 1;
    if (main.length > outputs) report(`${from}: connected output beyond its ${outputs} output(s)`);
    for (const target of main.flat()) {
      if (!names.includes(target?.node)) report(`${from}: connected to unknown "${target?.node}"`);
    }
  }

  const triggers = workflow.nodes.filter((n) => TRIGGERS.includes(n.type)).map((n) => n.name);
  const live = reachable(workflow, triggers);
  for (const name of names) if (!live.has(name)) report(`${name}: unreachable from any trigger`);

  // Every $('Node') reference has to exist and to run before the node that reads it.
  for (const node of workflow.nodes) {
    for (const text of stringsOf(node.parameters)) {
      for (const [, ref] of text.matchAll(/\$\('([^']+)'\)/g)) {
        if (!names.includes(ref)) report(`${node.name}: reference to unknown node "${ref}"`);
        else if (!reachable(workflow, [ref]).has(node.name)) {
          report(`${node.name}: "${ref}" never runs before it`);
        }
      }
    }
  }
}

function checkNode(node, report) {
  const p = node.parameters ?? {};
  const say = (message) => report(`${node.name}: ${message}`);

  if (node.retryOnFail) say('retryOnFail is not allowed, retries are an explicit bounded loop');
  if (node.onError === 'continueErrorOutput') say('continueErrorOutput is not allowed');

  if (node.type === TYPE('if')) {
    const c = p.conditions ?? {};
    const legacy = ['boolean', 'string', 'number', 'dateTime'].filter((k) => k in c);
    if (legacy.length > 0) say(`IF v1 schema (${legacy}) is ignored by IF v2`);
    if (!Array.isArray(c.conditions) || c.conditions.length === 0) say('IF v2 has no conditions[]');
    if (!['and', 'or'].includes(c.combinator)) say('IF v2 has no combinator');
    if (c.options?.typeValidation !== 'strict') say('IF v2 must validate types strictly');
    for (const condition of c.conditions ?? []) {
      const { operator = {}, leftValue } = condition;
      if (operator.type !== 'boolean' || operator.operation !== 'true' || !operator.singleValue) {
        say('IF v2 operator must be boolean/true');
      }
      if (!/^=\{\{.+\}\}$/s.test(leftValue ?? '')) say('IF v2 leftValue must be an expression');
    }
  }

  if (node.type === TYPE('webhook')) {
    if (!node.webhookId) say('without webhookId, the production path contains the workflow id');
    if (p.responseMode !== 'responseNode') say('the answer must come from Respond to Webhook');
    if (p.options?.rawBody !== true && p.authentication !== 'headerAuth') {
      say('neither raw body (HMAC) nor header authentication');
    }
    if (p.authentication === 'headerAuth' && !node.credentials?.httpHeaderAuth) {
      say('header authentication without credential');
    }
  }

  if (node.type === TYPE('crypto')) {
    const expected = { action: 'hmac', type: 'SHA256', encoding: 'base64', binaryData: true };
    for (const [key, value] of Object.entries(expected)) {
      if (p[key] !== value) say(`${key} must be ${value}`);
    }
    if (!node.credentials?.crypto) say('the HMAC secret must come from a credential');
    if ('secret' in p) say('inline HMAC secret');
  }

  if (node.type === TYPE('httpRequest')) {
    const headers = p.headerParameters?.parameters ?? [];
    const key = headers.find((h) => h.name === 'Idempotency-Key');
    if (!p.sendHeaders || !/idempotency_key/.test(key?.value ?? '')) {
      say('Idempotency-Key header missing');
    }
    if (/idempotency/i.test(p.jsonBody ?? '')) say('the body must not carry the idempotency key');
    if (!(p.options?.timeout > 0 && p.options.timeout <= 5000)) say('timeout must be 1-5000 ms');
    if (p.options?.redirect?.redirect?.followRedirects !== false) say('redirects must be refused');
    const response = p.options?.response?.response ?? {};
    if (!response.neverError || !response.fullResponse) say('needs neverError and fullResponse');
    if (node.onError !== 'continueRegularOutput') say('network errors must reach the classifier');
  }

  if (node.type === TYPE('postgres')) {
    if (!node.credentials?.postgres) say('no PostgreSQL credential');
    if (p.operation !== 'executeQuery') say('unexpected operation');
    if (/\{\{/.test(p.query)) say('SQL must use parameters, never expressions');
    const used = new Set([...p.query.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    const list = /^=\{\{ \[(.+)\] \}\}$/s.exec(p.options?.queryReplacement ?? '');
    const given = list ? list[1].split(',').length : 0;
    if (used.size !== given || Math.max(0, ...used) !== given) {
      say(`${given} SQL parameter(s) given, ${used.size} used`);
    }
  }
}

const nodesOf = (workflow, type) => workflow.nodes.filter((n) => n.type === TYPE(type));
const queryOf = (workflow, name) =>
  workflow.nodes.find((n) => n.name === name)?.parameters.query ?? '';

/** What must be true of every path through the intake workflow. */
function checkIntakePaths(workflow, report) {
  const webhook = nodesOf(workflow, 'webhook')[0]?.name;
  const sideEffects = [...nodesOf(workflow, 'postgres'), ...nodesOf(workflow, 'httpRequest')].map(
    (n) => n.name,
  );
  const mustCross = (gate, output, targets, why) => {
    const bypass = reachable(workflow, [webhook], (e) => !(e.from === gate && e.output === output));
    for (const target of targets) if (bypass.has(target)) report(`${target}: ${why}`);
  };

  mustCross('Enveloppe Signee ?', 0, ['HMAC SHA-256 Octets Bruts'], 'reachable without raw body');
  mustCross('HMAC Valide ?', 0, sideEffects, 'reachable without a valid HMAC');
  mustCross('Payload Valide ?', 0, sideEffects, 'reachable with an invalid payload');
  mustCross('Persister Evenement et Livraison', 0, ['Repondre 200 Immediat'], '200 before commit');

  const http = nodesOf(workflow, 'httpRequest').map((n) => n.name);
  mustCross('Repondre 200 Immediat', 0, http, 'target API called before the 200');
  mustCross('Nouvelle Livraison ?', 0, http, 'target API called for a duplicate');

  for (const gate of ['Enveloppe Signee ?', 'HMAC Valide ?']) {
    const refused = workflow.connections[gate]?.main?.[1]?.map((t) => t.node) ?? [];
    if (refused.join() !== 'Repondre 401') report(`${gate}: false output must answer 401`);
  }
  for (const [name, code] of [
    ['Repondre 401', 401],
    ['Repondre 400', 400],
    ['Repondre 200 Immediat', 200],
  ]) {
    const node = workflow.nodes.find((n) => n.name === name);
    if (node?.parameters.options?.responseCode !== code) report(`${name}: wrong status code`);
  }

  const accept = queryOf(workflow, 'Persister Evenement et Livraison');
  if (!/ON CONFLICT \(event_id\) DO NOTHING/.test(accept)) report('no event deduplication');
  if (!/ON CONFLICT \(topic, external_order_id\) DO NOTHING/.test(accept)) {
    report('no business deduplication');
  }
}

/** What the replay SQL must guarantee. */
function checkReplaySql(workflow, report) {
  const claim = queryOf(workflow, 'Reserver Lot DLQ');
  for (const [pattern, what] of [
    [/FOR UPDATE SKIP LOCKED/, 'SKIP LOCKED'],
    [/status = 'processing'/, "status = 'processing'"],
    [/lease_token = gen_random_uuid\(\)/, 'a lease token'],
    [/lease_expires_at = NOW\(\) \+ interval '2 minutes'/, 'a two-minute lease'],
    [/attempts = q\.attempts \+ 1/, 'the attempt counter'],
    [/attempts < max_attempts/, 'the max_attempts bound'],
    [/lease_expires_at < NOW\(\)/, 'the recovery of expired leases'],
    [/WHERE retryable/, 'the exclusion of permanent failures'],
    [/RETURNING q\.\*/, 'RETURNING'],
  ]) {
    if (!pattern.test(claim)) report(`claim query lacks ${what}`);
  }

  const finalize = queryOf(workflow, 'Finaliser Ligne');
  if (!/WHERE id = \$1::bigint AND lease_token = \$2::uuid/.test(finalize)) {
    report('a row must be finalized by id and lease token');
  }
  if (!/attempts >= max_attempts THEN 'discarded'/.test(finalize)) {
    report('an exhausted row must become discarded');
  }

  const loop = nodesOf(workflow, 'splitInBatches')[0];
  if (loop?.parameters.batchSize !== 1) report('rows must be finalized one by one');
  const node = workflow.nodes.find((n) => n.name === 'Finaliser Ligne');
  if (!node?.alwaysOutputData || node.onError !== 'continueRegularOutput') {
    report('a row that cannot be finalized must not stop the loop');
  }
  const back = workflow.connections['Finaliser Ligne']?.main?.[0]?.map((t) => t.node) ?? [];
  if (back.join() !== loop?.name) report('the loop is not closed');
  if (!workflow.nodes.find((n) => n.name === 'Reserver Lot DLQ')?.alwaysOutputData) {
    report('an empty claim must still answer');
  }
}

/** Returns the list of problems, empty when the workflow is valid. */
export function validateWorkflow(workflow, kind) {
  const issues = [];
  const report = (message) => issues.push(message);
  checkStructure(workflow, report);
  for (const node of workflow.nodes) checkNode(node, report);
  if (kind === 'intake') checkIntakePaths(workflow, report);
  if (kind === 'replay') checkReplaySql(workflow, report);
  return issues;
}

if (isMainModule(import.meta.url)) {
  let failed = false;
  for (const [kind, file] of Object.entries(WORKFLOW_FILES)) {
    const issues = validateWorkflow(loadWorkflow(file), kind);
    console.log(`${issues.length === 0 ? 'OK  ' : 'FAIL'} workflows/${file}`);
    for (const issue of issues) console.log(`     - ${issue}`);
    failed ||= issues.length > 0;
  }
  process.exit(failed ? 1 : 0);
}
