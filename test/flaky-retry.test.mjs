// A failure of the full battery that passes in two re-runs of only what failed: the re-runs made by
// `baco run-tests --affected` with no code change, the shared rule (classifyFailures) and what
// `baco trace` accepts from the battery's own reports.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo as makeRepoRaw, commit } from './helpers/tmprepo.mjs';
import { classifyFailures } from '../skills/baco-sdd/scripts/core/lib/battery.mjs';
import { mergeTraces, mergeDecision, renderAcceptance } from '../skills/baco-sdd/scripts/core/commands/acceptance-report.mjs';
import { loadTrace } from '../skills/baco-sdd/scripts/core/lib/tracefile.mjs';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';

const BACO = fileURLToPath(new URL('../skills/baco-sdd/scripts/baco.mjs', import.meta.url));
const temps = [];
const track = (dir) => { temps.push(dir); return dir; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const gitOut = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const read = (dir, f) => readFileSync(join(dir, f), 'utf8');
const STAMP = '.baco/logs/bateria-completa.json';
const stampOf = (dir) => JSON.parse(read(dir, STAMP));
const saveStamp = (dir, s) => writeFileSync(join(dir, STAMP), JSON.stringify(s));

function cli(dir, args, env = {}) {
  const tmp = track(mkdtempSync(join(tmpdir(), 'baco-q-')));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BACO, 'run-tests', '--cwd', dir, ...args], {
      env: { ...process.env, TMPDIR: tmp, BACO_QUEUE_DIR: tmp, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', stdout = '';
    child.stdout.on('data', (d) => { out += d; stdout += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out, stdout }));
  });
}

const SOMA = '[CA-APP-001][CA-APP-002] soma';
// Without files: the whole layer, `SOMA` failing when FAIL_FULL names the layer. With files: one passing
// case per file; FAIL_ON=<n> fails the n-th of these runs, OTHER_FAILS=1 fails a test that had passed,
// SILENT=1 writes no report, DIRTY=1 changes the code meanwhile, NOFILE=1 leaves the file out of the XML,
// SHORT=1 names it from the test folder.
const SCRIPT = `layer=$1; mode=$2; shift 2
out="\${BACO_JUNIT_DIR:-.baco/junit}"
mkdir -p "$out" .baco/logs
echo "$layer $mode $*" >> .baco/logs/calls.txt
where() { p=$1; [ "\${SHORT:-}" = 1 ] && p=\${1##*/}; [ "\${NOFILE:-}" = 1 ] || printf ' file="%s"' "$p"; }
bad='<failure message="x"/>'
if [ "$#" = 0 ]; then
  f=''; code=0
  case " \${FAIL_FULL:-} " in *" $layer "*) f=$bad; code=1;; esac
  echo "<testsuite><testcase name=\\"${SOMA}\\"$(where tests/soma.test.js)>$f</testcase><testcase name=\\"[CA-APP-003] outro $layer\\"$(where tests/outro.test.js)/></testsuite>" > "$out/$layer.xml"
  exit $code
fi
echo x >> ".baco/logs/n-$layer"
n=$(wc -l < ".baco/logs/n-$layer" | tr -d ' ')
[ "\${DIRTY:-}" = 1 ] && echo sujo > src/app.js
[ "\${SILENT:-}" = 1 ] && exit 0
f=''; code=0
[ "\${FAIL_ON:-}" = "$n" ] && { f=$bad; code=1; }
cases=''
for p in "$@"; do
  cases="$cases<testcase name=\\"${SOMA}\\"$(where "$p")>$f</testcase>"
done
[ "\${OTHER_FAILS:-}" = 1 ] && { cases="$cases<testcase name=\\"[CA-APP-003] outro $layer\\" file=\\"tests/outro.test.js\\">$bad</testcase>"; code=1; }
echo "<testsuite>$cases</testsuite>" > "$out/$layer.xml"
exit $code
`;
const AFFECTED = '  affected:\n    unit: "sh fx/t.sh unit affected"\n    api: "sh fx/t.sh api affected"\n';
const SPEC = '# Spec\n\n**Versão:** 1.0\n\n| ID | Dado | Quando | Então |\n|---|---|---|---|\n| **CA-APP-001** | a | b | c |\n| **CA-APP-002** | a | b | c |\n| **CA-APP-003** | a | b | c |\n';
const repo = async (affected = AFFECTED, files = {}) => track(await makeRepoRaw({
  '.baco/config.yaml': `tests:\n  unit: "sh fx/t.sh unit full"\n  api: "sh fx/t.sh api full"\n${affected}`,
  '.gitignore': '.baco/logs/\n.baco/junit/\n', 'fx/t.sh': SCRIPT, 'src/app.js': 'a\n',
  'tests/soma.test.js': 'x\n', 'tests/outro.test.js': 'y\n', 'docs/specs/a.md': SPEC, 'docs/qa/a.md': '# QA\n', ...files,
}));
const calls = (dir) => read(dir, '.baco/logs/calls.txt').trim().split('\n').slice(2);
async function failedBattery(layers = 'api', affected = AFFECTED, files = {}, env = {}) {
  const dir = await repo(affected, files);
  assert.equal((await cli(dir, ['--all'], { FAIL_FULL: layers, ...env })).code, 1);
  return dir;
}
async function trace(dir, ...args) {
  let stdout = '';
  const io = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: () => {} } };
  const base = ['trace', '--cwd', dir, '--spec', 'docs/specs/a.md', '--qa', 'docs/qa/a.md', ...args];
  const text = { code: await main(base, io), text: stdout };
  stdout = '';
  await main([...base, '--json'], io);
  const data = JSON.parse(stdout);
  return { ...text, data, status: Object.fromEntries(data.cas.map((c) => [c.ca, c.status])) };
}
const refusedTrace = async (dir, why, ...args) => {
  const r = await trace(dir, ...args);
  assert.equal(r.status['CA-APP-001'], 'failed', why);
  assert.equal(r.code, 1, why);
  assert.equal(r.data.flaky, undefined, why);
};

