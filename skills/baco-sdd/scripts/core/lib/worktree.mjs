// Pure git worktree removal and sandbox empty-stub cleanup helper for core commands.
import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { git, GitError, worktrees } from './git.mjs';

export const SANDBOX_EMPTY_STUBS = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/launch.json',
  '.claude/loop.md',
  '.claude/scheduled_tasks.json',
  '.mcp.json',
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.ripgreprc',
];

export function removeSandboxEmptyStubs(worktreePath) {
  if (!worktreePath || !existsSync(worktreePath)) return;
  let tracked = null;
  const isTracked = (rel) => {
    if (tracked === null) {
      try {
        tracked = new Set(git(['ls-files', '--', ...SANDBOX_EMPTY_STUBS], worktreePath).split('\n').filter(Boolean));
      } catch {
        tracked = new Set(SANDBOX_EMPTY_STUBS);
      }
    }
    return tracked.has(rel);
  };
  let touchedClaude = false;
  for (const rel of SANDBOX_EMPTY_STUBS) {
    const full = join(worktreePath, rel);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (!st.isFile() || st.size !== 0) continue;
    if (isTracked(rel)) continue;
    try {
      unlinkSync(full);
      if (rel.startsWith('.claude/')) touchedClaude = true;
    } catch { /* ignore */ }
  }
  if (touchedClaude) {
    const dir = join(worktreePath, '.claude');
    try { if (readdirSync(dir).length === 0) rmdirSync(dir); } catch { /* ignore */ }
  }
}

function canonical(p) {
  try { return realpathSync(p); } catch { /* gone */ }
  try { return join(realpathSync(dirname(p)), basename(p)); } catch { return resolve(p); }
}

export function removeTaskWorktree(arg, ctx) {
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
