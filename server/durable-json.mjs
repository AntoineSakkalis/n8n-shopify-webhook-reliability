import fs from 'node:fs';
import path from 'node:path';

export class StateFileCorruptedError extends Error {
  constructor(file, cause) {
    super(
      `State file "${file}" exists but is unreadable or malformed. ` +
        'Refusing to start: resetting it would erase the idempotency ledger and the DLQ. ' +
        'Restore a backup, or move the file away explicitly.',
      { cause },
    );
    this.name = 'StateFileCorruptedError';
    this.code = 'STATE_FILE_CORRUPTED';
    this.file = file;
  }
}

/** Loads a JSON state file. A missing file yields a fresh state; a damaged one always throws. */
export function loadJsonState(file, { createDefault, isValid }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return createDefault();
    throw new StateFileCorruptedError(file, err);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new StateFileCorruptedError(file, err);
  }
  if (!isValid(parsed)) throw new StateFileCorruptedError(file);
  return parsed;
}

// Antivirus and indexers briefly lock files on Windows, which surfaces as EPERM/EBUSY on rename.
const RENAME_RETRIES = 10;
const RENAME_RETRY_MS = 15;

/** Atomic replace: write to a sibling file, fsync it, then rename over the target. */
export function saveJsonState(file, state) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(state, null, 2), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      const isLock = err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES';
      if (!isLock || attempt >= RENAME_RETRIES) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
    }
  }
}