// ---- run-tests --affected with no code change

test('--affected with no code change re-runs only the failed files of the failed layer, twice, and the trace accepts it', async () => {
  const dir = await failedBattery();
  await refusedTrace(dir, 'no re-run yet');
  const full = read(dir, '.baco/junit/api.xml');
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(dir), ['api affected tests/soma.test.js', 'api affected tests/soma.test.js']);
  const s = stampOf(dir);
  assert.equal(s.extensions, undefined);
  assert.equal(s.passed, false, 'the battery is still recorded as failed');
  assert.deepEqual(s.reruns.map((x) => ({ ...x, at: 'x' })), Array(2).fill({
    at: 'x', layer: 'api', args: ['tests/soma.test.js'], exit: 0, passed: [SOMA], passedIn: [{ name: SOMA, file: 'tests/soma.test.js' }], failed: [],
  }));
  assert.match(r.out, /Falha instável/);
  assert.match(r.out, /Pendências/);
  assert.equal(read(dir, '.baco/junit/api.xml'), full, 'the battery report is untouched');

  const t = await trace(dir, '--out', 'docs/entregas/ENT-001-a/revisao/trace-a.json');
  assert.equal(t.code, 0, t.text);
  assert.deepEqual(t.status, { 'CA-APP-001': 'proven', 'CA-APP-002': 'proven', 'CA-APP-003': 'proven' });
  assert.deepEqual(t.data.flaky, [{ layer: 'api', name: SOMA, file: 'tests/soma.test.js' }]);
  assert.ok(t.data.cas.slice(0, 2).every((c) => c.scenarios[0].flaky === true), 'every criterion of the test carries the mark');
  assert.equal(t.data.cas[2].scenarios[0].flaky, undefined);
  assert.match(t.text, /CA-APP-001=passou \(instável\)/);
  assert.match(t.text, /Falha instável.*soma/);
  assert.deepEqual(loadTrace(join(dir, 'docs/entregas/ENT-001-a/revisao/trace-a.json')).trace.flaky, t.data.flaky);
  assert.equal((await trace(dir, '--ca', 'CA-APP-003')).data.flaky.length, 1, 'a filtered trace keeps the mark');

  // Nothing left to repeat: no third run.
  const again = await cli(dir, ['--affected']);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /instável/);
  assert.equal(stampOf(dir).reruns.length, 2);
});

