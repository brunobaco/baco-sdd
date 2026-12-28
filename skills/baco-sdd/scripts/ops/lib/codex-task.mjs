import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mainCheckout, worktrees } from '../../core/lib/git.mjs';
import { loadConfig, protectedBranches } from '../../core/lib/config.mjs';
import { safePath } from '../../core/lib/delivery-work.mjs';

const conductor = new URL('../../../templates/codex/conductor.rules', import.meta.url);
const strict = new URL('../../../templates/codex/baco.rules', import.meta.url);
const rules = folder => join(folder, '.codex', 'rules', 'baco.rules');

function taskBranch(root, folder) {
  if (realpathSync(folder) !== folder || mainCheckout(folder) !== root) return null;
  const branch = worktrees(root).slice(1).find(w => w.path === folder)?.branch;
  if (!/^baco\/ENT-\d{3}-[A-Za-z][A-Za-z0-9_-]*$/.test(branch) ||
      protectedBranches(loadConfig(root)).includes(branch)) return null;
  return branch;
}

function inspect(folder) {
  const dir = join(folder, '.codex');
  if (!safePath(folder, rules(folder))) return null;
  if (!lstatSync(dir, { throwIfNoEntry: false })) return 'absent';
  if (readdirSync(dir).join() !== 'rules' || readdirSync(join(dir, 'rules')).join() !== 'baco.rules') return null;
  const bytes = readFileSync(rules(folder));
  if (bytes.equals(readFileSync(strict))) return 'strict';
  return bytes.equals(readFileSync(conductor)) ? 'conductor' : null;
}

export function strictCodex({ root, folder, codexBefore }) {
  try {
    return Boolean(codexBefore?.branch) && taskBranch(root, folder) === codexBefore.branch && inspect(folder) === 'strict';
  } catch { return false; }
}

export function prepareCodex(root, folder) {
  try {
    const branch = taskBranch(root, folder);
    if (!branch) return null;
    const before = inspect(folder);
    if (!before) return null;
    const codexBefore = { branch, rules: before };
    if (before === 'strict') return codexBefore;
    if (before === 'absent') mkdirSync(join(folder, '.codex', 'rules'), { recursive: true });
    writeFileSync(rules(folder), readFileSync(strict), { flag: before === 'absent' ? 'wx' : 'w' });
    return strictCodex({ root, folder, codexBefore }) ? codexBefore : null;
  } catch { return null; }
}

// Run only on final settlement (never between retries). Leave unexpected edits intact.
export function restoreCodex({ root, folder, codexBefore }) {
  try {
    if (!strictCodex({ root, folder, codexBefore })) return false;
    if (codexBefore.rules === 'conductor') writeFileSync(rules(folder), readFileSync(conductor));
    if (codexBefore.rules === 'absent') {
      unlinkSync(rules(folder));
      rmdirSync(join(folder, '.codex', 'rules'));
      rmdirSync(join(folder, '.codex'));
    }
    return true;
  } catch { return false; }
}
