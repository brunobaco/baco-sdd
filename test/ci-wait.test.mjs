import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

// `baco ci-wait`: the conductor waits for a CI run or a pull request's checks in one blocking call,
// with one short line back, instead of a loop of separate check-and-sleep responses (each response
// re-reads the whole conversation) or a `gh ... --watch` that prints its whole table again on every
// refresh. The `gh` here is a fake named by BACO_GH; it answers from a scenario file, in order.

// The engine raises a --max below the floor to the default wait; these tests need the short waits.
process.env.BACO_MIN_WAIT_SECONDS = '0';

const temps = [];
const tmp = (p = 'baco-ciwait-') => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

const FAKE_DIR = tmp('baco-ciwait-bin-');
const FAKE = join(FAKE_DIR, 'gh');
writeFileSync(FAKE, `#!${process.execPath}
const fs = require('fs');
const sc = JSON.parse(fs.readFileSync(process.env.FAKE_GH_SCENARIO, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(sc.calls, JSON.stringify(args) + '\\n');
const key = args.includes('--log-failed') ? 'log ' + args[2] : args[0] + ' ' + args[1];
const list = sc.answers[key] || [];
const counter = sc.calls + '.' + key.replace(/\\W/g, '_');
const n = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
fs.writeFileSync(counter, String(n + 1));
const item = list[Math.min(n, list.length - 1)] || { code: 1, err: 'no scenario for ' + key };
if (item.out !== undefined) process.stdout.write(typeof item.out === 'string' ? item.out : JSON.stringify(item.out));
if (item.err) process.stderr.write(item.err);
process.exit(item.code ?? 0);
`);
chmodSync(FAKE, 0o755);

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};

async function ciWait(answers, argv, { gh = FAKE, changes } = {}) {
  const dir = await makeRepo({ 'a.txt': 'a\n', '.baco/config.yaml': 'ci:\n  paths_ignore: ["docs/**", ".baco/**"]\n' });
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  const head = changes ? commit(dir, changes, 'update') : base;
  const scDir = tmp();
  const calls = join(scDir, 'calls.jsonl');
  const resolved = typeof answers === 'function' ? answers(head, base) : answers;
  writeFileSync(join(scDir, 'sc.json'), JSON.stringify({ calls, answers: resolved }));
  const saved = { gh: process.env.BACO_GH, sc: process.env.FAKE_GH_SCENARIO };
  process.env.BACO_GH = gh;
  process.env.FAKE_GH_SCENARIO = join(scDir, 'sc.json');
  try {
    const human = capture();
    const code = await main(['ci-wait', ...argv, '--every', '0', '--cwd', dir], human.io);
    const list = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { code, out: human.out, dir, head, calls: list };
  } finally {
    if (saved.gh === undefined) delete process.env.BACO_GH; else process.env.BACO_GH = saved.gh;
    if (saved.sc === undefined) delete process.env.FAKE_GH_SCENARIO; else process.env.FAKE_GH_SCENARIO = saved.sc;
  }
}

const run = (status, conclusion = '') => ({ out: { status, conclusion, name: 'CI', url: 'https://github.com/o/r/actions/runs/42', databaseId: 42 } });

test('ci-wait only skips an empty rollup for a verified, wholly ignored PR', async () => {
  for (const [changes, expected, extra] of [
    [{ 'docs/readme.md': 'ok', '.baco/state': 'ok' }, 0],
    [{ 'docs/a.txt': 'a\n', 'a.txt': null }, 2],
    [{ 'docs/notes': 'ok' }, 2, { isDraft: true }],
    [{ 'docs/notes': 'ok' }, 2, { baseRefOid: '0'.repeat(40) }],
    [{ 'docs/notes': 'ok' }, 2, { statusCheckRollup: null }],
  ]) {
    const r = await ciWait((headRefOid, baseRefOid) => ({ 'pr view': [
      { out: { headRefOid, baseRefOid, isDraft: false, statusCheckRollup: [], ...extra } }
    ] }), ['--pr', '7', '--max', '0', '--json'], { changes });
    assert.equal(r.code, expected, r.out.stderr);
    if (!expected) assert.equal(JSON.parse(r.out.stdout).state, 'ignored');
  }
});