test('without tests.affected the full command of the layer gets the files; recorded passes count', async () => {
  const dir = await failedBattery('unit api', '');
  assert.equal((await cli(dir, ['--layer', 'api', '--', 'tests/soma.test.js'])).code, 0);
  await refusedTrace(dir, 'one pass only');
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(dir), ['api full tests/soma.test.js', 'unit full tests/soma.test.js', 'unit full tests/soma.test.js', 'api full tests/soma.test.js']);
  const t = await trace(dir);
  assert.equal(t.code, 0, t.text);
  assert.deepEqual(t.data.flaky.map((f) => f.layer), ['unit', 'api']);
});

test('layers in parallel, and commands that write straight into tests.junit_dir, keep the battery reports and are accepted', async () => {
  const parallel = await failedBattery('api', '  parallel: [[unit, api]]\n');
  const direct = await failedBattery('api', '', {
    '.baco/config.yaml': 'tests:\n  unit: "env -u BACO_JUNIT_DIR sh fx/t.sh unit full"\n  api: "env -u BACO_JUNIT_DIR sh fx/t.sh api full"\n',
  });
  for (const [dir, file] of [[parallel, 'api@api.xml'], [direct, 'api.xml']]) {
    const full = read(dir, `.baco/junit/${file}`);
    const r = await cli(dir, ['--affected']);
    assert.equal(r.code, 0, r.out);
    assert.equal(read(dir, `.baco/junit/${file}`), full);
    const t = await trace(dir);
    assert.equal(t.status['CA-APP-001'], 'proven', t.text);
    assert.equal(t.data.flaky.length, 1);
  }
});

test('a file named from the test folder is re-run by its path in the repository', async () => {
  const dir = await failedBattery('api', AFFECTED, {}, { SHORT: '1' });
  assert.equal(stampOf(dir).layers[1].failures[0].file, 'soma.test.js');
  const r = await cli(dir, ['--affected'], { SHORT: '1' });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(dir), Array(2).fill('api affected tests/soma.test.js'));
  assert.deepEqual((await trace(dir)).data.flaky, [{ layer: 'api', name: SOMA, file: 'soma.test.js' }]);
});

test('--affected --json names the flaky failures, when it re-runs them and when nothing is left to repeat', async () => {
  const dir = await failedBattery();
  for (const runs of [2, 0]) {
    const r = await cli(dir, ['--affected', '--json']);
    assert.equal(r.code, 0, r.out);
    const data = JSON.parse(r.stdout);
    assert.equal(data.runs.length, runs);
    assert.deepEqual(data.flaky, [{ layer: 'api', name: SOMA, file: 'tests/soma.test.js' }]);
  }
});

test('a failure that failed again and was then fixed is proven by the extension, in merge-check and in trace', async () => {
  const again = {
    '--affected': (dir) => cli(dir, ['--affected'], { FAIL_ON: '1' }),
    'the person\'s filter': (dir) => cli(dir, ['--layer', 'api', '--', 'tests/soma.test.js'], { FAIL_ON: '1' }),
  };
  for (const [how, repeat] of Object.entries(again)) {
    const dir = await failedBattery();
    assert.equal((await repeat(dir)).code, 1, how);
    await refusedTrace(dir, how);
    commit(dir, { 'src/app.js': 'corrigido\n' }, 'fix');
    const r = await cli(dir, ['--affected']);
    assert.equal(r.code, 0, `${how}: ${r.out}`);
    const s = stampOf(dir);
    assert.deepEqual(classifyFailures(s, s.extensions).failures.map((f) => f.status), ['resolved'], how);
    const t = await trace(dir);
    assert.equal(t.status['CA-APP-001'], 'proven', `${how}: ${t.text}`);
    assert.equal(t.data.flaky, undefined, how);
    // Failing after that, on the fixed code, is seen again.
    await cli(dir, ['--layer', 'api', '--', 'tests/soma.test.js'], { FAIL_ON: '3' });
    await refusedTrace(dir, `${how}: failed after the fix`);
  }
});

