// Mode enxuto: an approved verdict stays current when only tests changed after it, the guard finds no
// weakening and the tests pass (the full battery, on the tip, is checked by merge-check's own condition).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { testOnlyChange } from '../skills/baco-sdd/scripts/core/commands/guard-tests.mjs';
import { loadConfig } from '../skills/baco-sdd/scripts/core/lib/config.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

const temps = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};

const ENT = 'docs/entregas/ENT-001-a';
const BASE_CONFIG = 'branches:\n  main: main\n  integration: develop\nmanual_pending:\n  main: block\n  integration: block\n';
const LEAN = `${BASE_CONFIG}review:\n  mode: enxuto\n`;
const PROGRESS = '# Progresso | ENT-001\n\n## Esperando a pessoa\n\n| Item | Tipo | O que a pessoa precisa decidir ou fazer | Desde | Situação |\n|---|---|---|---|---|\n\n## Decisões registradas\n\n';
const verdictMd = (verdict, reviewedHead) => `# Veredito\n\n<!-- baco:parsed ${JSON.stringify({ verdict, reviewedHead, findings: [] })} -->\n`;
const traceJson = (head) => JSON.stringify({
  delivery: 'ENT-001', head, spec: { path: 'docs/specs/a.md' },
  cas: [{ ca: 'CA-001', status: 'proven', scenarios: [{ id: 'CT-001', via: 'qa', automation: 'automatizado', result: 'passed' }] }], orphanTests: [], summary: {},
});
const TEST = "import test from 'node:test';\ntest('[CT-001] cria a coisa', () => {\n  check(1);\n});\n";
const GH = '#!/bin/sh\nd="$(dirname "$0")"\nif [ "$1" = pr ]; then cat "$d/pr.json"; exit 0; fi\necho \'{"total_count":0,"check_runs":[]}\'\n';

// A delivery branch with code and its test, an approved verdict on that code, then `change` committed
// after it; the trace, the battery stamp and the PR are refreshed on the tip, as the run does.
async function setup(config, change) {
  const dir = await makeRepo({ '.baco/config.yaml': config, '.gitignore': '.baco/logs/\n', 'src/app.js': 'a\n' });
  temps.push(dir);
  git(dir, 'branch', 'develop');
  git(dir, 'checkout', '-q', '-b', 'baco/ENT-001');
  const code = commit(dir, { 'src/app.js': 'b\n', 'src/app.test.js': TEST }, 'feat: code');
  commit(dir, {
    [`${ENT}/plano.md`]: '# Plano\n\n**Specs:** `docs/specs/a.md@1.0`\n', [`${ENT}/progresso.md`]: PROGRESS,
    [`${ENT}/revisao/veredito-01.md`]: verdictMd('aprovado', code),
  }, 'docs: verdict');
  const changed = commit(dir, change, 'after the verdict');
  const tip = commit(dir, { [`${ENT}/revisao/trace-spec-a.json`]: traceJson(changed) }, 'docs: trace');
  mkdirSync(join(dir, '.baco/logs'), { recursive: true });
  writeFileSync(join(dir, '.baco/logs/bateria-completa.json'), JSON.stringify({
    at: '2026-12-01T10:00:00.000Z', head: tip, branch: 'baco/ENT-001', dirty: false, seconds: 5, passed: true,
    layers: [{ layer: 'unit', exit: 0, seconds: 5, failures: [] }], reruns: [],
  }));
  const ghDir = mkdtempSync(join(tmpdir(), 'baco-gh-'));
  temps.push(ghDir);
  writeFileSync(join(ghDir, 'gh'), GH);
  chmodSync(join(ghDir, 'gh'), 0o755);
  writeFileSync(join(ghDir, 'pr.json'), JSON.stringify({ headRefOid: tip, statusCheckRollup: [{ __typename: 'CheckRun', name: 't', status: 'COMPLETED', conclusion: 'SUCCESS' }], baseRefName: 'develop', state: 'OPEN' }));
  return { dir, code, tip, gh: join(ghDir, 'gh') };
}

async function mergeCheck(env) {
  const saved = process.env.BACO_GH;
  process.env.BACO_GH = env.gh;
  try {
    const { io, out } = capture();
    await main(['merge-check', 'ENT-001', '--target', 'develop', '--pr', '7', '--cwd', env.dir, '--json'], io);
    const data = JSON.parse(out.stdout);
    return (key) => data.conditions.find((c) => c.key === key);
  } finally {
    if (saved === undefined) delete process.env.BACO_GH; else process.env.BACO_GH = saved;
  }
}

test('enxuto: uncommitted patterns cannot turn code into tests', async () => {
  const env = await setup(LEAN, { 'src/app.js': 'production\n' });
  writeFileSync(join(env.dir, '.baco/config.yaml'), LEAN + 'tests:\n  patterns: ["**/*"]\n');
  const r = testOnlyChange({ from: env.code, head: env.tip, root: env.dir, config: loadConfig(env.dir) });
  assert.equal(r.reason, 'not_tests');
  assert.equal((await mergeCheck(env))('verdict').reason, 'stale');
});

test('enxuto: a new test after the approved verdict keeps it current in merge-check and in the acceptance', async () => {
  const env = await setup(LEAN, { 'src/extra.test.js': "import test from 'node:test';\ntest('borda', () => {});\n" });
  const cond = await mergeCheck(env);
  assert.equal(cond('verdict').ok, true, cond('verdict').detail);
  assert.equal(cond('verdict').reason, 'approved_tests_only');
  assert.match(cond('verdict').detail, /só testes|only tests/);
  assert.equal(cond('acceptance').ok, true, cond('acceptance').detail);
  assert.equal(cond('battery').ok, true, cond('battery').detail);
  const r = testOnlyChange({ from: env.code, head: env.tip, root: env.dir, config: loadConfig(env.dir) });
  assert.deepEqual(r, { ok: true, files: ['src/extra.test.js'] });
});

test('enxuto: a code change, a weakened test or a changed tagged test after the verdict makes it stale', async () => {
  for (const change of [
    { 'src/app.js': 'c\n' },
    { 'src/app.test.js': TEST.replace("test('[CT-001]", "test.skip('[CT-001]") },
    { 'src/app.test.js': TEST.replace('check(1);', 'check(2);') },
    { 'src/extra.test.js': 'x\n', '.baco/config.yaml': `${LEAN}tests:\n  patterns: ['**/*.test.js']\n` },
  ]) {
    const env = await setup(LEAN, change);
    const cond = await mergeCheck(env);
    assert.equal(cond('verdict').ok, false, JSON.stringify(change));
    assert.equal(cond('verdict').reason, 'stale', JSON.stringify(change));
    assert.match(cond('acceptance').detail, /revisão externa avaliou outra versão/, JSON.stringify(change));
  }
});

test('completo: a test-only change after the verdict still makes it stale', async () => {
  const env = await setup(BASE_CONFIG, { 'src/extra.test.js': "import test from 'node:test';\ntest('borda', () => {});\n" });
  const cond = await mergeCheck(env);
  assert.equal(cond('verdict').reason, 'stale');
  assert.equal(cond('acceptance').ok, false);
});