test('ci-wait: usage errors exit 64', async () => {
  for (const argv of [[], ['--run', '42', '--pr', '7'], ['--run', 'abc'], ['--pr', '7x'], ['--run', '42', '--max', '-1'], ['--run', '42', '--max', '99999'], ['--run', '42', '--extra-positional', 'x', 'y']]) {
    const r = await ciWait({}, argv);
    assert.equal(r.code, 64, JSON.stringify(argv));
    assert.equal(r.calls.length, 0, 'gh is never called on a usage error');
  }
});

test('ci-wait --run: blocks until the run completes and passes, in one call, with one short line', async () => {
  const r = await ciWait({ 'run view': [run('queued'), run('in_progress'), run('completed', 'success')] }, ['--run', '42']);
  assert.equal(r.code, 0, r.out.stderr);
  assert.equal(r.calls.length, 3);
  assert.deepEqual(r.calls[0].slice(0, 3), ['run', 'view', '42']);
  assert.match(r.out.stdout, /run 42: o CI terminou e passou/);
  assert.equal(r.out.stdout.trim().split('\n').length, 1, r.out.stdout);
});

test('ci-wait --run: a failed run exits 1 and saves the failed log for ci-triage', async () => {
  const r = await ciWait({ 'run view': [run('completed', 'failure')], 'log 42': [{ out: 'step x\nERRO: expected 1\n' }] }, ['--run', '42']);
  assert.equal(r.code, 1);
  const log = join(r.dir, '.baco', 'logs', 'ci-failed-42.log');
  assert.equal(readFileSync(log, 'utf8'), 'step x\nERRO: expected 1\n');
  assert.match(r.out.stdout, /terminou com falha/);
  assert.match(r.out.stdout, /\.baco\/logs\/ci-failed-42\.log/);
  assert.doesNotMatch(r.out.stdout, /ERRO: expected/, 'the log itself never goes into the conductor context');
});

test('ci-wait: still running at --max exits 2 with one line that says to call it again', async () => {
  const r = await ciWait({ 'run view': [run('in_progress')] }, ['--run', '42', '--max', '0']);
  assert.equal(r.code, 2);
  assert.match(r.out.stdout, /ainda não terminou/);
  assert.match(r.out.stdout, /baco ci-wait de novo/);
  assert.equal(r.out.stdout.trim().split('\n').length, 1);
});

