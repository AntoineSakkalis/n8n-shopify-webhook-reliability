import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockErpServer } from '../server/mock-erp.mjs';
import { CONTROL_TOKEN, makeTempDir, startStack } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ORDER = { orderId: '8001', amountCents: 1000, currency: 'EUR' };

describe('Mock ERP contract', () => {
  const postOrder = (stack, body, headers = {}) =>
    fetch(`${stack.erpUrl}/erp/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('requires the Idempotency-Key header, with no fallback on the body or the order id', async () => {
    const stack = await startStack();
    try {
      const inBodyOnly = await postOrder(stack, { ...ORDER, idempotencyKey: 'in-body' });
      assert.equal(inBodyOnly.status, 400);
      assert.equal((await inBodyOnly.json()).error, 'MISSING_IDEMPOTENCY_KEY');
      assert.equal((await postOrder(stack, ORDER, { 'idempotency-key': '   ' })).status, 400);
      assert.deepEqual(await stack.records(), []);

      // A caller that changes its key creates a visible duplicate: orderId must not hide it.
      assert.equal((await postOrder(stack, ORDER, { 'idempotency-key': 'key-a' })).status, 201);
      assert.equal((await postOrder(stack, ORDER, { 'idempotency-key': 'key-a' })).status, 200);
      assert.equal((await postOrder(stack, ORDER, { 'idempotency-key': 'key-b' })).status, 201);
      assert.equal((await stack.records()).length, 2);

      const reused = { ...ORDER, amountCents: 1 };
      assert.equal((await postOrder(stack, reused, { 'idempotency-key': 'key-a' })).status, 422);
    } finally {
      await stack.close();
    }
  });

  it('answers 409 while the same key is still being committed', async () => {
    const stack = await startStack({ erp: { commitLatencyMs: 100 } });
    try {
      const responses = await Promise.all([
        postOrder(stack, ORDER, { 'idempotency-key': 'same' }),
        postOrder(stack, ORDER, { 'idempotency-key': 'same' }),
      ]);
      assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
      assert.equal((await stack.records()).length, 1);
    } finally {
      await stack.close();
    }
  });

  it('isolates fault injection on its own port, behind a token', async () => {
    const stack = await startStack();
    try {
      const body = JSON.stringify({ orderId: '*', mode: '503', times: null });
      const inject = (url, headers) => fetch(url, { method: 'POST', headers, body });

      assert.equal((await inject(`${stack.erpUrl}/control/faults`)).status, 404);
      assert.equal((await inject(`${stack.erpUrl}/admin/fault`)).status, 404);
      assert.equal((await inject(`${stack.controlUrl}/control/faults`)).status, 401);
      const wrong = { 'x-control-token': `${CONTROL_TOKEN}x` };
      assert.equal((await inject(`${stack.controlUrl}/control/faults`, wrong)).status, 401);

      const headers = { 'idempotency-key': 'k', 'x-mock-fault': '503' };
      assert.equal((await postOrder(stack, ORDER, headers)).status, 201);
    } finally {
      await stack.close();
    }
  });

  it('keeps records, faults and the call log across a restart, and rejects a damaged file', async () => {
    const tmp = makeTempDir();
    const options = {
      dataFile: path.join(tmp.dir, 'erp.json'),
      control: { port: 0, token: CONTROL_TOKEN },
    };
    const send = (port, key) =>
      fetch(`http://127.0.0.1:${port}/erp/orders`, {
        method: 'POST',
        headers: { 'idempotency-key': key },
        body: JSON.stringify(ORDER),
      });
    try {
      let erp = createMockErpServer(options);
      let info = await erp.start();
      assert.equal((await send(info.port, 'k1')).status, 201);
      await erp.stop();

      erp = createMockErpServer(options);
      info = await erp.start();
      assert.equal((await send(info.port, 'k1')).status, 200);
      const calls = await fetch(`http://127.0.0.1:${info.controlPort}/control/calls`, {
        headers: { 'x-control-token': CONTROL_TOKEN },
      });
      assert.equal((await calls.json()).count, 2);
      await erp.stop();

      fs.writeFileSync(options.dataFile, '{"records": [');
      assert.throws(() => createMockErpServer(options), { code: 'STATE_FILE_CORRUPTED' });
    } finally {
      tmp.remove();
    }
  });
});

