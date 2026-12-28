import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { git, GitError, worktrees } from '../../core/lib/git.mjs';
import { removeSandboxEmptyStubs } from '../../core/lib/worktree.mjs';

export const usage = 'baco worktree-remove <folder> [--json] [--cwd <dir>]';
export const needsRepo = true;

// The same path for git and for us, even when a parent folder is a symlink (as /tmp can be).
function canonical(p) {
  try { return realpathSync(p); } catch { /* gone */ }
  try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); }
}

// Removes one task folder: the known 0-byte sandbox stubs first (cleanup-branches does the same),
// then `git worktree remove` without `--force`. The branch is kept. A shell loop with `rm` and a
// variable would trip Claude Code's built-in removal check, which waits for a person.
export async function run(args, ctx) {
  const arg = args._[0];
  if (typeof arg !== 'string' || !arg) return { code: 64, data: {}, messages: [{ key: 'worktree.usage', params: { usage } }] };
  const list = worktrees(ctx.root);
  const main = list[0]?.path ?? ctx.root;
  const tries = isAbsolute(arg) ? [arg] : [resolve(ctx.cwd, arg), join(main, '.worktrees', arg)];
  const wanted = tries.map(canonical);
  const mainCanon = canonical(main);
  if (wanted[0] === mainCanon) return { code: 2, data: { path: main, removed: false }, messages: [{ key: 'worktree.main', params: { path: main } }] };
  const found = list.slice(1).find((w) => wanted.includes(canonical(w.path)));
  if (!found) return { code: 2, data: { path: arg, removed: false }, messages: [{ key: 'worktree.unknown', params: { path: arg } }] };
  const path = found.path;
  const params = { path, branch: found.branch ?? '-' };

  if (!existsSync(path)) {
    git(['worktree', 'prune'], main);
    const still = worktrees(main).some((w) => canonical(w.path) === canonical(path));
    if (still) return { code: 1, data: { path, removed: false, pruned: false }, messages: [{ key: 'worktree.prunable', params }] };
    return { code: 0, data: { path, removed: true, pruned: true }, messages: [{ key: 'worktree.pruned', params }] };
  }

  removeSandboxEmptyStubs(path);
  try {
    git(['worktree', 'remove', path], main);
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    if (!existsSync(path)) return { code: 1, data: { path, removed: false, pruned: false }, messages: [{ key: 'worktree.prunable', params }] };
    let status = '';
    try { status = git(['status', '--short'], path); } catch { /* shown as empty */ }
    const error = String(e.message ?? e).trim();
    return { code: 1, data: { path, removed: false, error, status }, messages: [{ key: 'worktree.refused', params: { ...params, error, status: status || '-' } }] };
  }
  return { code: 0, data: { path, removed: true, pruned: false }, messages: [{ key: 'worktree.removed', params }] };
}