test('a failing re-run stops there with exit 1, says it is a real failure, and is then refused', async () => {
  for (const failOn of ['1', '2']) {
    const dir = await failedBattery('unit api');
    const r = await cli(dir, ['--affected'], { FAIL_ON: failOn });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /falha real/);
    assert.equal(calls(dir).length, Number(failOn), 'no other run, no other layer');
    assert.deepEqual(stampOf(dir).reruns.at(-1).failed, [SOMA]);
    await refusedTrace(dir, 'failed again');
    const again = await cli(dir, ['--affected']);
    assert.equal(again.code, 65, again.out);
    assert.match(again.out, /falha real/);
    assert.equal(calls(dir).length, Number(failOn));
    // Passing afterwards never turns it into a flaky failure.
    for (const layer of ['unit', 'unit', 'api', 'api']) await cli(dir, ['--layer', layer, '--', 'tests/soma.test.js']);
    const t = await trace(dir);
    assert.equal(t.status['CA-APP-001'], 'failed', 'failed once in a re-run of unit');
    assert.deepEqual(t.data.flaky.map((f) => f.layer), ['api']);
    assert.equal(t.data.cas[0].scenarios[0].flaky, undefined, 'a failed scenario is not called flaky');
  }
});

test('a re-run that breaks another test invalidates the battery, and the trace sees that failure', async () => {
  const dir = await failedBattery();
  const r = await cli(dir, ['--affected'], { OTHER_FAILS: '1' });
  assert.equal(r.code, 1, r.out);
  assert.equal(stampOf(dir).reruns[0].invalidated, true);
  const t = await trace(dir);
  assert.equal(t.status['CA-APP-003'], 'failed');
  assert.equal((await cli(dir, ['--affected'])).code, 65);
});

test('a failing re-run is offered to the trace unless the reports beside it already show that failure', async () => {
  const again = ['--layer', 'api', '--quick', '--', 'tests/soma.test.js'];
  const offered = (dir) => readdirSync(join(dir, '.baco/junit')).filter((f) => f.startsWith('.baco-filtered-') && f.endsWith('.xml'));
  const shown = await failedBattery();
  assert.equal((await cli(shown, again, { FAIL_ON: '1' })).code, 1);
  assert.deepEqual(offered(shown), [], 'the battery report shows it, until an extension resolves it');
  await refusedTrace(shown, 'failed in the battery and in the re-run');
  // The whole layer ran again and passed, so its report no longer shows the failure of the battery.
  const replaced = await failedBattery();
  assert.equal((await cli(replaced, ['--layer', 'api'])).code, 0);
  assert.equal((await cli(replaced, again, { FAIL_ON: '1' })).code, 1);
  assert.equal(offered(replaced).length, 1);
  await refusedTrace(replaced, 'the last run of the test failed');
});

test('a re-run that shows nothing, or during which the code changed, proves nothing', async () => {
  const silent = await failedBattery();
  let r = await cli(silent, ['--affected'], { SILENT: '1' });
  assert.equal(r.code, 1, r.out);
  assert.equal(calls(silent).length, 1);
  assert.deepEqual(stampOf(silent).reruns, []);
  for (const args of [['--affected'], ['--layer', 'api', '--', 'tests/soma.test.js']]) {
    const dir = await failedBattery();
    r = await cli(dir, args, { DIRTY: '1' });
    assert.deepEqual(stampOf(dir).reruns, [], args.join(' '));
    assert.equal(calls(dir).length, 1);
    if (args[0] === '--affected') assert.equal(r.code, 1, r.out);
  }
});