describe('Command line entry points', () => {
  /** Starts a server like a user would, and resolves with its first output line. */
  function startCli(command, args, options) {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    const firstLine = new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`No output. stderr: ${stderr}`)), 15_000);
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.stdout.on('data', (d) => {
        stdout += d;
        const line = stdout.split(/\r?\n/).find((l) => l.startsWith('{'));
        if (!line) return;
        clearTimeout(timer);
        resolve(JSON.parse(line));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Exited early with code ${code}. stdout: ${stdout} stderr: ${stderr}`));
      });
    });
    return { child, firstLine };
  }

  async function expectRunning(cli) {
    try {
      const info = await cli.firstLine;
      assert.equal(info.status, 'listening');
      const health = await fetch(`http://127.0.0.1:${info.port}/health`);
      assert.equal((await health.json()).ok, true);
      assert.equal(cli.child.exitCode, null, 'the process must stay alive');
      return info;
    } finally {
      const exited = new Promise((resolve) => cli.child.once('exit', resolve));
      if (cli.child.exitCode === null && cli.child.kill()) await exited;
    }
  }

  for (const script of ['mock-erp', 'webhook-gateway']) {
    const env = (dir) => ({
      ...process.env,
      HOST: '',
      MOCK_ERP_PORT: '0',
      GATEWAY_PORT: '0',
      MOCK_ERP_DATA: path.join(dir, 'erp.json'),
      GATEWAY_STATE: path.join(dir, 'gateway.json'),
    });

    it(`server/${script}.mjs stays up and answers /health`, async () => {
      const tmp = makeTempDir();
      try {
        const cli = startCli(process.execPath, [`server/${script}.mjs`], {
          cwd: ROOT,
          env: env(tmp.dir),
        });
        const info = await expectRunning(cli);
        assert.equal(info.host, '127.0.0.1', 'loopback only, unless HOST says otherwise');
      } finally {
        tmp.remove();
      }
    });

    it(
      `server/${script}.mjs starts whatever the drive-letter case`,
      { skip: process.platform !== 'win32' && 'Windows only' },
      async () => {
        for (const convert of ['toLowerCase', 'toUpperCase']) {
          const tmp = makeTempDir();
          try {
            const entry = path.join(ROOT, 'server', `${script}.mjs`);
            const recased = entry[0][convert]() + entry.slice(1);
            await expectRunning(startCli(process.execPath, [recased], { env: env(tmp.dir) }));
          } finally {
            tmp.remove();
          }
        }
      },
    );

    it(`server/${script}.mjs starts through a linked directory`, async () => {
      const tmp = makeTempDir();
      try {
        const link = path.join(tmp.dir, 'linked-server');
        fs.symlinkSync(path.join(ROOT, 'server'), link, 'junction');
        const entry = path.join(link, `${script}.mjs`);
        await expectRunning(startCli(process.execPath, [entry], { env: env(tmp.dir) }));
      } finally {
        tmp.remove();
      }
    });

    it(`server/${script}.mjs exits with code 1 on a damaged state file`, async () => {
      const tmp = makeTempDir();
      try {
        for (const name of ['erp.json', 'gateway.json']) {
          fs.writeFileSync(path.join(tmp.dir, name), '{');
        }
        const { child, firstLine } = startCli(process.execPath, [`server/${script}.mjs`], {
          cwd: ROOT,
          env: env(tmp.dir),
        });
        await assert.rejects(firstLine, /code 1.*STATE_FILE_CORRUPTED/s);
        assert.equal(child.exitCode, 1);
      } finally {
        tmp.remove();
      }
    });
  }

  it('does not start anything when a server module is merely imported', async () => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', "await import('./server/mock-erp.mjs')"],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    assert.deepEqual([code, stdout], [0, '']);
  });
});
