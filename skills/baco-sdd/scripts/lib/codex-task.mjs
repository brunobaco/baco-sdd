import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mainCheckout, worktrees } from './git.mjs';
import { safePath } from './delivery-work.mjs';

const conductor = new URL('../../templates/codex/conductor.rules', import.meta.url);
const strict = new URL('../../templates/codex/baco.rules', import.meta.url);
const rules = folder => join(folder, '.codex', 'rules', 'baco.rules');

function inspect(root, folder) {
  if (realpathSync(folder) !== folder || mainCheckout(folder) !== root ||
      !worktrees(root).slice(1).some(w => w.path === folder)) return null;
  const dir = join(folder, '.codex');
  if (!safePath(folder, rules(folder))) return null;
  if (!lstatSync(dir, { throwIfNoEntry: false })) return 'absent';
  if (readdirSync(dir).join() !== 'rules' || readdirSync(join(dir, 'rules')).join() !== 'baco.rules') return null;
  const bytes = readFileSync(rules(folder));
  if (bytes.equals(readFileSync(strict))) return 'strict';
  return bytes.equals(readFileSync(conductor)) ? 'conductor' : null;
}

export function strictCodex({ root, folder }) {
  try { return inspect(root, folder) === 'strict'; } catch { return false; }
}

export function prepareCodex(root, folder) {
  try {
    const before = inspect(root, folder);
    if (!before || before === 'strict') return before;
    if (before === 'absent') mkdirSync(join(folder, '.codex', 'rules'), { recursive: true });
    writeFileSync(rules(folder), readFileSync(strict), { flag: before === 'absent' ? 'wx' : 'w' });
    return strictCodex({ root, folder }) ? before : null;
  } catch { return null; }
}

// Run only on final settlement (never between retries). Leave unexpected edits intact.
export function restoreCodex({ root, folder, codexBefore }) {
  try {
    if (!strictCodex({ root, folder })) return false;
    if (codexBefore === 'conductor') writeFileSync(rules(folder), readFileSync(conductor));
    if (codexBefore === 'absent') {
      unlinkSync(rules(folder));
      rmdirSync(join(folder, '.codex', 'rules'));
      rmdirSync(join(folder, '.codex'));
    }
    return true;
  } catch { return false; }
}
