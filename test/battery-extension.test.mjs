// Full battery extended by diff: `baco run-tests --affected`, tests.affected and tests.full_paths,
// the extension chain read by merge-check, and the JUnit evidence kept for trace.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo as makeRepoRaw, commit } from './helpers/tmprepo.mjs';
import { makeTempDirSync } from './helpers/tmpdir.mjs';
import { loadConfig, testLayers, layerCommand, affectedCommand, DEFAULTS } from '../skills/baco-sdd/scripts/core/lib/config.mjs';
import { fullPathMatches, extensionChain } from '../skills/baco-sdd/scripts/core/lib/battery.mjs';
import { mergeReportCases, parseJUnit } from '../skills/baco-sdd/scripts/core/lib/junit.mjs';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';

const BACO = fileURLToPath(new URL('../skills/baco-sdd/scripts/baco.mjs', import.meta.url));
const temps = [];
const track = (dir) => { temps.push(dir); return dir; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const makeRepo = async (files) => track(await makeRepoRaw(files));
const gitOut = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const read = (dir, f) => readFileSync(join(dir, f), 'utf8');
const STAMP = '.baco/logs/bateria-completa.json';
const stampOf = (dir) => JSON.parse(read(dir, STAMP));

function cli(dir, args, { env = {} } = {}) {
  const tmp = track(mkdtempSync(join(tmpdir(), 'baco-q-')));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BACO, 'run-tests', '--cwd', dir, ...args], {
      env: { ...process.env, TMPDIR: tmp, BACO_QUEUE_DIR: tmp, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// One script for every layer. Full mode: two tests, `[CA-001] soma` failing when FAIL_FULL names the
// layer. Affected mode: one test per file given (the failing test's file runs `[CA-001] soma`), all
// failing when FAIL_AFFECTED names the layer; what it got is written to .baco/logs/affected-<layer>.txt.
// DIRECT=1 writes the report straight into .baco/junit/ instead of $BACO_JUNIT_DIR.
const SCRIPT = `layer=$1; mode=$2; shift 2
out="\${BACO_JUNIT_DIR:-.baco/junit}"
[ "\${DIRECT:-}" = 1 ] && out=.baco/junit
mkdir -p "$out" .baco/logs
if [ "$mode" = affected ]; then
  printf '%s\\n' "base=$BACO_AFFECTED_BASE" "head=$BACO_AFFECTED_HEAD" "args=$*" "files=$(printf '%s ' $BACO_AFFECTED_FILES)" "failed=$(printf '%s ' $BACO_AFFECTED_FAILED)" > ".baco/logs/affected-$layer.txt"
  cases=""
  for f in "$@"; do
    if [ "$f" = tests/soma.test.js ]; then n='[CA-001] soma'; else n="ran $f"; fi
    if [ "\${FAIL_AFFECTED:-}" = "$layer" ]; then cases="$cases<testcase name=\\"$n\\" file=\\"$f\\"><failure message=\\"x\\"/></testcase>"
    else cases="$cases<testcase name=\\"$n\\" file=\\"$f\\"/>"; fi
  done
  echo "<testsuite>$cases</testsuite>" > "$out/$layer-affected.xml"
  [ "\${FAIL_AFFECTED:-}" = "$layer" ] && exit 1
  exit 0
fi
if [ "\${FAIL_FULL:-}" = "$layer" ]; then
  echo '<testsuite><testcase name="[CA-001] soma" file="tests/soma.test.js"><failure message="x"/></testcase><testcase name="[CA-002] outro" file="tests/outro.test.js"/></testsuite>' > "$out/$layer.xml"
  exit 1
fi
echo '<testsuite><testcase name="[CA-001] soma" file="tests/soma.test.js"/><testcase name="[CA-002] outro" file="tests/outro.test.js"/></testsuite>' > "$out/$layer.xml"
`;
const CONFIG = (extra = '', affected = '  affected:\n    unit: "sh fx/t.sh unit affected"\n    api: "sh fx/t.sh api affected"\n') =>
  `tests:\n  unit: "sh fx/t.sh unit full"\n  api: "sh fx/t.sh api full"\n${affected}${extra}`;
const repo = (config = CONFIG(), files = {}) => makeRepo({
  '.baco/config.yaml': config, '.gitignore': '.baco/logs/\n.baco/junit/\n', 'fx/t.sh': SCRIPT,
  'src/app.js': 'a\n', 'tests/soma.test.js': 'x\n', 'tests/outro.test.js': 'y\n', ...files,
});
const affectedLog = (dir, layer) => read(dir, `.baco/logs/affected-${layer}.txt`);

// ---- config

function rootWith(yaml) {
  const root = track(makeTempDirSync('baco-cfg-'));
  mkdirSync(join(root, '.baco'));
  writeFileSync(join(root, '.baco', 'config.yaml'), yaml);
  return root;
}

test('config: tests.affected keeps one command per known layer; it and full_paths are settings, not layers', () => {
  const cfg = loadConfig(rootWith(CONFIG()));
  assert.deepEqual(cfg.warnings, []);
  assert.deepEqual(testLayers(cfg), ['unit', 'api']);
  assert.equal(affectedCommand(cfg, 'unit'), 'sh fx/t.sh unit affected');
  assert.equal(affectedCommand(cfg, 'nope'), null);
  assert.equal(layerCommand(cfg, 'affected'), undefined);
  assert.equal(layerCommand(cfg, 'full_paths'), undefined);
  assert.equal(affectedCommand(loadConfig(rootWith('tests:\n  unit: "u"\n')), 'unit'), null);
});

test('config: a bad tests.affected entry is dropped with a warning naming it; a non-map section too', () => {
  const cfg = loadConfig(rootWith('tests:\n  unit: "u"\n  affected:\n    unit: ""\n    ghost: "g"\n    api: [a]\n'));
  assert.deepEqual(cfg.tests.affected, {});
  assert.deepEqual(cfg.warnings.map((w) => w.params.section).sort(), ['tests.affected.api', 'tests.affected.ghost', 'tests.affected.unit']);
  const off = loadConfig(rootWith('tests:\n  unit: "u"\n  affected: off\n'));
  assert.equal(off.tests.affected, undefined);
  assert.deepEqual(off.warnings, [{ key: 'config.invalid_section', params: { section: 'tests.affected' } }]);
});

test('config: tests.full_paths always holds the defaults; the project adds to them and cannot remove one', () => {
  const defaults = DEFAULTS.tests.full_paths;
  for (const p of ['**/migrations/**', '**/package.json', '**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lockb', '**/vitest.config.*', '**/playwright.config.*', '**/jest.config.*', '.baco/config.yaml']) {
    assert.ok(defaults.includes(p), p);
  }
  assert.deepEqual(loadConfig(rootWith('tests:\n  unit: "u"\n')).tests.full_paths, defaults);
  const own = loadConfig(rootWith('tests:\n  unit: "u"\n  full_paths: [src/auth/**, ./src/permissoes.js, "**/package.json"]\n'));
  assert.deepEqual(own.tests.full_paths, [...defaults, 'src/auth/**', 'src/permissoes.js']);
  assert.deepEqual(own.warnings, []);
  assert.deepEqual(loadConfig(rootWith('tests:\n  unit: "u"\n  full_paths: src/auth\n')).tests.full_paths, [...defaults, 'src/auth']);
  const bad = loadConfig(rootWith('tests:\n  unit: "u"\n  full_paths: ["", /etc/x, ":(glob)x", ../fora, src/ok.js]\n'));
  assert.deepEqual(bad.tests.full_paths, [...defaults, 'src/ok.js']);
  assert.deepEqual(bad.warnings, [{ key: 'config.invalid_section', params: { section: 'tests.full_paths' } }]);
  const map = loadConfig(rootWith('tests:\n  unit: "u"\n  full_paths: {a: b}\n'));
  assert.deepEqual(map.tests.full_paths, defaults);
  assert.deepEqual(map.warnings, [{ key: 'config.invalid_section', params: { section: 'tests.full_paths' } }]);
});

test('fullPathMatches: globs match the whole path; an entry without wildcards also covers its folder', () => {
  const globs = [...DEFAULTS.tests.full_paths, 'src/auth'];
  for (const p of ['package.json', 'apps/web/package.json', 'db/migrations/001.sql', 'vitest.config.ts', 'e2e/playwright.config.mjs', '.baco/config.yaml', 'src/auth/login.js', 'src/auth']) {
    assert.ok(fullPathMatches(p, globs), p);
  }
  for (const p of ['src/app.js', 'tests/soma.test.js', 'src/authz.js', 'docs/package.json.md']) assert.ok(!fullPathMatches(p, globs), p);
});

// ---- run-tests --affected

test('usage: --affected takes no layer, --all, --quick, --smoke or extra args', async () => {
  const dir = await repo();
  for (const args of [['--affected', '--all'], ['--affected', '--layer', 'unit'], ['--affected', '--quick'], ['--affected', '--smoke'], ['--affected', '--', 'x'], ['--affected=sim']]) {
    assert.equal((await cli(dir, args)).code, 64, args.join(' '));
  }
});

test('a test-only change after the full battery extends the stamp; the files and the base reach the command', async () => {
  const dir = await repo();
  assert.equal((await cli(dir, ['--all'])).code, 0);
  const battery = stampOf(dir);
  const head = commit(dir, { 'tests/novo.test.js': 'n\n' }, 'test: novo');
  const r = await cli(dir, ['--affected', '--json']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /extens/i);
  assert.match(affectedLog(dir, 'unit'), new RegExp(`base=${battery.head}`));
  assert.match(affectedLog(dir, 'unit'), new RegExp(`head=${head}`));
  assert.match(affectedLog(dir, 'unit'), /args=tests\/novo\.test\.js/);
  const s = stampOf(dir);
  assert.equal(s.head, battery.head, 'the battery itself is kept');
  assert.deepEqual(s.layers, battery.layers);
  assert.equal(s.extensions.length, 1);
  const [ext] = s.extensions;
  assert.equal(ext.base, battery.head);
  assert.equal(ext.head, head);
  assert.deepEqual(ext.files, ['tests/novo.test.js']);
  assert.equal(ext.passed, true);
  assert.equal(typeof ext.seconds, 'number');
  assert.ok(!Number.isNaN(Date.parse(ext.at)));
  assert.deepEqual(ext.layers.map((l) => [l.layer, l.exit, l.passed]), [['unit', 0, ['ran tests/novo.test.js']], ['api', 0, ['ran tests/novo.test.js']]]);
  // The same HEAD again: nothing to extend, the stamp holds.
  const again = await cli(dir, ['--affected']);
  assert.equal(again.code, 0);
  assert.equal(stampOf(dir).extensions.length, 1);
});

test('a product change is proven by the affected commands; Markdown under docs_root is not code', async () => {
  const dir = await repo();
  await cli(dir, ['--all']);
  commit(dir, { 'src/app.js': 'b\n', 'docs/specs/a.md': '# A\n' }, 'fix: app');
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual(stampOf(dir).extensions[0].files, ['src/app.js']);
  assert.match(affectedLog(dir, 'api'), /files=src\/app\.js/);
});

test('refused, telling to run --all, when a changed file matches tests.full_paths (default or the project\'s)', async () => {
  const dir = await repo(CONFIG('  full_paths: [src/auth/**]\n'));
  await cli(dir, ['--all']);
  const before = read(dir, STAMP);
  commit(dir, { 'package.json': '{}\n', 'src/app.js': 'b\n' }, 'chore: deps');
  let r = await cli(dir, ['--affected', '--json']);
  assert.equal(r.code, 65);
  assert.match(r.stderr + r.stdout, /--all/);
  assert.match(r.stderr + r.stdout, /package\.json/);
  assert.equal(read(dir, STAMP), before);
  assert.ok(!existsSync(join(dir, '.baco/logs/affected-unit.txt')), 'nothing ran');
  const own = await repo(CONFIG('  full_paths: [src/auth/**]\n'));
  await cli(own, ['--all']);
  commit(own, { 'src/auth/login.js': 'x\n' }, 'fix: login');
  r = await cli(own, ['--affected']);
  assert.equal(r.code, 65);
  assert.match(r.stderr + r.stdout, /src\/auth\/login\.js/);
});

test('refused when a layer has no tests.affected command, or a code file was deleted', async () => {
  const dir = await repo(CONFIG('', '  affected:\n    unit: "sh fx/t.sh unit affected"\n'));
  await cli(dir, ['--all']);
  commit(dir, { 'src/app.js': 'b\n' }, 'fix');
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 65);
  assert.match(r.stderr + r.stdout, /api/);
  assert.match(r.stderr + r.stdout, /--all/);
  assert.equal(stampOf(dir).extensions, undefined);
  const gone = await repo();
  await cli(gone, ['--all']);
  commit(gone, { 'tests/outro.test.js': null }, 'test: remove');
  const g = await cli(gone, ['--affected']);
  assert.equal(g.code, 65);
  assert.match(g.stderr + g.stdout, /tests\/outro\.test\.js/);
});

test('refused when the stamp is missing or dirty, or the tree has uncommitted code', async () => {
  const dir = await repo();
  let r = await cli(dir, ['--affected']);
  assert.equal(r.code, 65);
  assert.match(r.stderr + r.stdout, /--all/);
  await cli(dir, ['--all']);
  commit(dir, { 'src/app.js': 'b\n' }, 'fix');
  writeFileSync(join(dir, 'src/app.js'), 'sujo\n');
  r = await cli(dir, ['--affected']);
  assert.equal(r.code, 65);
  assert.equal(stampOf(dir).extensions, undefined);
  gitOut(dir, 'checkout', '--', 'src/app.js');
  const s = stampOf(dir);
  writeFileSync(join(dir, STAMP), JSON.stringify({ ...s, dirty: true }));
  r = await cli(dir, ['--affected']);
  assert.equal(r.code, 65);
  assert.equal(stampOf(dir).extensions, undefined);
});

test('a failing affected run does not extend and keeps the stamp byte for byte', async () => {
  const dir = await repo();
  await cli(dir, ['--all']);
  const before = read(dir, STAMP);
  commit(dir, { 'src/app.js': 'b\n' }, 'fix');
  const r = await cli(dir, ['--affected'], { env: { FAIL_AFFECTED: 'api' } });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /não foi registrada|not recorded/);
  assert.equal(read(dir, STAMP), before);
  // Nothing of the failed attempt is offered to trace.
  assert.deepEqual(readdirSync(join(dir, '.baco/junit')).filter((f) => f.endsWith('.xml')).sort(), ['api.xml', 'unit.xml']);
});

test('battery failures re-run in the extension of their layer; passing there resolves them', async () => {
  const dir = await repo();
  assert.equal((await cli(dir, ['--all'], { env: { FAIL_FULL: 'api' } })).code, 1);
  commit(dir, { 'tests/soma.test.js': 'corrigido\n' }, 'test: fix selector');
  let r = await cli(dir, ['--affected']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(affectedLog(dir, 'api'), /failed=tests\/soma\.test\.js/);
  assert.match(affectedLog(dir, 'unit'), /failed= *$/m);
  assert.ok(stampOf(dir).extensions[0].layers.find((l) => l.layer === 'api').passed.includes('[CA-001] soma'));
  // A product-only change still re-runs the failing test file.
  const other = await repo();
  await cli(other, ['--all'], { env: { FAIL_FULL: 'api' } });
  commit(other, { 'src/app.js': 'b\n' }, 'fix');
  r = await cli(other, ['--affected']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(affectedLog(other, 'api'), /args=src\/app\.js tests\/soma\.test\.js/);
  // Once ext 1 resolved tests/soma.test.js, ext 2 does not re-run it for an unrelated change.
  commit(other, { 'tests/outro.test.js': 'y2\n' }, 'test: outro');
  r = await cli(other, ['--affected']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(affectedLog(other, 'api'), /failed= *$/m);
  assert.match(affectedLog(other, 'api'), /args=tests\/outro\.test\.js$/m);
});

test('affected requires the failing file, accepts classname and uses just the name for an unknown file', async () => {
  const script = SCRIPT.replace("then n='[CA-001] soma'", "then f=tests/other.test.js; n='[CA-001] soma'");
  const dir = await repo(CONFIG(), { 'fx/t.sh': script });
  await cli(dir, ['--all'], { env: { FAIL_FULL: 'api' } });
  const original = read(dir, STAMP);
  commit(dir, { 'src/app.js': 'changed' }, 'fix');
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(read(dir, STAMP), original);
  commit(dir, { 'fx/t.sh': SCRIPT.replaceAll('file=', 'classname=') }, 'report by class');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  const stamp = JSON.parse(original);
  stamp.layers[1].failures[0].file = null;
  writeFileSync(join(dir, STAMP), JSON.stringify(stamp));
  commit(dir, { 'tests/soma.test.js': 'changed' }, 'fix without a recorded path');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
});

test('affected recognizes a battery file reported only in classname', async () => {
  const dir = await repo(CONFIG(), { 'fx/t.sh': SCRIPT.replaceAll('file=', 'classname=') });
  await cli(dir, ['--all'], { env: { FAIL_FULL: 'api' } });
  commit(dir, { 'src/app.js': 'changed' }, 'fix');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  assert.match(affectedLog(dir, 'api'), /failed=tests\/soma\.test\.js/);
});

test('affected requires a name even when the battery gives no file', async () => {
  const dir = await repo();
  await cli(dir, ['--all'], { env: { FAIL_FULL: 'api' } });
  const stamp = stampOf(dir);
  stamp.layers[1].failures = [{ name: '', file: null }];
  writeFileSync(join(dir, STAMP), JSON.stringify(stamp));
  commit(dir, { 'src/app.js': 'changed' }, 'fix');
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 65);
  assert.match(r.stdout + r.stderr, /nome/);
  assert.doesNotMatch(r.stdout + r.stderr, /nome e o arquivo/);
});

test('affected serializes parallel layers that share direct XML and restores the battery', async () => {
  const script = SCRIPT.replace('  cases=""', '  if [ "$layer" = unit ]; then sleep 0.3; touch .baco/logs/unit-done; else test -f .baco/logs/unit-done || exit 7; fi\n  cases=""');
  const dir = await repo(CONFIG('  parallel: [[unit, api]]\n'), { 'fx/t.sh': script });
  assert.equal((await cli(dir, ['--all'])).code, 0);
  const original = read(dir, '.baco/junit/unit@unit.xml');
  commit(dir, { 'src/app.js': 'changed' }, 'fix');
  const r = await cli(dir, ['--affected'], { env: { DIRECT: '1' } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(read(dir, '.baco/junit/unit@unit.xml'), original);
  assert.deepEqual(stampOf(dir).extensions[0].layers.map(l => l.reports.length), [1, 1]);
});

test('a chain of two extensions; a broken chain is refused', async () => {
  const dir = await repo();
  await cli(dir, ['--all']);
  const h0 = stampOf(dir).head;
  const h1 = commit(dir, { 'src/app.js': 'b\n' }, 'fix 1');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  const h2 = commit(dir, { 'tests/soma.test.js': 'c\n' }, 'fix 2');
  const r = await cli(dir, ['--affected']);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const s = stampOf(dir);
  assert.deepEqual(s.extensions.map((e) => [e.base, e.head, e.files]), [[h0, h1, ['src/app.js']], [h1, h2, ['tests/soma.test.js']]]);
  assert.match(affectedLog(dir, 'unit'), new RegExp(`base=${h1}`));
  // A later run on the same code sees the extended head as the battery (a quick run keeps the reports).
  assert.equal(extensionChain(dir, s, loadConfig(dir)).head, h2);
  s.extensions[1].base = h0;
  writeFileSync(join(dir, STAMP), JSON.stringify(s));
  assert.equal(extensionChain(dir, s, loadConfig(dir)).ok, false);
  commit(dir, { 'src/app.js': 'd\n' }, 'fix 3');
  const broken = await cli(dir, ['--affected']);
  assert.equal(broken.code, 65);
  assert.match(broken.stderr + broken.stdout, /--all/);
});

test('extensionChain: a recorded file list that is not the real diff, or a full_paths file, breaks the chain', async () => {
  const dir = await repo();
  await cli(dir, ['--all']);
  commit(dir, { 'src/app.js': 'b\n' }, 'fix');
  await cli(dir, ['--affected']);
  const s = stampOf(dir);
  const cfg = loadConfig(dir);
  assert.equal(extensionChain(dir, s, cfg).ok, true);
  for (const bad of [{ failed: ['ran src/app.js'] }, { failed: ['other'] }, { reports: [] }, { reports: undefined }]) {
    const broken = structuredClone(s);
    Object.assign(broken.extensions[0].layers[0], bad);
    assert.equal(extensionChain(dir, broken, cfg).ok, false, JSON.stringify(bad));
  }
  assert.equal(extensionChain(dir, { ...s, extensions: [{ ...s.extensions[0], files: [] }] }, cfg).ok, false);
  assert.equal(extensionChain(dir, { ...s, extensions: [{ ...s.extensions[0], passed: false }] }, cfg).ok, false);
  assert.equal(extensionChain(dir, { ...s, extensions: [{ ...s.extensions[0], layers: s.extensions[0].layers.slice(1) }] }, cfg).ok, false);
  assert.equal(extensionChain(dir, s, { ...cfg, tests: { ...cfg.tests, full_paths: ['src/**'] } }).ok, false);
  assert.equal(extensionChain(dir, { ...s, extensions: 'x' }, cfg).ok, false);
  assert.deepEqual(extensionChain(dir, { ...s, extensions: [] }, cfg), { ok: true, head: s.head, extensions: [] });
});

// ---- JUnit evidence

test('the complete reports stay byte for byte; the extension reports are offered to trace and supersede by test name', async () => {
  const dir = await repo();
  await cli(dir, ['--all'], { env: { FAIL_FULL: 'api' } });
  const full = { api: read(dir, '.baco/junit/api.xml'), unit: read(dir, '.baco/junit/unit.xml') };
  commit(dir, { 'tests/soma.test.js': 'corrigido\n' }, 'test: fix');
  const r = await cli(dir, ['--affected', '--json'], { env: { DIRECT: '1' } });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(read(dir, '.baco/junit/api.xml'), full.api);
  assert.equal(read(dir, '.baco/junit/unit.xml'), full.unit);
  const top = readdirSync(join(dir, '.baco/junit')).filter((f) => f.endsWith('.xml')).sort();
  assert.deepEqual(top, ['.baco-extension-001@api@api-affected.xml', '.baco-extension-001@unit@unit-affected.xml', 'api.xml', 'unit.xml']);
  const runs = JSON.parse(r.stdout).runs;
  assert.deepEqual(runs.map((x) => x.junitReports), [['.baco/junit/.baco-extension-001@unit@unit-affected.xml'], ['.baco/junit/.baco-extension-001@api@api-affected.xml']]);
  // trace reads every top-level XML: the extension's pass replaces the battery's failure of that test.
  const reports = top.map((f) => ({ file: join(dir, '.baco/junit', f), cases: parseJUnit(read(dir, `.baco/junit/${f}`)) }));
  const soma = mergeReportCases(reports).filter((c) => c.name === '[CA-001] soma');
  assert.ok(soma.length > 0);
  assert.ok(soma.every((c) => c.status === 'passed'));
  // A new full battery clears the extension reports.
  await cli(dir, ['--all']);
  assert.deepEqual(readdirSync(join(dir, '.baco/junit')).filter((f) => f.endsWith('.xml')).sort(), ['api.xml', 'unit.xml']);
  assert.equal(stampOf(dir).extensions, undefined);
});

test('a quick run on the extended code keeps the complete and the extension reports', async () => {
  const dir = await repo();
  await cli(dir, ['--all'], { env: { FAIL_FULL: 'api' } });
  const full = read(dir, '.baco/junit/api.xml');
  commit(dir, { 'tests/soma.test.js': 'corrigido\n' }, 'test: fix');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  const ext = read(dir, '.baco/junit/.baco-extension-001@api@api-affected.xml');
  const r = await cli(dir, ['--layer', 'api', '--quick', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(read(dir, '.baco/junit/api.xml'), full);
  assert.equal(read(dir, '.baco/junit/.baco-extension-001@api@api-affected.xml'), ext);
  assert.notEqual(JSON.parse(r.stdout).runs[0].junitReports[0], '.baco/junit/api.xml', 'the quick report is kept apart');
});

test('mergeReportCases preserves same-named failures in other files and accepts a classname as the file', () => {
  const cases = parseJUnit('<testcase name="x" file="a.js"><failure/></testcase><testcase name="x" file="b.js"><failure/></testcase>');
  const pass = parseJUnit('<testcase name="x" classname="a.js"/>');
  const merged = mergeReportCases([{ file: 'all.xml', cases }, { file: '.baco-extension-001@unit@x.xml', cases: pass }]);
  assert.deepEqual(merged, [cases[1], ...pass]);
});

test('mergeReportCases uses the name alone when the original classname is not a file', () => {
  const cases = parseJUnit('<testcase name="x" classname="test"><failure/></testcase>');
  const pass = parseJUnit('<testcase name="x" file="a.js"/>');
  assert.deepEqual(mergeReportCases([{ file: 'all.xml', cases }, { file: '.baco-extension-001@unit@x.xml', cases: pass }]), pass);
});

test('mergeReportCases: a later extension wins; filtered files and tests the extension did not run stay', () => {
  const c = (name, status) => ({ name, classname: '', file: null, status, message: null });
  const merged = mergeReportCases([
    { file: '/j/api.xml', cases: [c('A', 'failed'), c('B', 'passed')] },
    { file: '/j/.baco-extension-001@api@x.xml', cases: [c('A', 'failed')] },
    { file: '/j/.baco-extension-002@api@x.xml', cases: [c('A', 'passed')] },
    { file: '/j/.baco-filtered-abc@api.xml', cases: [c('B', 'failed')] },
  ]);
  assert.deepEqual(merged.map((x) => `${x.name}:${x.status}`).sort(), ['A:passed', 'B:failed', 'B:passed']);
  const plain = [{ file: '/j/a.xml', cases: [c('A', 'failed')] }, { file: '/j/b.xml', cases: [c('A', 'passed')] }];
  assert.equal(mergeReportCases(plain).length, 2, 'without extensions nothing is dropped');
});

// ---- merge-check

const ENT = 'docs/entregas/ENT-001-a';
async function deliveryRepo(env = {}) {
  const dir = await repo(CONFIG(), { [`${ENT}/plano.md`]: '# Plano\n' });
  gitOut(dir, 'branch', 'develop');
  gitOut(dir, 'checkout', '-q', '-b', 'baco/ENT-001');
  commit(dir, { 'src/app.js': 'b\n' }, 'feat: code');
  await cli(dir, ['--all'], { env });
  return dir;
}
async function batteryCond(dir) {
  const out = { stdout: '' };
  const io = { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: () => {} } };
  await main(['merge-check', 'ENT-001', '--target', 'develop', '--cwd', dir, '--json'], io);
  const data = JSON.parse(out.stdout);
  return { ...data.conditions.find((x) => x.key === 'battery'), data };
}

test('merge-check: a stamp extended to the tip is ok and says what was reused; a broken chain is not', async () => {
  const dir = await deliveryRepo({ FAIL_FULL: 'api' });
  assert.equal((await batteryCond(dir)).ok, false, 'the battery failed');
  const fix = commit(dir, { 'tests/soma.test.js': 'corrigido\n' }, 'test: fix');
  assert.equal((await batteryCond(dir)).reason, 'code_changed');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  const b = await batteryCond(dir);
  assert.equal(b.ok, true, b.detail);
  assert.equal(b.reason, 'ok_extended');
  assert.match(b.detail, /completa \+ extensão por diferença/);
  assert.match(b.detail, /tests\/soma\.test\.js/);
  assert.match(b.detail, /unit, api/);
  assert.equal(b.data.batteryExtension.head, fix);
  assert.deepEqual(b.data.batteryExtension.files, ['tests/soma.test.js']);
  // Code after the extension: stale again.
  commit(dir, { 'src/app.js': 'c\n' }, 'fix: more');
  assert.equal((await batteryCond(dir)).reason, 'code_changed');
  // A broken chain.
  const s = stampOf(dir);
  s.extensions[0].base = 'a'.repeat(40);
  writeFileSync(join(dir, STAMP), JSON.stringify(s));
  const broken = await batteryCond(dir);
  assert.equal(broken.ok, false);
  assert.equal(broken.reason, 'extension_broken');
});

test('merge-check requires file evidence for a named battery failure with a file', async () => {
  const dir = await deliveryRepo({ FAIL_FULL: 'api' });
  commit(dir, { 'src/app.js': 'fixed' }, 'fix');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  const stamp = stampOf(dir);
  stamp.layers[1].failures[0].file = 'tests/other.test.js';
  writeFileSync(join(dir, STAMP), JSON.stringify(stamp));
  assert.equal((await batteryCond(dir)).reason, 'failed');
});

test('merge-check counts a repeat failure after an extension, including a quick filtered run', async () => {
  const dir = await deliveryRepo({ FAIL_FULL: 'api' });
  const fail = args => cli(dir, ['--layer', 'api', ...args, '--', 'tests/soma.test.js'], { env: { FAIL_FULL: 'api' } });
  assert.equal((await fail([])).code, 1);
  commit(dir, { 'src/app.js': 'fixed' }, 'fix');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  assert.equal((await batteryCond(dir)).reason, 'ok_extended');
  const resolved = read(dir, STAMP);
  for (const args of [[], ['--quick']]) {
    writeFileSync(join(dir, STAMP), resolved);
    assert.equal((await fail(args)).code, 1);
    assert.equal((await batteryCond(dir)).reason, 'failed_again');
  }
});

test('merge-check accepts the two re-runs of --affected with no code change, across a documents-only commit', async () => {
  const dir = await deliveryRepo({ FAIL_FULL: 'api' });
  commit(dir, { [`${ENT}/progresso.md`]: '# P\n' }, 'docs: progress');
  assert.equal((await cli(dir, ['--affected'])).code, 0);
  commit(dir, { [`${ENT}/progresso.md`]: '# P2\n' }, 'docs: progress again');
  const b = await batteryCond(dir);
  assert.equal(b.reason, 'ok_flaky', b.detail);
  assert.deepEqual(b.data.flaky, [{ layer: 'api', name: '[CA-001] soma', file: 'tests/soma.test.js' }]);
  commit(dir, { 'src/app.js': 'c\n' }, 'fix: more');
  assert.equal((await batteryCond(dir)).reason, 'code_changed');
});

test('merge-check: without extensions the battery reading is unchanged', async () => {
  const dir = await deliveryRepo();
  const b = await batteryCond(dir);
  assert.equal(b.ok, true, b.detail);
  assert.equal(b.reason, 'ok');
  assert.equal(b.data.batteryExtension, undefined);
});

test('trace preserves full battery coverage after --quick overwrite and --affected extension (and fails closed if stamp is broken)', async () => {
  const specMd = `# Spec Calc

| Campo | Valor |
|---|---|
| Código | CAL |
| Versão | 1.0 |

## Histórico

| Versão | Data | Alteração |
|---|---|---|
| 1.0 | 2026-01-01 | inicial |

## Critérios de aceite

- **CA-001 | Somar:** Dado dois números, quando somar, então retorna soma.
- **CA-002 | Outro:** Dado valor, quando outro, então funciona.
`;
  const qaMd = `# QA Calc

| Campo | Valor |
|---|---|
| Versão da spec | 1.0 |

## Cenários

### CT-001 | Somar
- **Contratos:** CA-001
- **Automação:** automatizado (\`tests/soma.test.js\`, regra)

### CT-002 | Outro
- **Contratos:** CA-002
- **Automação:** automatizado (\`tests/outro.test.js\`, regra)

## Evidências

| CT | Resultado | Data | Onde | Entrega |
|---|---|---|---|---|
`;
  const dir = await repo(CONFIG(), {
    'fx/t.sh': SCRIPT.replaceAll('[CA-001] soma', '[CT-001] [CA-001] soma').replaceAll('[CA-002] outro', '[CT-002] [CA-002] outro'),
    'docs/specs/spec-calc.md': specMd,
    'docs/qa/qa-calc.md': qaMd,
  });
  // 1. Run full battery -> writes unit.xml + api.xml (both CA-001 and CA-002) and archives them.
  assert.equal((await cli(dir, ['--all'])).code, 0);
  // 2. Make a test-only fix commit outside full_paths.
  commit(dir, { 'tests/soma.test.js': 'corrigido\n' }, 'test: stabilize soma');
  // 3. Simulate an intermediate partial run (e.g. task-close quick / manual partial run) overwriting api.xml and unit.xml with only CA-001!
  writeFileSync(join(dir, '.baco/junit/unit.xml'), '<testsuite><testcase name="[CT-001] [CA-001] soma" file="tests/soma.test.js"/></testsuite>\n');
  writeFileSync(join(dir, '.baco/junit/api.xml'), '<testsuite><testcase name="[CT-001] [CA-001] soma" file="tests/soma.test.js"/></testsuite>\n');
  // 4. Run --affected -> passes, records extension, and restores full battery base reports beside the extension!
  const aff = await cli(dir, ['--affected']);
  assert.equal(aff.code, 0, aff.stderr + aff.stdout);
  // 5. Run baco trace -> BOTH CA-001 (from extension) AND CA-002 (preserved from full battery) must be proven!
  const runTraceCli = async () => {
    const out = { stdout: '', stderr: '' };
    const code = await main(
      ['trace', '--spec', 'docs/specs/spec-calc.md', '--qa', 'docs/qa/qa-calc.md', '--json', '--cwd', dir],
      { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } },
    );
    return { code, data: JSON.parse(out.stdout) };
  };
  let tr = await runTraceCli();
  assert.equal(tr.code, 0, JSON.stringify(tr.data));
  assert.equal(tr.data.summary.proven, 2);
  assert.equal(tr.data.cas.find((c) => c.ca === 'CA-001').status, 'proven');
  assert.equal(tr.data.cas.find((c) => c.ca === 'CA-002').status, 'proven');

  // 6. Even if api.xml/unit.xml in .baco/junit are later overwritten again while the extended stamp is still valid, trace reads the verified archive!
  writeFileSync(join(dir, '.baco/junit/unit.xml'), '<testsuite><testcase name="[CT-001] [CA-001] soma" file="tests/soma.test.js"/></testsuite>\n');
  writeFileSync(join(dir, '.baco/junit/api.xml'), '<testsuite><testcase name="[CT-001] [CA-001] soma" file="tests/soma.test.js"/></testsuite>\n');
  tr = await runTraceCli();
  assert.equal(tr.code, 0);
  assert.equal(tr.data.summary.proven, 2);

  // 7. Fail-closed: if code changes AFTER the extension (invalidating matchesBattery), trace must NOT trust the archive!
  commit(dir, { 'src/app.js': 'changed after extension\n' }, 'feat: unverified change');
  tr = await runTraceCli();
  assert.equal(tr.data.cas.find((c) => c.ca === 'CA-002').status, 'pending');
});

test('e2e direct-track cycle: run-tests --all -> task-close (quick empty XML) -> run-tests --affected (0 affected) -> trace preserves all criteria', async () => {
  const specMd = `# Spec Flow

| Campo | Valor |
|---|---|
| Código | FLW |
| Versão | 1.0 |

## Histórico

| Versão | Data | Alteração |
|---|---|---|
| 1.0 | 2026-01-01 | inicial |

## Critérios de aceite

- **CA-001 | Unitario:** Dado entrada, quando soma, então retorna valor.
- **CA-002 | Integracao A:** Dado banco, quando salva, então persiste.
- **CA-003 | Integracao B:** Dado banco, quando consulta, então lista.
`;
  const qaMd = `# QA Flow

| Campo | Valor |
|---|---|
| Versão da spec | 1.0 |

## Cenários

### CT-001 | Unitario
- **Contratos:** CA-001
- **Automação:** automatizado (\`tests/soma.test.js\`, regra)

### CT-002 | Integracao A
- **Contratos:** CA-002
- **Automação:** automatizado (\`tests/integracao-a.test.js\`, regra)

### CT-003 | Integracao B
- **Contratos:** CA-003
- **Automação:** automatizado (\`tests/integracao-b.test.js\`, regra)

## Evidências

| CT | Resultado | Data | Onde | Entrega |
|---|---|---|---|---|
`;
  // Simulates Vitest/runner where:
  // - full unit proves CT-001; full integracao proves CT-002 and CT-003
  // - quick integracao writes a ~130-byte empty JUnit XML directly to .baco/junit/integracao.xml
  // - affected integracao has 0 affected tests for unit-only changes and writes a ~130-byte empty XML
  const runner = `layer=$1; mode=$2; shift 2
out="\${BACO_JUNIT_DIR:-.baco/junit}"
mkdir -p "$out" .baco/junit
if [ "$mode" = quick ]; then
  if [ "$layer" = integracao ]; then
    echo '<testsuites name="vitest tests" tests="0" failures="0" errors="0" time="0.001"></testsuites>' > .baco/junit/integracao.xml
  else
    echo '<testsuite><testcase name="[CT-001] [CA-001] soma" file="tests/soma.test.js"/></testsuite>' > .baco/junit/unit.xml
  fi
  exit 0
fi
if [ "$mode" = affected ]; then
  if [ "$layer" = integracao ]; then
    if [ "\${FAIL_AFFECTED:-}" = integracao ]; then
      echo '<testsuite><testcase name="[CT-002] [CA-002] int-a" file="tests/integracao-a.test.js"><failure message="boom"/></testcase></testsuite>' > "$out/integracao.xml"
      exit 1
    fi
    echo '<testsuites name="vitest tests" tests="0" failures="0" errors="0" time="0.001"></testsuites>' > "$out/integracao.xml"
  else
    echo '<testsuite><testcase name="[CT-001] [CA-001] soma" file="tests/soma.test.js"/></testsuite>' > "$out/unit.xml"
  fi
  exit 0
fi
if [ "$layer" = integracao ]; then
  if [ "\${FAIL_LAYER:-}" = integracao ]; then
    echo '<testsuite><testcase name="[CT-002] [CA-002] int-a" file="tests/integracao-a.test.js"><failure message="reg"/></testcase></testsuite>' > "$out/integracao.xml"
    exit 1
  fi
  echo '<testsuite><testcase name="[CT-002] [CA-002] int-a" file="tests/integracao-a.test.js"/><testcase name="[CT-003] [CA-003] int-b" file="tests/integracao-b.test.js"/></testsuite>' > "$out/integracao.xml"
else
  echo '<testsuite><testcase name="[CT-001] [CA-001] soma" file="tests/soma.test.js"/></testsuite>' > "$out/unit.xml"
fi
`;
  const cfg = [
    'tests:',
    '  unit: "sh fx/run.sh unit full"',
    '  integracao: "sh fx/run.sh integracao full"',
    '  affected:',
    '    unit: "sh fx/run.sh unit affected"',
    '    integracao: "sh fx/run.sh integracao affected"',
    'tests_quick:',
    '  unit: "sh fx/run.sh unit quick"',
    '  integracao: "sh fx/run.sh integracao quick"',
    '',
  ].join('\n');

  const runBaco = async (dir, ...bacoArgs) => {
    const out = { stdout: '', stderr: '' };
    const code = await main([...bacoArgs, '--cwd', dir, '--json'], {
      stdout: { write: (s) => { out.stdout += s; } },
      stderr: { write: (s) => { out.stderr += s; } },
    });
    return { code, data: out.stdout ? JSON.parse(out.stdout) : {}, stderr: out.stderr };
  };

  for (const legacyNoArchive of [true, false]) {
    const dir = await repo(cfg, {
      '.gitignore': '.baco/logs/\n.baco/junit/\n.worktrees/\n',
      'fx/run.sh': runner,
      'docs/specs/spec-flow.md': specMd,
      'docs/qa/qa-flow.md': qaMd,
    });
    gitOut(dir, 'switch', '-q', '-c', 'baco/ENT-002');
    const base = gitOut(dir, 'rev-parse', 'HEAD');
    commit(dir, {
      'docs/entregas/ENT-002-flow/plano.md': `# Plano ENT-002\n\n\`\`\`yaml baco-plan\nschema_version: 2\ndelivery: ENT-002\nslug: flow\ntrack: direta\nbase: ${base}\nspecs:\n  - path: docs/specs/spec-flow.md\n    version: "1.0"\nreview:\n  passes: 1\n  task_reviewer: off\ntasks:\n  - id: T-001\n    title: Ajuste unitario\n    risk: mecanica\n    files: [tests/soma.test.js]\n\`\`\`\n`,
    }, 'plan ENT-002');

    // 1. Full battery at base -> all 3 criteria proven.
    assert.equal((await cli(dir, ['--all'])).code, 0);
    const fullIntXml = read(dir, '.baco/junit/integracao.xml');
    let tr = await runBaco(dir, 'trace', '--spec', 'docs/specs/spec-flow.md', '--qa', 'docs/qa/qa-flow.md');
    assert.equal(tr.code, 0);
    assert.equal(tr.data.summary.proven, 3);

    // Simulate pre-v2.0.2 base stamp without .baco/logs/bateria-junit/ archive.
    if (legacyNoArchive) rmSync(join(dir, '.baco/logs/bateria-junit'), { recursive: true, force: true });

    // 2. Work on task T-001 in worktree and close via task-close (runs tests_quick writing 130-byte XML!).
    const wt = join(dir, '.worktrees', 'T-001');
    gitOut(dir, 'worktree', 'add', '-q', '-b', 'baco/ENT-002-T-001', wt);
    commit(wt, { 'tests/soma.test.js': 'updated unit test\n' }, 'test(T-001): adjust unit test');
    const closed = await runBaco(dir, 'task-close', 'T-001', '--ent', 'ENT-002');
    assert.equal(closed.code, 0, closed.stderr);

    // Base integracao.xml must NOT have been overwritten with the 130-byte quick XML!
    assert.equal(read(dir, '.baco/junit/integracao.xml'), fullIntXml, `legacyNoArchive=${legacyNoArchive}`);

    // 3. Even if a manual `--layer integracao --quick` runs on the new commit before `--affected`,
    //    ensureBatteryArchive protects the base report before quick overwrites .baco/junit/!
    assert.equal((await cli(dir, ['--layer', 'integracao', '--quick'])).code, 0);

    // 4. Run --affected (integracao has 0 affected tests -> produces 130-byte empty XML).
    const aff = await cli(dir, ['--affected']);
    assert.equal(aff.code, 0, aff.stderr + aff.stdout);

    // 5. baco trace must preserve ALL 3 criteria (CA-001 from unit + CA-002 & CA-003 from base integracao).
    tr = await runBaco(dir, 'trace', '--spec', 'docs/specs/spec-flow.md', '--qa', 'docs/qa/qa-flow.md');
    assert.equal(tr.code, 0, JSON.stringify(tr.data));
    assert.equal(tr.data.summary.proven, 3, `legacyNoArchive=${legacyNoArchive}`);

    // 6. Fail-closed: if a subsequent affected run fails, extension is not recorded and trace invalidates stale coverage.
    commit(dir, { 'tests/soma.test.js': 'second change\n' }, 'test: second change');
    const failedAff = await cli(dir, ['--affected'], { env: { FAIL_AFFECTED: 'integracao' } });
    assert.equal(failedAff.code, 1);

    // 7. Fail-closed: if a single-layer full run fails directly in .baco/junit, trace must report failure (never mask with archive).
    const failLayer = await cli(dir, ['--layer', 'integracao'], { env: { FAIL_LAYER: 'integracao' } });
    assert.equal(failLayer.code, 1);
    tr = await runBaco(dir, 'trace', '--spec', 'docs/specs/spec-flow.md', '--qa', 'docs/qa/qa-flow.md');
    assert.equal(tr.code, 1);
    assert.equal(tr.data.cas.find((c) => c.ca === 'CA-002').status, 'failed');
  }
});
