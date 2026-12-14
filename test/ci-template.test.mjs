import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, commit } from './helpers/tmprepo.mjs';
import { makeTempDirSync } from './helpers/tmpdir.mjs';
import { SKILL_ROOT } from './helpers/content.mjs';

// The CI template's "Precisa testar?" step decides, in bash, whether the tests run. In a pull request
// the GitHub path filter compares the whole PR with its base, so a text-only push in a PR that changes
// code ran the whole battery again (twice in one real delivery, about 55 minutes); and the merge into
// the integration branch ran the quick battery again on the code the PR had just passed. The step is
// run here as written in the template, in a real git repository, with a fake gh.

const TEMPLATE = join(SKILL_ROOT, 'templates', 'pt-BR', 'ci-github-actions.yml');
const yml = readFileSync(TEMPLATE, 'utf8');
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

// The `run: |` block of the step with `id: mudou`, dedented.
function stepScript(text) {
  const lines = text.split('\n');
  const id = lines.findIndex((l) => /^\s*id: mudou\s*$/.test(l));
  assert.ok(id > 0, 'step id mudou');
  const run = lines.findIndex((l, i) => i > id && /^\s*run: \|\s*$/.test(l));
  const indent = lines[run + 1].match(/^\s*/)[0].length;
  const body = [];
  for (let i = run + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.match(/^\s*/)[0].length < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}
const SCRIPT = stepScript(yml);
const SO_TEXTO = yml.match(/^\s*SO_TEXTO: '([^']+)'/m)[1];

// Fake gh: `gh api repos/R/actions/runs?head_sha=S&status=success&event=E...` prints how many green
// runs of the workflow file the test registered for that sha and event (one line "sha event" each).
const GH = `#!/bin/sh
d="$(dirname "$0")"
q="$2"
sha=$(printf '%s' "$q" | sed -n 's/.*head_sha=\\([0-9a-f]*\\).*/\\1/p')
ev=$(printf '%s' "$q" | sed -n 's/.*event=\\([a-z_]*\\).*/\\1/p')
[ -f "$d/fail" ] && exit 1
if [ -f "$d/green" ]; then grep -c "^$sha $ev$" "$d/green"; else echo 0; fi
`;

function decide(dir, env, { green = [], ghFails = false, bateria = 'merge' } = {}) {
  const bin = makeTempDirSync('baco-gh-');
  writeFileSync(join(bin, 'gh'), GH);
  chmodSync(join(bin, 'gh'), 0o755);
  if (green.length) writeFileSync(join(bin, 'green'), `${green.join('\n')}\n`);
  if (ghFails) writeFileSync(join(bin, 'fail'), '');
  const out = join(bin, 'output');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['-c', SCRIPT], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: out, SO_TEXTO, BATERIA_COMPLETA: bateria,
      ROTINA: 'dono/repo/.github/workflows/baco-testes.yml@refs/pull/7/merge', REPO: 'dono/repo',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  const m = readFileSync(out, 'utf8').match(/^testar=(true|false)$/m);
  assert.ok(m, `GITHUB_OUTPUT: ${readFileSync(out, 'utf8')}`);
  return { testar: m[1] === 'true', leve: /^leve=true$/m.test(readFileSync(out, 'utf8')), motivo: r.stdout.trim() };
}

test('CI limits generated-file checks to the whole PR and rejects mixed code changes', async () => {
  const dir = await makeRepo({ 'src/a': 'code' });
  const base = git(dir, 'rev-parse', 'HEAD');
  const files = commit(dir, { 'docs/a.md': 'text', 'design/manifest.json': '{}' }, 'files');
  const decidePR = (head) => decide(dir, { EVENTO: 'pull_request', ACAO: 'opened', BASE: base, PONTA: head, GERADOS: '^design/manifest[.]json$' });
  assert.equal(decidePR(files).leve, true);
  assert.equal(decidePR(files).testar, false);
  const code = commit(dir, { 'src/a': null, 'docs/a': 'code' }, 'move');
  assert.equal(decidePR(code).testar, true);
  assert.equal(decidePR(code).leve, false);
});

const pr = (antes, ponta, acao = 'synchronize') => ({ EVENTO: 'pull_request', ACAO: acao, ANTES: antes, PONTA: ponta });

test('ci template: a text-only push on a PR whose previous head passed skips the tests', async () => {
  const dir = await makeRepo({ 'src/a.js': '1\n' });
  const green = commit(dir, { 'src/a.js': '2\n' }, 'code');
  const docs = commit(dir, { 'docs/estado.md': 'x\n', 'docs/entregas/ENT-001/revisao/trace.json': '{}\n', '.baco/logs/x.json': '{}\n', 'README.md': 'r\n' }, 'records');
  const r = decide(dir, pr(green, docs), { green: [`${green} pull_request`] });
  assert.equal(r.testar, false, r.motivo);
  assert.match(r.motivo, /só texto/);
});