test('a failure without a file cannot be re-run alone: refused with the possible command', async () => {
  const dir = await failedBattery('api', AFFECTED, {}, { NOFILE: '1' });
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 65, r.out);
  assert.match(r.out, /run-tests --layer api -- /);
  assert.match(r.out, /soma/);
  assert.deepEqual(calls(dir), []);
  // The person's own filter, twice, still proves it by name.
  for (let i = 0; i < 2; i++) await cli(dir, ['--layer', 'api', '--', 'filtro'], { NOFILE: '1' });
  assert.equal((await trace(dir)).status['CA-APP-001'], 'proven');
});

test('a commit that only changes documents keeps the re-runs valid; a code change does not', async () => {
  const dir = await failedBattery();
  assert.equal((await cli(dir, ['--layer', 'api', '--', 'tests/soma.test.js'])).code, 0);
  commit(dir, { 'docs/specs/b.md': '# B\n', 'docs/entregas/ENT-001-a/progresso.md': '# P\n' }, 'docs: records');
  assert.equal((await cli(dir, ['--layer', 'api', '--', 'tests/soma.test.js'])).code, 0);
  assert.equal(stampOf(dir).reruns.length, 2);
  commit(dir, { 'docs/specs/b.md': '# B2\n' }, 'docs: more');
  assert.equal((await trace(dir)).status['CA-APP-001'], 'proven');
  writeFileSync(join(dir, 'src/app.js'), 'sujo\n');
  await refusedTrace(dir, 'uncommitted code');
  gitOut(dir, 'checkout', '--', 'src/app.js');
  commit(dir, { 'src/app.js': 'b\n' }, 'fix');
  await refusedTrace(dir, 'code changed after the battery');
});

// ---- trace: what must stay a failure

test('trace refuses a broken, incomplete or altered stamp, and reports that are not the battery\'s own', async () => {
  const dir = await failedBattery();
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  const good = stampOf(dir);
  const xml = read(dir, '.baco/junit/api.xml');
  const cases = {
    'dirty stamp': (s) => { s.dirty = true; },
    'no dirty field': (s) => { delete s.dirty; },
    'unknown head': (s) => { s.head = 'a'.repeat(40); },
    'broken chain': (s) => { s.extensions = [{ base: 'a'.repeat(40), head: s.head }]; },
    'extensions not a list': (s) => { s.extensions = 'x'; },
    'no reruns': (s) => { delete s.reruns; },
    'one rerun': (s) => { s.reruns.pop(); },
    'rerun of another layer': (s) => { s.reruns[1].layer = 'unit'; },
    'rerun of another file': (s) => { s.reruns[1].passedIn[0].file = 'tests/outro.test.js'; },
    'rerun with another exit': (s) => { s.reruns[1].exit = 1; },
    'invalidated rerun': (s) => { s.reruns.push({ layer: 'unit', exit: 1, invalidated: true, passed: [], failed: [] }); },
    'failure without a name': (s) => { s.layers[1].failures = [{ file: 'tests/soma.test.js' }]; },
    'failure removed': (s) => { s.layers[1].failures = []; },
    'layer marked as passed': (s) => { s.layers[1].exit = 0; },
    'layers missing': (s) => { delete s.layers; },
    'no reports (older stamp)': (s) => { delete s.layers[1].reports; },
    'report hash changed': (s) => { s.layers[1].reports[0].sha256 = '0'.repeat(64); },
    'one more failure than the report': (s) => { s.layers[1].failures.push({ ...s.layers[1].failures[0] }); },
    'report claimed by two layers': (s) => { s.layers[0].reports.push(s.layers[1].reports[0]); },
  };
  for (const [why, change] of Object.entries(cases)) {
    const s = structuredClone(good);
    change(s);
    saveStamp(dir, s);
    await refusedTrace(dir, why);
  }
  writeFileSync(join(dir, STAMP), '{');
  await refusedTrace(dir, 'unreadable stamp');
  rmSync(join(dir, STAMP));
  await refusedTrace(dir, 'no stamp');
  saveStamp(dir, good);
  // The same report elsewhere, or another failing report beside the battery's.
  cpSync(join(dir, '.baco/junit/api.xml'), join(dir, '.baco/logs/api.xml'));
  await refusedTrace(dir, 'a report from another folder', '--junit', '.baco/logs/api.xml');
  writeFileSync(join(dir, '.baco/junit/extra.xml'), xml);
  const extra = await trace(dir);
  assert.equal(extra.status['CA-APP-001'], 'failed', 'a stray report in the folder');
  rmSync(join(dir, '.baco/junit/extra.xml'));
  writeFileSync(join(dir, '.baco/junit/api.xml'), xml + '\n');
  await refusedTrace(dir, 'the report changed after the battery');
  writeFileSync(join(dir, '.baco/junit/api.xml'), xml);
  assert.equal((await trace(dir)).status['CA-APP-001'], 'proven', 'the untouched stamp and report still hold');
});

