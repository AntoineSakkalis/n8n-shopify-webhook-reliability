export class PayloadTooLargeError extends Error {
  constructor(limit) {
    super(`Request body exceeds ${limit} bytes`);
    this.code = 'PAYLOAD_TOO_LARGE';
  }
}

/** Reads the request body as raw bytes, and stops buffering as soon as the limit is crossed. */
export function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(new PayloadTooLargeError(maxBytes));
      return;
    }

    const chunks = [];
    let received = 0;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      fn(value);
    };
    const onData = (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        settle(reject, new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    };

    req.on('data', onData);
    req.on('end', () => settle(resolve, Buffer.concat(chunks)));
    req.on('error', (err) => settle(reject, err));
    req.on('close', () => settle(reject, new Error('REQUEST_ABORTED')));
  });
}

export function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

/** Answers 413 without buffering the rest of the upload, then drops the connection. */
export function rejectOversizedBody(req, res) {
  res.on('finish', () => setTimeout(() => req.socket.destroy(), 250).unref());
  sendJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' }, { connection: 'close' });
  req.resume();
}

/** Starts listening, and rejects on EADDRINUSE & co instead of crashing on an uncaught event. */
export function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

export function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/** Runs a server from the command line: one JSON line once listening, clean stop on signals. */
export async function runCli(service, create) {
  try {
    const instance = create();
    const info = await instance.start();
    console.log(JSON.stringify({ service, status: 'listening', ...info }));
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => instance.stop().then(() => process.exit(0)));
    }
  } catch (err) {
    console.error(
      JSON.stringify({ service, status: 'failed', code: err.code, error: err.message }),
    );
    process.exit(1);
  }
}