test('ci template: the tests run on code, without a green previous head, on other PR actions, an unknown commit or a gh failure', async () => {
  const dir = await makeRepo({ 'src/a.js': '1\n' });
  const green = commit(dir, { 'src/a.js': '2\n' }, 'code');
  const code = commit(dir, { 'src/a.js': '3\n', 'docs/estado.md': 'x\n' }, 'code and docs');
  assert.equal(decide(dir, pr(green, code), { green: [`${green} pull_request`] }).testar, true, 'code changed');
  const docs = commit(dir, { 'docs/estado.md': 'y\n' }, 'docs');
  assert.equal(decide(dir, pr(code, docs)).testar, true, 'previous head never passed');
  assert.equal(decide(dir, pr(code, docs), { green: [`${code} push`] }).testar, true, 'a green run of another event does not count');
  assert.equal(decide(dir, pr(code, docs, 'ready_for_review'), { green: [`${code} pull_request`] }).testar, true, 'leaving draft always tests');
  assert.equal(decide(dir, pr(code, docs, 'opened'), { green: [`${code} pull_request`] }).testar, true, 'opened');
  assert.equal(decide(dir, pr('0123456789abcdef0123456789abcdef01234567', docs), { green: ['0123456789abcdef0123456789abcdef01234567 pull_request'] }).testar, true, 'unknown commit');
  assert.equal(decide(dir, pr('', docs)).testar, true, 'no before');
  assert.equal(decide(dir, pr(code, docs), { green: [`${code} pull_request`], ghFails: true }).testar, true, 'gh failed');
  assert.equal(decide(dir, { EVENTO: 'workflow_dispatch', ACAO: '', ANTES: '', PONTA: docs }).testar, true, 'by hand');
});

// The merge into the integration branch: skipped only with BATERIA_COMPLETA manual (with merge, the
// push runs the full battery, which the PR never ran), only for a merge commit whose second parent
// already contained the integration tip (same tree) and passed as a PR.
test('ci template: the integration merge of the code the PR passed skips the tests only with BATERIA_COMPLETA manual', async () => {
  const dir = await makeRepo({ 'src/a.js': '1\n' });
  git(dir, 'checkout', '-q', '-b', 'develop');
  git(dir, 'checkout', '-q', '-b', 'baco/ENT-001');
  const head = commit(dir, { 'src/a.js': '2\n' }, 'code');
  git(dir, 'checkout', '-q', 'develop');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge', 'baco/ENT-001');
  const push = { EVENTO: 'push', ACAO: '', ANTES: '', PONTA: git(dir, 'rev-parse', 'HEAD') };
  const r = decide(dir, push, { green: [`${head} pull_request`], bateria: 'manual' });
  assert.equal(r.testar, false, r.motivo);
  assert.match(r.motivo, /junção/);
  assert.equal(decide(dir, push, { green: [`${head} pull_request`], bateria: 'merge' }).testar, true, 'merge runs the full battery');
  assert.equal(decide(dir, push, { bateria: 'manual' }).testar, true, 'the PR head never passed');
  // The integration branch moved before the merge: the merged code was never tested together.
  git(dir, 'checkout', '-q', '-b', 'baco/ENT-002', 'baco/ENT-001');
  const head2 = commit(dir, { 'src/b.js': '1\n' }, 'code 2');
  git(dir, 'checkout', '-q', 'develop');
  commit(dir, { 'src/c.js': '1\n' }, 'other delivery');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'merge 2', 'baco/ENT-002');
  assert.equal(decide(dir, { ...push, PONTA: git(dir, 'rev-parse', 'HEAD') }, { green: [`${head2} pull_request`], bateria: 'manual' }).testar, true, 'develop moved');
  // A plain commit pushed to the integration branch always tests.
  commit(dir, { 'src/d.js': '1\n' }, 'direct');
  assert.equal(decide(dir, { ...push, PONTA: git(dir, 'rev-parse', 'HEAD') }, { green: [`${head2} pull_request`], bateria: 'manual' }).testar, true, 'not a merge');
});

test('ci template: every heavy step depends on the decision, and paths-ignore matches SO_TEXTO', () => {
  const steps = yml.split(/\n\s{6}- name: /).slice(1);
  const heavy = steps.filter((s) => !/^(Baixar o código|Precisa testar\?|Conferir arquivos gerados)/.test(s));
  assert.match(steps.find(s => s.startsWith('Conferir arquivos gerados')), /outputs\.leve == 'true'/);
  assert.ok(heavy.length >= 5);
  for (const s of heavy) assert.match(s, /steps\.mudou\.outputs\.testar == 'true'/, s.split('\n')[0]);
  for (const m of yml.matchAll(/paths-ignore: \[([^\]]+)\]/g)) assert.equal(m[1], "'**.md', 'docs/**', '.baco/**'");
  assert.match(yml, /draft == false/);
  assert.match(yml, /actions: read/);
  assert.match(yml, /fetch-depth: 0/);
  // A plain YAML value cannot hold ": " (the old template had two such step names and was not valid YAML).
  for (const m of yml.matchAll(/^\s*- name: (.*)$/gm)) assert.ok(/^["']/.test(m[1]) || !m[1].includes(': '), m[1]);
});
