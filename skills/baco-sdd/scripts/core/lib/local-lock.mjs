import { unlinkSync, writeFileSync } from 'node:fs';

// Serialize the short read-modify-write sections across CLI processes. Refuse a persistent
// lock instead of assuming that its owner has stopped and overwriting an in-flight update.
export function withLock(lock, fn) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 2000;
  for (;;) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; } catch (e) {
      if (e.code !== 'EEXIST' || Date.now() >= deadline) throw e;
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try { return fn(); } finally { unlinkSync(lock); }
}