test('the same test failing in two layers is proven only when both were re-run', async () => {
  const dir = await failedBattery('unit api');
  for (let i = 0; i < 2; i++) await cli(dir, ['--layer', 'api', '--', 'tests/soma.test.js']);
  const t = await trace(dir);
  assert.equal(t.status['CA-APP-001'], 'failed');
  assert.deepEqual(t.data.flaky.map((f) => f.layer), ['api']);
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  assert.equal((await trace(dir)).status['CA-APP-001'], 'proven');
});

test('a new full battery starts over: no mark and no leftover of the re-runs', async () => {
  const dir = await failedBattery();
  await cli(dir, ['--affected'], { FAIL_ON: '1' });
  assert.equal((await cli(dir, ['--all'])).code, 0);
  assert.deepEqual(readdirSync(join(dir, '.baco/junit')).filter((f) => f.endsWith('.xml')).sort(), ['api.xml', 'unit.xml']);
  const t = await trace(dir);
  assert.equal(t.code, 0);
  assert.equal(t.data.flaky, undefined);
  assert.doesNotMatch(t.text, /instável/);
});

// ---- the shared rule

const failure = (name, file) => ({ name, file });
const stampWith = (failures, reruns) => ({ layers: [{ layer: 'api', exit: 1, failures }], reruns });
const rerun = (over) => ({ at: '2026-01-01T00:00:00.000Z', layer: 'api', args: [], exit: 0, passed: [], failed: [], ...over });
const statuses = (stamp) => classifyFailures(stamp).failures.map((f) => f.status);

test('classifyFailures: the same name in two files needs each file shown passing', () => {
  const both = [failure('x', 'a.js'), failure('x', 'b.js')];
  const only = rerun({ passed: ['x'], passedIn: [{ name: 'x', file: 'a.js' }] });
  assert.deepEqual(statuses(stampWith(both, [only, only])), ['flaky', 'unproven']);
  // Older records name no file per test: the arguments must point to that file and to no other `x` that failed.
  const older = (args, passed = ['x']) => rerun({ passed, args });
  const twice = (failures, record) => statuses(stampWith(failures, [record, record]));
  assert.deepEqual(twice(both, older(['tests/a.js'])), ['flaky', 'unproven']);
  assert.deepEqual(twice(both, older(['a.js', 'b.js'])), ['unproven', 'unproven']);
  assert.deepEqual(twice([failure('x', 'a.js'), failure('y', 'b.js')], older(['a.js', 'b.js'], ['x', 'y'])), ['flaky', 'flaky']);
  assert.deepEqual(twice([failure('x', 'a.js'), failure('x', 'a.js')], older(['a.js'], ['x', 'x'])), ['unproven', 'unproven']);
});

