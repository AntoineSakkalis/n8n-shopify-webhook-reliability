import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * True when the calling module is the script Node was started with.
 *
 * The naive `file://${process.argv[1]}` comparison never matches on Windows
 * ("file:///F:/..." vs "file://F:/..."), so the servers silently exited with code 0.
 * The realpath fallback covers symlinks and drive-letter case ("f:" vs "F:").
 */
export function isMainModule(moduleUrl, entryPath = process.argv[1]) {
  if (!entryPath) return false;
  if (pathToFileURL(entryPath).href === moduleUrl) return true;
  try {
    const entry = fs.realpathSync.native(entryPath);
    const self = fs.realpathSync.native(fileURLToPath(moduleUrl));
    return entry === self;
  } catch {
    return false;
  }
}