test('ci-wait --pr: waits for the PR to show the local head, then for its checks; a failed check saves its run log', async () => {
  const check = (over) => ({ __typename: 'CheckRun', name: 'testes', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/77/job/1', ...over });
  const r = await ciWait((head) => ({
    'pr view': [
      { out: { headRefOid: 'f'.repeat(40), statusCheckRollup: [check({})] } },
      { out: { headRefOid: head, statusCheckRollup: [] } },
      { out: { headRefOid: head, statusCheckRollup: [check({ status: 'IN_PROGRESS', conclusion: '' }), { __typename: 'StatusContext', context: 'deploy', state: 'PENDING', targetUrl: 'https://x/1' }] } },
      { out: { headRefOid: head, statusCheckRollup: [check({ conclusion: 'FAILURE' }), check({ name: 'lint', detailsUrl: 'https://github.com/o/r/actions/runs/77/job/2' }), { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS', targetUrl: 'https://x/1' }] } },
    ],
    'log 77': [{ out: 'falhou o teste\n' }],
  }), ['--pr', '7']);
  assert.equal(r.code, 1, r.out.stdout + r.out.stderr);
  assert.equal(r.calls.filter((c) => c[0] === 'pr').length, 4, 'the old head and the empty rollup are not results');
  assert.deepEqual(r.calls[0].slice(0, 3), ['pr', 'view', '7']);
  assert.match(r.out.stdout, /PR #7: o CI terminou com falha em testes/);
  assert.doesNotMatch(r.out.stdout, /lint/);
  assert.equal(readFileSync(join(r.dir, '.baco', 'logs', 'ci-failed-77.log'), 'utf8'), 'falhou o teste\n');
});

test('ci-wait --pr: --head names the commit to wait for; a PR with no checks yet keeps waiting', async () => {
  const r = await ciWait({ 'pr view': [{ out: { headRefOid: 'a'.repeat(40), statusCheckRollup: [] } }] }, ['--pr', '7', '--head', 'A'.repeat(12), '--max', '0']);
  assert.equal(r.code, 2);
  assert.match(r.out.stdout, /nenhuma verificação apareceu/);
  const other = await ciWait({ 'pr view': [{ out: { headRefOid: 'b'.repeat(40), statusCheckRollup: [] } }] }, ['--pr', '7', '--max', '0']);
  assert.equal(other.code, 2);
  assert.match(other.out.stdout, /ainda mostra o commit bbbbbbbbbbbb/);
  const green = await ciWait({ 'pr view': [{ out: { headRefOid: 'c'.repeat(40), statusCheckRollup: [{ __typename: 'CheckRun', name: 'testes', status: 'COMPLETED', conclusion: 'SKIPPED', detailsUrl: 'u' }, { __typename: 'StatusContext', context: 'x', state: 'SUCCESS' }] } }] }, ['--pr', '7', '--head', 'c'.repeat(40)]);
  assert.equal(green.code, 0, green.out.stdout);
  assert.match(green.out.stdout, /PR #7: o CI terminou e passou \(2 verificação\(ões\)/);
});

test('ci-wait: a passing gh error is retried; three in a row, or no gh, is an environment error', async () => {
  const flaky = await ciWait({ 'run view': [{ code: 1, err: 'HTTP 502: Bad Gateway' }, run('completed', 'success')] }, ['--run', '42']);
  assert.equal(flaky.code, 0, flaky.out.stderr);
  const broken = await ciWait({ 'run view': [{ code: 1, err: 'gh auth login required' }] }, ['--run', '42']);
  assert.equal(broken.code, 65);
  assert.match(broken.out.stderr, /falhou 3 vezes seguidas: gh auth login required/);
  assert.equal(broken.calls.length, 3);
  const missing = await ciWait({}, ['--run', '42'], { gh: join(FAKE_DIR, 'nao-existe') });
  assert.equal(missing.code, 65);
  assert.match(missing.out.stderr, /GitHub CLI/);
});

test('ci-wait --json gives the state, the checks and the saved logs', async () => {
  const dir = await makeRepo({ 'a.txt': 'a\n' });
  const scDir = tmp();
  writeFileSync(join(scDir, 'sc.json'), JSON.stringify({ calls: join(scDir, 'c.jsonl'), answers: { 'run view': [run('completed', 'cancelled')], 'log 42': [{ out: 'x\n' }] } }));
  process.env.BACO_GH = FAKE;
  process.env.FAKE_GH_SCENARIO = join(scDir, 'sc.json');
  try {
    const { io, out } = capture();
    assert.equal(await main(['ci-wait', '--run', '42', '--json', '--every', '0', '--cwd', dir], io), 1);
    const data = JSON.parse(out.stdout);
    assert.equal(data.state, 'failed');
    assert.deepEqual(data.failed, ['CI']);
    assert.deepEqual(data.logs.map((l) => [l.run, l.path]), [['42', '.baco/logs/ci-failed-42.log']]);
  } finally {
    delete process.env.BACO_GH;
    delete process.env.FAKE_GH_SCENARIO;
  }
});

test('ci-wait: a --max below the floor becomes the default wait and says so; at the floor it stays', async () => {
  process.env.BACO_MIN_WAIT_SECONDS = '120';
  try {
    const raised = await ciWait({ 'run view': [run('completed', 'success')] }, ['--run', '42', '--max', '10', '--json']);
    assert.equal(raised.code, 0, raised.out.stderr);
    const data = JSON.parse(raised.out.stdout);
    assert.equal(data.maxRaisedFrom, 10);
    const human = await ciWait({ 'run view': [run('completed', 'success')] }, ['--run', '42', '--max', '119']);
    assert.match(human.out.stdout, /--max 119 está abaixo do mínimo de 120 s e virou 540 s/);
    assert.match(human.out.stdout, /o CI terminou e passou/);
    const atFloor = await ciWait({ 'run view': [run('completed', 'success')] }, ['--run', '42', '--max', '120', '--json']);
    assert.equal(JSON.parse(atFloor.out.stdout).maxRaisedFrom, undefined);
    const dflt = await ciWait({ 'run view': [run('completed', 'success')] }, ['--run', '42']);
    assert.doesNotMatch(dflt.out.stdout, /abaixo do mínimo/);
  } finally { process.env.BACO_MIN_WAIT_SECONDS = '0'; }
});