test('classifyFailures: a test that failed twice in the layer (two browsers) must pass twice in each re-run', () => {
  const twice = [failure('x', 'a.js'), failure('x', 'a.js')];
  const once = rerun({ passed: ['x'], passedIn: [{ name: 'x', file: 'a.js' }] });
  const full = rerun({ passed: ['x', 'x'], passedIn: [{ name: 'x', file: 'a.js' }, { name: 'x', file: 'a.js' }] });
  assert.deepEqual(statuses(stampWith(twice, [once, once])), ['unproven', 'unproven']);
  assert.deepEqual(statuses(stampWith(twice, [full, full])), ['flaky', 'flaky']);
  assert.deepEqual(statuses(stampWith(twice, [full, full, rerun({ exit: 1, failed: ['x'] })])), ['failed_again', 'failed_again']);
  // The report does not name the browser: one browser run twice passes as many times as two.
  for (const option of ['--project=chromium', '-g']) {
    const chosen = { ...full, args: ['a.js', option] };
    assert.deepEqual(statuses(stampWith(twice, [chosen, chosen])), ['unproven', 'unproven'], option);
  }
  const single = { ...once, args: ['a.js', '--reporter=dot'] };
  assert.deepEqual(statuses(stampWith([failure('x', 'a.js')], [single, single])), ['flaky']);
});

test('a test that runs in two browsers and failed in one needs both in each re-run; the browser is not in the report', async () => {
  // The battery runs `x` twice (one fails); given a file, it runs twice, or once with a browser chosen.
  const script = `mkdir -p .baco/junit
ok='<testcase name="x" file="tests/soma.test.js"/>'
case "$*" in
  '') echo "<testsuite>$ok<testcase name=\\"x\\" file=\\"tests/soma.test.js\\"><failure/></testcase></testsuite>" > .baco/junit/e2e.xml; exit 1;;
  *project*) echo "<testsuite>$ok</testsuite>" > .baco/junit/e2e.xml;;
  *) echo "<testsuite>$ok$ok</testsuite>" > .baco/junit/e2e.xml;;
esac
`;
  const dir = await failedBattery('', '', { 'fx/b.sh': script, '.baco/config.yaml': 'tests:\n  e2e: "sh fx/b.sh"\n' });
  assert.deepEqual(stampOf(dir).layers[0].failures, [{ name: 'x', file: 'tests/soma.test.js', cases: 2 }]);
  for (let i = 0; i < 2; i++) await cli(dir, ['--layer', 'e2e', '--', 'tests/soma.test.js', '--project=chromium']);
  assert.deepEqual(classifyFailures(stampOf(dir)).failures.map((f) => f.status), ['unproven']);
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  assert.deepEqual(classifyFailures(stampOf(dir)).failures.map((f) => f.status), ['flaky']);
  assert.equal((await trace(dir)).data.flaky.length, 1);
});

// ---- acceptance report

test('acceptance report: a flaky failure is a risk and is marked beside the proof', () => {
  const flaky = [{ layer: 'api', name: SOMA, file: 'tests/soma.test.js' }];
  const one = { cas: [{ ca: 'CA-APP-001', status: 'proven', scenarios: [{ id: 'CA-APP-001', via: 'direct', automation: 'automatizado', result: 'passed', flaky: true }] }], flaky };
  const merged = mergeTraces([one, { ...one, cas: [] }]);
  assert.deepEqual(merged.flaky, flaky, 'once, though every trace of the delivery lists it');
  const verdict = { verdict: 'aprovado', findings: [] };
  const md = renderAcceptance({ entId: 'ENT-001', target: 'develop', trace: merged, verdict, decision: mergeDecision({ trace: merged, verdict, rule: 'block' }) });
  assert.match(md, /CA-APP-001: passou, instável \(teste automático\)/);
  const risks = md.split('## Riscos e pendências')[1].split('\n## ')[0];
  assert.match(risks, /soma/);
  assert.match(risks, /tests\/soma\.test\.js/);
  assert.doesNotMatch(risks, /Nenhum risco/);
});

test('loadTrace refuses a malformed flaky list instead of dropping the mark', async () => {
  const dir = await repo();
  const file = join(dir, 'trace.json');
  for (const flaky of ['x', [{}], [null]]) {
    writeFileSync(file, JSON.stringify({ cas: [], flaky }));
    assert.equal(loadTrace(file).error, 'shape', JSON.stringify(flaky));
  }
  assert.ok(existsSync(file));
});
