import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

// A task folder is removed by the engine, not by a shell loop: `rm "$W/$f"` with a variable trips
// Claude Code's built-in removal check, which waits for a person even in auto mode (in one real
// overnight run the card timed out and the removal was refused).

const g = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
const run = async (args) => {
  const out = { stdout: '', stderr: '' };
  const code = await main(args, { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } });
  return { code, out, data: args.includes('--json') ? JSON.parse(out.stdout) : null };
};

async function repoWithTask() {
  const dir = await makeRepo({ 'src/a.js': '1\n', '.gitignore': '.worktrees/\n' });
  g(dir, 'worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', '.worktrees/ENT-001-T-001');
  return { dir, wt: join(dir, '.worktrees', 'ENT-001-T-001') };
}

test('worktree-remove: deletes the empty sandbox stubs, removes the folder and keeps the branch', async () => {
  const { dir, wt } = await repoWithTask();
  mkdirSync(join(wt, '.claude'), { recursive: true });
  writeFileSync(join(wt, '.claude', 'settings.json'), '');
  writeFileSync(join(wt, '.bashrc'), '');
  const r = await run(['worktree-remove', '.worktrees/ENT-001-T-001', '--json', '--cwd', dir]);
  assert.equal(r.code, 0, r.out.stderr);
  assert.equal(r.data.removed, true);
  assert.equal(existsSync(wt), false);
  assert.ok(!g(dir, 'worktree', 'list').includes('ENT-001-T-001'));
  assert.equal(g(dir, 'branch', '--list', 'baco/ENT-001-T-001').replace(/^[*+ ]+/, ''), 'baco/ENT-001-T-001');
});

test('worktree-remove: accepts the folder name alone, from inside another task folder', async () => {
  const { dir, wt } = await repoWithTask();
  g(dir, 'worktree', 'add', '-q', '-b', 'baco/ENT-001-T-002', '.worktrees/ENT-001-T-002');
  const r = await run(['worktree-remove', 'ENT-001-T-001', '--cwd', join(dir, '.worktrees', 'ENT-001-T-002')]);
  assert.equal(r.code, 0, r.out.stderr);
  assert.equal(existsSync(wt), false);
});

test('worktree-remove: never forces; uncommitted work or a non-empty stub keeps the folder and shows git status', async () => {
  const { dir, wt } = await repoWithTask();
  writeFileSync(join(wt, 'src', 'a.js'), 'changed\n');
  writeFileSync(join(wt, '.bashrc'), 'not empty\n');
  const r = await run(['worktree-remove', '.worktrees/ENT-001-T-001', '--json', '--cwd', dir]);
  assert.equal(r.code, 1);
  assert.equal(r.data.removed, false);
  assert.match(r.data.status, /src\/a\.js/);
  assert.ok(existsSync(join(wt, '.bashrc')), 'a non-empty file is never deleted');
  assert.ok(existsSync(wt));
});

test('worktree-remove: refuses the main folder, an unknown folder and a missing argument', async () => {
  const { dir } = await repoWithTask();
  assert.equal((await run(['worktree-remove', dir, '--cwd', dir])).code, 2);
  assert.ok(existsSync(join(dir, 'src', 'a.js')));
  assert.equal((await run(['worktree-remove', '.worktrees/nada', '--cwd', dir])).code, 2);
  assert.equal((await run(['worktree-remove', '--cwd', dir])).code, 64);
});

test('worktree-remove: a folder already gone but still registered is pruned', async () => {
  const { dir, wt } = await repoWithTask();
  execFileSync('rm', ['-r', wt]);
  const r = await run(['worktree-remove', '.worktrees/ENT-001-T-001', '--json', '--cwd', dir]);
  assert.equal(r.code, 0, r.out.stderr);
  assert.equal(r.data.pruned, true);
  assert.ok(!g(dir, 'worktree', 'list').includes('ENT-001-T-001'));
});
