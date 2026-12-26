import { taskIds } from './planagents.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A local end applies to this exact revision of progress, never a later run.
export function localFinish(root, id, file, save = false) {
  const dir = join(root, '.baco', 'logs', 'runtime');
  const marker = join(dir, id + '.end');
  try {
    const key = createHash('sha256').update(readFileSync(file)).update(String(statSync(file).mtimeMs)).digest('hex');
    if (save) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(marker, key);
    }
    return readFileSync(marker, 'utf8') === key;
  } catch (error) {
    if (save) throw error;
    return false;
  }
}

// Only ids and elapsed time, optionally task ids. Never include private prompts.
export function activeCalls(root, ent, now = Date.now(), includeTasks = false) {
  const dir = join(root, '.baco', 'logs', 'harness-run');
  let entries;
  try { entries = readdirSync(dir); } catch { return []; }
  const calls = [];
  for (const file of entries) {
    if (!/^[a-zA-Z0-9][\w.-]*\.json$/.test(file)) continue;
    try {
      const item = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (item.status !== 'running' || item.ent !== ent || item.id + '.json' !== file) continue;
      const age = Math.floor((now - Date.parse(item.startedAt)) / 1000);
      if (Number.isFinite(age)) calls.push({ id: item.id, elapsed: Math.max(0, age),
        ...(includeTasks ? {tasks:[...taskIds(item.note || item.answer)]} : {}) });
    } catch { /* being replaced */ }
  }
  return calls;
}
