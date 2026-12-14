import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// Include file identity for editors that atomically replace a file and preserve its mtime.
export function fileVersion(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat && `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino}`;
}

// A virus scanner may briefly hold either side of a Windows rename.
function retryBusy(operation) {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (attempt >= 3 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** attempt);
    }
  }
}

export function writeFileAtomic(path, text) {
  const dir = dirname(path);
  if (!statSync(dir, { throwIfNoEntry: false })) retryBusy(() => mkdirSync(dir, { recursive: true }));
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    retryBusy(() => writeFileSync(temporary, text, 'utf8'));
    retryBusy(() => renameSync(temporary, path));
  } catch (error) {
    try { retryBusy(() => unlinkSync(temporary)); } catch { /* Preserve the write error. */ }
    throw error;
  }
  return fileVersion(path);
}
