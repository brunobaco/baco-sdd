#!/usr/bin/env node
// Exercise a temporary zip of the working skill without preparing a release.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCodexPlugin } from './codex.mjs';
import { buildAntigravityPlugin } from './antigravity.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const skillPath = 'skills/baco-sdd';
const fixture = join(repo, 'evals/fixtures/spec-aprovada/docs/specs/spec-tarefas.md');
const profiles = [
  ['Claude Code', '.claude/skills'],
  ['Antigravity', '.agents/skills'],
  ['Codex', '.agents/skills'],
];

const run = (command, args, cwd, env = process.env) => execFileSync(command, args, { cwd, env, encoding: 'utf8' });
const scratch = mkdtempSync(join(tmpdir(), 'baco-portable-'));

try {
  const version = JSON.parse(readFileSync(join(repo, 'package.json'))).version;
  const codex = buildCodexPlugin({ dest: join(scratch, 'codex') });
  const agy = buildAntigravityPlugin({ dest: join(scratch, 'antigravity') });
  for (const [root, manifest, hookFile] of [
    [repo, '.claude-plugin/plugin.json', 'hooks/hooks.json'],
    [agy.dest, 'plugin.json', 'hooks.json'],
    [codex.plugin, '.codex-plugin/plugin.json', 'hooks/hooks.json'],
  ]) {
    assert.equal(JSON.parse(readFileSync(join(root, manifest))).version, version);
    const hooks = JSON.stringify(JSON.parse(readFileSync(join(root, hookFile))));
    for (const name of ['autonomy-guard', 'baco-context', 'board-sync', 'branch-guard', 'context-size', 'write-guard']) {
      assert.ok(hooks.includes(name + '.mjs') && existsSync(join(root, 'hooks', name + '.mjs')), name);
    }
    assert.ok(readFileSync(join(root, skillPath, 'SKILL.md')).length < 24_000);
  }
  assert.equal(readdirSync(join(codex.dest, 'agents')).length, agy.agents);
  assert.equal(readdirSync(join(codex.plugin, 'skills')).length, agy.commands + 1);
  const snapshot = join(scratch, 'snapshot');
  const zip = join(scratch, 'baco-sdd.zip');
  const localGitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  localGitEnv.GIT_CONFIG_GLOBAL = devNull;
  localGitEnv.GIT_CONFIG_NOSYSTEM = '1';
  mkdirSync(snapshot);

  const files = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `${skillPath}/`], repo)
    .split('\0').filter(Boolean);
  for (const file of files) {
    const from = join(repo, file);
    if (!existsSync(from)) continue; // Tracked, then removed from this working tree.
    const to = join(snapshot, file.slice('skills/'.length));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { verbatimSymlinks: true });
  }

  run('git', ['init', '--quiet', '--template='], snapshot, localGitEnv);
  run('git', ['add', '--force', '--', 'baco-sdd'], snapshot, localGitEnv);
  const tree = run('git', ['write-tree'], snapshot, localGitEnv).trim();
  run('git', ['archive', '--format=zip', '-o', zip, tree], snapshot, localGitEnv);

  for (const [name, location] of profiles) {
    const project = mkdtempSync(join(scratch, 'project-'));
    const skillsDir = join(project, location);
    mkdirSync(skillsDir, { recursive: true });
    run('unzip', ['-q', zip, '-d', skillsDir], project);
    assert.deepEqual(readdirSync(skillsDir), ['baco-sdd']);

    const skill = join(skillsDir, 'baco-sdd');
    assert.match(readFileSync(join(skill, 'SKILL.md'), 'utf8'), /^name: baco-sdd$/m);
    for (const entry of ['references/protocol.md', 'references/stages/01-spec.md', 'references/stages/03-plan.md', 'templates/pt-BR/ux.md', 'templates/pt-BR/spec.md', 'templates/pt-BR/plano.md']) {
      assert.ok(existsSync(join(skill, entry)), `${name}: missing ${entry}`);
    }
    for (const entry of ['.git', '.claude-plugin', 'agents', 'hooks', 'node_modules']) {
      assert.ok(!existsSync(join(skill, entry)), `${name}: unexpected ${entry}`);
    }

    copyFileSync(fixture, join(project, 'spec-tarefas.md'));
    const output = run(process.execPath, [join(skill, 'scripts/baco.mjs'), 'validate-spec', 'spec-tarefas.md', '--json'], project, localGitEnv);
    const result = JSON.parse(output);
    assert.equal(result.code, 'TAR', `${name}: spec code`);
    assert.equal(result.counts.CA, 3, `${name}: spec criteria`);
    console.log(`${name} (${location}): OK`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
