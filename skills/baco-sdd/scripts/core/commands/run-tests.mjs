import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { constants } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { testLayers, layerCommand, queuedLayers, smokeCommand, affectedCommand } from '../lib/config.mjs';
import { readLocalEnv, LOCAL_ENV } from '../lib/localenv.mjs';
import { acquireQueue, QueueBlockedError, QueueTimeoutError, validDatabase, databaseLock } from '../lib/queue.mjs';
import { caseFile, caseKey, mergeReportCases, normFile, parseJUnit } from '../lib/junit.mjs';
import {
  archiveBatteryReports, BATTERY_JUNIT_DIR, classifyFailures, codePathspecs, codeChanges, currentCode, ensureBatteryArchive, extensionChain,
  FLAKY_PASSES, fullPathMatches, gitText, LOGS_DIR, matchesBattery, readStamp, resolvedByExtensions, restoreBatteryReports,
  SHA_RE, sha256, STAMP_FILE, treeDirty,
} from '../lib/battery.mjs';
import { t } from '../lib/messages.mjs';

export { codePathspecs, LOGS_DIR, STAMP_FILE };

export const usage = 'baco run-tests (--layer <name>... | --all) [--quick] [--verbose] [-- <extra args>] | baco run-tests --affected [--verbose] | baco run-tests --smoke [--json] [--cwd <dir>]';

const SAFE_WORD = /^[\w@%+=:,./-]+$/;
// POSIX shell quoting for the extra args appended to a configured command.
export const shellQuote = (s) => (s !== '' && SAFE_WORD.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

const OUTPUT_TAIL = 16000; // characters of captured output kept in --json data
const TAIL_LINES = 20; // lines shown when a failed layer has no failing test in its JUnit report
const MAX_FAILURES = 20; // failing tests listed in the summary
const MESSAGE_LINES = 20; // lines of each failing test's message shown in the summary
const round1 = (ms) => Math.round(ms / 100) / 10;
function envSeconds(name, fallback, { allowZero = false } = {}) {
  const raw = process.env[name];
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && (n > 0 || (allowZero && n === 0)) ? n : fallback;
}
const killGroup = (pid, signal) => { try { process.kill(-pid, signal); } catch { /* already gone */ } };
// Whether any process is left in the group (EPERM: one exists that is not ours to signal).
const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const LEFTOVER_GRACE_MS = 2000; // after the shell exits: SIGTERM to the leftovers, then SIGKILL

const liveChildren = new Set();

// Runs `command` with `sh -c` in its own process group: stdin closed (a prompt fails at once instead
// of hanging), stdout/stderr passed through or, with `capture`, collected (tail kept). When the shell
// exits, what it left running in its group gets SIGTERM, and SIGKILL if still there after
// LEFTOVER_GRACE_MS. With `timeoutMs`, the whole group is terminated (SIGTERM, then SIGKILL) when
// time runs out.
function runShell(command, { cwd, env, capture, timeoutMs, logFd = null }) {
  return new Promise((done) => {
    let settled = false;
    let output = '';
    let timedOut = false;
    let timer = null;
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); liveChildren.delete(child); done({ output: capture ? output : null, timedOut, ...r }); };
    const child = spawn('sh', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'] });
    liveChildren.add(child);
    if (capture) {
      const keep = (d) => {
        if (logFd !== null) { try { writeSync(logFd, d); } catch { /* the log is best effort */ } }
        output += d;
        if (output.length > OUTPUT_TAIL) output = output.slice(-OUTPUT_TAIL);
      };
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
    }
    child.on('error', (error) => finish({ error }));
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid, 'SIGTERM');
        setTimeout(() => killGroup(child.pid, 'SIGKILL'), 3000).unref();
      }, timeoutMs);
    }
    child.on('exit', (code, signal) => {
      killGroup(child.pid, 'SIGTERM');
      // Done when the pipes drained and the group is empty; at the end of the grace, what is left of
      // the group gets SIGKILL (a leftover that ignores SIGTERM) and the run ends anyway.
      const t0 = Date.now();
      let closed = false;
      let poll = null;
      const settle = () => {
        if (settled) return clearInterval(poll);
        if (closed && !groupAlive(child.pid)) { clearInterval(poll); return finish({ exit: code, signal }); }
        if (Date.now() - t0 < LEFTOVER_GRACE_MS) return;
        clearInterval(poll);
        killGroup(child.pid, 'SIGKILL');
        finish({ exit: code, signal });
      };
      poll = setInterval(settle, 50);
      child.on('close', () => { closed = true; settle(); });
    });
  });
}

// On SIGINT/SIGTERM/SIGHUP: stop the running command's group, release the queue, exit 128+n.
function trapSignals(state) {
  const onSignal = (sig) => {
    state.signalCode = 128 + (constants.signals[sig] ?? 1);
    if (!liveChildren.size) process.exit(state.signalCode);
    for (const child of liveChildren) killGroup(child.pid, 'SIGTERM');
    setTimeout(() => {
      for (const child of liveChildren) killGroup(child.pid, 'SIGKILL');
    }, LEFTOVER_GRACE_MS).unref();
  };
  const onExit = () => { state.layerLock?.release(); state.reportLock?.release(); };
  const sigs = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => { const f = () => onSignal(s); process.on(s, f); return [s, f]; });
  process.on('exit', onExit);
  return () => {
    for (const [s, f] of sigs) process.removeListener(s, f);
    process.removeListener('exit', onExit);
  };
}

function junitSnapshot(dir) {
  const m = new Map();
  if (!existsSync(dir)) return m;
  for (const f of readdirSync(dir)) {
    if (!f.toLowerCase().endsWith('.xml')) continue;
    try {
      const stat = statSync(join(dir, f));
      if (stat.isFile()) m.set(f, `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
    } catch { /* vanished */ }
  }
  return m;
}
const changedXml = (before, after) => [...after].filter(([file, mark]) => before.get(file) !== mark).map(([file]) => file);

// A scratch directory beside the reports lets parallel runners use the same output filename.
function junitStage(dir, prefix) {
  mkdirSync(dir, { recursive: true });
  return mkdtempSync(join(dir, prefix));
}

function saveReports(dir, files, destination, prefix = '') {
  return files.map((file) => {
    const target = join(destination, prefix + file);
    copyFileSync(join(dir, file), target);
    return target;
  });
}

const FILTERED_PREFIX = '.baco-filtered-';

// Older projects write directly to tests.junit_dir. Back it up before a filter touches it, then
// keep the filtered XML separately and restore the complete evidence byte for byte.
function protectReports(dir, before) {
  if (!before.size) return null;
  const backup = junitStage(dir, '.baco-before-filter-');
  saveReports(dir, [...before.keys()], backup);
  return backup;
}

function finishFilter({ dir, source, changed, backup, before, preserve, adverse, prefix }) {
  const saved = junitStage(dir, FILTERED_PREFIX);
  const files = saveReports(source, changed, saved);
  if (backup && !preserve) {
    for (const file of before.keys()) rmSync(join(dir, file), { force: true });
    saveReports(saved, changed, dir, prefix);
  } else if (preserve) {
    // Expose filtered failures and skips to trace, whose worst-case aggregation will read both.
    if (adverse) saveReports(saved, changed, dir, relative(dir, saved) + '@');
    if (backup) {
      for (const file of changed) rmSync(join(dir, file), { force: true });
      for (const file of before.keys()) renameSync(join(backup, file), join(dir, file));
      rmSync(backup, { recursive: true });
    }
  } else if (source !== dir) saveReports(source, changed, dir, prefix);
  return files;
}

// Every test case of the JUnit files a layer created or updated; an unreadable file is skipped.
function junitCases(dir, files) {
  const out = [];
  for (const f of files) {
    try { out.push(...parseJUnit(readFileSync(join(dir, f), 'utf8'))); } catch { /* unreadable: skipped */ }
  }
  return out;
}
const failuresOf = (cases) => cases.filter((c) => c.status === 'failed').map((c) => ({ name: c.name, classname: c.classname, file: c.file, message: c.message }));

// A new log file under <root>/.baco/logs/ for one layer; null when it cannot be created.
function openLog(root, layer) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rel = `${LOGS_DIR}/run-tests-${stamp}-${process.pid}-${encodeURIComponent(layer)}.log`;
  try {
    mkdirSync(join(root, LOGS_DIR), { recursive: true });
    return { rel, fd: openSync(join(root, rel), 'w') };
  } catch (error) {
    return { rel, fd: null, error };
  }
}

// `git check-ignore -q`: 0 = ignored, 1 = not ignored, anything else = cannot tell (no warning).
const logsIgnored = (root) => spawnSync('git', ['check-ignore', '-q', `${LOGS_DIR}/x.log`], { cwd: root, stdio: 'ignore' }).status !== 1;

// `--affected`: each layer writes into a scratch folder `.baco-affected-*` of tests.junit_dir (kept
// there when the extension fails); a recorded extension N offers its reports to trace at the top of
// the folder as `.baco-extension-NNN@<layer>@<file>`. A new full battery clears both.
const AFFECTED_STAGE = '.baco-affected-';
const EXTENSION_PREFIX = '.baco-extension-';

function clearExtensionReports(dir) {
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (name.startsWith(EXTENSION_PREFIX) || name.startsWith(AFFECTED_STAGE)) rmSync(join(dir, name), { recursive: true, force: true });
  }
}

// The entry of a filtered run in the stamp's `reruns`, or null when it says nothing about the battery.
// `passes`: whether it may show a battery failure passing (a re-run, without --quick, of the battery's
// code); a failure or a loss of evidence is recorded either way.
function rerunRecord({ battery, layer, args, exit, cases, skippedProof, passes }) {
  const failed = cases.filter((c) => c.status === 'failed').map((c) => c.name);
  const known = new Set(battery.layers.find((l) => l.layer === layer)?.failures?.map((f) => f.name) ?? []);
  const invalidated = skippedProof || failed.some((name) => !known.has(name)) || (exit !== 0 && !failed.length);
  if (!passes && !invalidated && !failed.length) return null;
  const passed = passes && exit === 0 ? cases.filter((c) => c.status === 'passed') : [];
  return {
    at: new Date().toISOString(), layer, args, exit, passed: passed.map((c) => c.name),
    passedIn: passed.map((c) => ({ name: c.name, file: c.file || caseFile(c) })), failed, ...(invalidated ? { invalidated } : {}),
  };
}

// The path to hand to a test command for a file named by JUnit: some runners name it from the test
// folder, so a path that is not in the repository becomes the one tracked file that ends with it.
function repoTestFile(root, file) {
  const path = normFile(file);
  if (existsSync(resolve(root, path))) return path;
  const hits = (gitText(['-c', 'core.quotepath=off', 'ls-files'], root) ?? '').split('\n').filter((f) => f.endsWith(`/${path}`));
  return hits.length === 1 ? hits[0] : path;
}

const failureLabels = (failures) => [...new Set(failures.map((f) => `${f.name} (${f.file || f.layer})`))].join(', ');
const flakyData = (failures) => (failures.length ? { flaky: failures.map(({ layer, name, file }) => ({ layer, name, file: file ?? null })) } : {});

// Whether a filtered run failed a test that the reports beside it (`files` of `dir`, read as trace reads
// them) do not show failing: one that passed in the battery, one an extension resolved, or one of a report
// written again since. Only such a failure is offered to trace, which would keep it for good; the others
// stay visible in the report that has them until an extension resolves them.
function newFailure(dir, files, cases) {
  if (!cases.some((c) => c.status === 'failed')) return false;
  const beside = mergeReportCases(files.map((file) => ({ file, cases: junitCases(dir, [file]) })));
  const shown = new Set(beside.filter((c) => c.status === 'failed').map(caseKey));
  return cases.some((c) => c.status === 'failed' && !shown.has(caseKey(c)));
}

function writeStamp(root, stamp) {
  const scratch = mkdtempSync(join(root, LOGS_DIR, '.battery-'));
  const file = join(scratch, 'stamp.json');
  try {
    writeFileSync(file, JSON.stringify(stamp, null, 2) + '\n');
    renameSync(file, join(root, STAMP_FILE));
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

// A failing test's whole message, blank edges trimmed, at most MESSAGE_LINES lines; the lines after
// the first are indented under the summary line.
function failureMessage(s, lang) {
  const lines = String(s ?? '').replace(/\r\n?/g, '\n').replace(/^\s*\n|\s+$/g, '').split('\n');
  if (!lines.join('').trim()) return '-';
  const shown = lines.slice(0, MESSAGE_LINES);
  if (lines.length > MESSAGE_LINES) shown.push(t(lang, 'runtests.failure_more_lines', { count: lines.length - MESSAGE_LINES }));
  return shown.map((l, i) => (i ? `      ${l}` : l.trim())).join('\n');
}
const lastLines = (s, n) => String(s ?? '').replace(/\s+$/, '').split('\n').slice(-n).join('\n');

function loadEnv(ctx, say) {
  const local = readLocalEnv(ctx.root);
  // The file of the main checkout (read from a task worktree) is named by its full path.
  const path = local.exists && local.file !== join(ctx.root, LOCAL_ENV) ? local.file : LOCAL_ENV;
  if (local.exists && local.ignored === false) say('runtests.local_env_not_ignored', { path });
  if (local.bad.length) say('runtests.local_env_bad_line', { path, lines: local.bad.join(', ') });
  return { ...process.env, ...local.vars };
}

async function runSmoke(ctx, { env, capture, say }) {
  const command = smokeCommand(ctx.config);
  if (!command) return { code: 64, data: {}, messages: [{ key: 'runtests.smoke_missing' }] };
  const limit = envSeconds('BACO_SMOKE_TIMEOUT', 300);
  say('runtests.smoke_start', { command });
  const t0 = Date.now();
  const r = await runShell(command, { cwd: ctx.root, env, capture, timeoutMs: limit * 1000 });
  const seconds = round1(Date.now() - t0);
  if (r.error) return { code: 65, data: {}, messages: [{ key: 'runtests.spawn_error', params: { layer: 'app.smoke', message: r.error.message } }] };
  const smoke = { command, exit: r.exit, timedOut: r.timedOut, seconds, output: r.output };
  if (r.timedOut) return { code: 1, data: { smoke }, messages: [{ key: 'runtests.smoke_timeout', params: { seconds: limit } }] };
  if (r.exit !== 0) return { code: 1, data: { smoke }, messages: [{ key: 'runtests.smoke_failed', params: { exit: r.exit ?? r.signal } }] };
  return { code: 0, data: { smoke }, messages: [{ key: 'runtests.smoke_ok', params: { seconds } }] };
}

// Resolves the layers to run, or returns a usage result.
function plan(args, ctx, quick) {
  const err = (key, params) => ({ error: { code: 64, data: {}, messages: [{ key, params }] } });
  const given = args.flags.layer === undefined ? [] : [].concat(args.flags.layer);
  if (given.some((v) => typeof v !== 'string')) return err('cli.usage', { usage });
  const names = given.flatMap((v) => v.split(',')).map((s) => s.trim());
  if (names.some((n) => !n) || (names.length > 0) === (args.flags.all === true)) return err('cli.usage', { usage });
  const layers = args.flags.all === true ? testLayers(ctx.config, { quick }) : [...new Set(names)];
  if (!layers.length) return err('runtests.no_layers');
  if ((args.passthrough ?? []).length && layers.length > 1) return err('runtests.extra_one_layer');
  const steps = [];
  for (const layer of layers) {
    const command = layerCommand(ctx.config, layer, quick);
    if (command === undefined) return err('runtests.unknown_layer', { layer, layers: testLayers(ctx.config, { quick: true }).join(', ') || '-' });
    if (command === null) return err('runtests.no_command', { layer, section: quick ? 'tests_quick / tests' : 'tests' });
    // `fast`: the command really is the quick one (not the fallback to `tests`).
    steps.push({ layer, command, fast: quick && command !== layerCommand(ctx.config, layer, false) });
  }
  return { steps };
}

// After `--affected` ran every layer: when all of them proved the change and HEAD and the tree are
// still the ones planned, appends the extension to the stamp, then offers each layer's reports to
// trace at the top of tests.junit_dir (`.baco-extension-NNN@<layer>@<file>`). Otherwise the stamp
// stays as it was and the reports stay in their scratch folders.
function recordExtension({ ctx, extension, runs, proofs, code, junitDir, started, messages, say }) {
  const short = (sha) => String(sha).slice(0, 12);
  const allRan = extension.steps.every(({ layer }) => proofs.has(layer) && runs.find((r) => r.layer === layer)?.exit === 0);
  const notRecorded = () => {
    messages.push({ key: 'runtests.affected.not_recorded', params: { head: short(extension.base) } });
    for (const r of runs) if (r.junitReports.length) messages.push({ key: 'runtests.affected.reports', params: { layer: r.layer, files: r.junitReports.join(', ') } });
  };
  if (code !== 0 || !allRan) return notRecorded();
  if (gitText(['rev-parse', 'HEAD'], ctx.root) !== extension.head || treeDirty(ctx.root, ctx.config)) {
    messages.push({ key: 'runtests.affected.moved' });
    return notRecorded();
  }
  const n = extension.count + 1;
  const tag = `${EXTENSION_PREFIX}${String(n).padStart(3, '0')}@`;
  const named = (layer, file) => `${tag}${encodeURIComponent(layer)}@${file}`;
  const layers = extension.steps.map(({ layer }) => {
    const r = runs.find((x) => x.layer === layer);
    const p = proofs.get(layer);
    return { layer, command: r.command, exit: 0, seconds: r.seconds, passed: p.passed, failed: [],
      resolved: p.resolved, reports: p.written.map((f) => named(layer, f)) };
  });
  const record = {
    at: new Date().toISOString(), base: extension.base, head: extension.head, files: extension.files,
    seconds: round1(Date.now() - started), passed: true, layers,
  };
  const stamp = { ...extension.stamp, extensions: [...(Array.isArray(extension.stamp.extensions) ? extension.stamp.extensions : []), record] };
  try {
    writeStamp(ctx.root, stamp);
  } catch (error) {
    say('runtests.stamp_failed', { path: STAMP_FILE, message: error.message });
    return notRecorded();
  }
  // Ensure full-battery base reports remain intact beside the extension reports even if an
  // intermediate `--quick` or filtered run overwrote `.baco/junit/` after the full battery.
  restoreBatteryReports(ctx.root, junitDir, stamp);
  for (const r of runs) {
    const p = proofs.get(r.layer);
    r.junitReports = saveReports(p.stage, p.written, junitDir, tag + `${encodeURIComponent(r.layer)}@`).map((file) => relative(ctx.root, file));
    rmSync(p.stage, { recursive: true, force: true });
  }
  messages.push({ key: 'runtests.affected.recorded', params: { path: STAMP_FILE, base: short(extension.base), head: short(extension.head), count: extension.files.length, files: extension.files.join(', ') } });
}

function parallelLayers(config, queued, databases) {
  const groups = config.tests?.parallel ?? [];
  if (!Array.isArray(groups)) return null;
  const known = testLayers(config, { quick: true });
  const members = new Map();
  for (const group of groups) {
    if (!Array.isArray(group) || group.length < 2) return null;
    for (const layer of group) {
      if (!known.includes(layer) || members.has(layer) || queued.includes(layer) || Object.hasOwn(databases, layer)) return null;
      members.set(layer, group);
    }
  }
  return members;
}

// Only adjacent layers from the same group may overlap. All other steps keep their place.
function batches(steps, groups) {
  const out = [];
  for (const step of steps) {
    const batch = out.at(-1);
    if (batch && groups.has(step.layer) && groups.get(batch[0].layer) === groups.get(step.layer)) batch.push(step);
    else out.push([step]);
  }
  return out;
}

function queueMessage(e, layer) {
  if (e instanceof QueueBlockedError) return { key: e.reason === 'stale' ? 'runtests.queue_stale_locked' : 'runtests.queue_base_blocked', params: { layer, path: e.path } };
  if (e instanceof QueueTimeoutError) return { key: 'runtests.queue_timeout', params: { layer, seconds: Math.round(e.waitedMs / 1000), root: e.holder?.root ?? '?', other: e.holder?.layer ?? '?', pid: e.holder?.pid ?? '?' } };
  throw e;
}

// `--affected`: the plan of the extension of the battery stamp to HEAD, or why it is refused (the
// battery then runs whole with --all). Preconditions: a valid stamp whose tree was clean and whose
// chain of extensions holds, a clean tree now, no adverse filtered run recorded, the same layers as
// the battery, every battery failure named. The code diff from the last proven head
// must have no deleted file and no tests.full_paths match, and every layer needs tests.affected.
// Each layer's command gets the changed files plus the files of its battery failures as arguments.
// With no code change, the plan is to repeat only the battery failures still open (planRetry).
function planAffected(ctx) {
  const refuse = (reason, params = {}) => ({
    refused: { code: 65, data: { runs: [], refused: { reason, ...params } }, messages: [{ key: `runtests.affected.${reason}`, params }] },
  });
  const stamp = readStamp(ctx.root);
  const short = (sha) => String(sha).slice(0, 12);
  if (!stamp || typeof stamp !== 'object' || !SHA_RE.test(String(stamp.head)) || !Array.isArray(stamp.layers) || !stamp.layers.length
    || !stamp.layers.every((l) => l && typeof l === 'object' && typeof l.layer === 'string')) return refuse('no_stamp', { path: STAMP_FILE });
  if (stamp.dirty !== false) return refuse('stamp_dirty', { head: short(stamp.head) });
  const head = gitText(['rev-parse', 'HEAD'], ctx.root);
  if (!head || !SHA_RE.test(head)) return refuse('git_unknown');
  if (treeDirty(ctx.root, ctx.config)) return refuse('tree_dirty');
  const chain = extensionChain(ctx.root, stamp, ctx.config);
  if (!chain.ok) return refuse('chain_broken', { index: chain.index + 1 });
  const reruns = Array.isArray(stamp.reruns) ? stamp.reruns : [];
  const adverse = [...new Set(reruns.filter((r) => r?.invalidated === true).map((r) => r.layer))];
  if (adverse.length) return refuse('adverse', { layers: adverse.join(', ') });
  const layers = testLayers(ctx.config);
  const battery = stamp.layers.map((l) => l.layer);
  if (layers.length !== battery.length || layers.some((l) => !battery.includes(l))) return refuse('layers_changed', { layers: layers.join(', ') || '-', battery: battery.join(', ') });
  const resolved = resolvedByExtensions(chain.extensions);
  const stillOpen = (layer, f) => !(f.file ? resolved.has(`${layer}\0${f.name}\0${f.file}`) : resolved.has(`${layer}\0${f.name}\0`));
  const failed = new Map();
  const unproven = [];
  for (const l of stamp.layers) {
    const list = l.exit === 0 ? [] : (Array.isArray(l.failures) ? l.failures : []);
    const named = list.every((f) => f && typeof f.name === 'string' && f.name && (f.file == null || typeof f.file === 'string'));
    if (l.exit !== 0 && (!list.length || !named)) unproven.push(l.layer);
    else failed.set(l.layer, list.filter((f) => stillOpen(l.layer, f)));
  }
  if (unproven.length) return refuse('unproven', { layers: unproven.join(', ') });
  const changes = codeChanges(ctx.root, chain.head, head, ctx.config);
  if (changes === null) return refuse('git_unknown');
  if (!changes.length) return planRetry({ stamp, chain, head, refuse });
  const deleted = changes.filter((c) => c.status === 'D').map((c) => c.path);
  if (deleted.length) return refuse('deleted', { files: deleted.join(', ') });
  const files = changes.map((c) => c.path);
  const full = files.filter((p) => fullPathMatches(p, ctx.config.tests?.full_paths));
  if (full.length) return refuse('full_paths', { files: full.join(', ') });
  const missing = layers.filter((l) => !affectedCommand(ctx.config, l));
  if (missing.length) return refuse('no_command', { layers: missing.join(', ') });
  const steps = layers.map((layer) => {
    const failures = failed.get(layer);
    const failedFiles = [...new Set(failures.map((f) => f.file).filter(Boolean))].sort();
    const args = [...new Set([...files, ...failedFiles])];
    return {
      layer, fast: false,
      command: `${affectedCommand(ctx.config, layer)} ${args.map(shellQuote).join(' ')}`,
      affected: { failedFiles, expected: failures },
    };
  });
  return { steps, stamp, base: chain.head, head, files, count: chain.extensions.length };
}

// `--affected` with no code change: what is left to repeat of the battery failures, on the same code.
// Nothing open: the battery holds. Refused when a failure already failed again in a re-run (a real
// failure), when an extension left one unresolved (it could not have been recorded) or when the
// report named no file for it (nothing to select it by).
function planRetry({ stamp, chain, head, refuse }) {
  const { failures } = classifyFailures(stamp, chain.extensions);
  const withStatus = (status) => failures.filter((f) => f.status === status);
  const again = withStatus('failed_again');
  if (again.length) return refuse('failed_again', { tests: failureLabels(again) });
  const open = withStatus('unproven');
  const flaky = withStatus('flaky');
  if (!open.length) {
    const message = flaky.length ? { key: 'runtests.affected.flaky', params: { tests: failureLabels(flaky), count: FLAKY_PASSES } }
      : { key: 'runtests.affected.nothing', params: { head: head.slice(0, 12) } };
    return { stamp, nothing: { code: 0, data: { runs: [], ...flakyData(flaky) }, messages: [message] } };
  }
  if (chain.extensions.length) return refuse('chain_broken', { index: chain.extensions.length });
  const noFile = open.filter((f) => !f.file);
  if (noFile.length) return refuse('no_file', { tests: failureLabels(noFile), layers: [...new Set(noFile.map((f) => f.layer))].map((l) => `--layer ${l}`).join(', '), count: FLAKY_PASSES });
  return { retry: open, steps: [], stamp, base: chain.head, head, files: [], count: 0 };
}

// Standalone layer execution for task-close (affected command on task diff) reusing queue locks,
// JUnit backup/protection, logging and failure parsing without touching the full battery stamp.
export async function runCustomLayer(ctx, { layer, command, envExtra = {} }) {
  const env = { ...loadEnv(ctx, () => {}), ...envExtra };
  const queued = queuedLayers(ctx.config);
  const databases = ctx.config.tests?.database ?? {};
  const junitDirRel = ctx.config.tests?.junit_dir ?? '.baco/junit';
  const junitDir = resolve(ctx.root, junitDirRel);
  const timeoutMs = envSeconds('BACO_QUEUE_TIMEOUT', 3600, { allowZero: true }) * 1000;
  const pollMs = envSeconds('BACO_QUEUE_POLL_MS', 2000);
  const lockOptions = { timeoutMs, pollMs, onWait: () => {} };
  const state = {};
  const untrap = trapSignals(state);
  try {
    const logDir = join(ctx.root, LOGS_DIR);
    mkdirSync(logDir, { recursive: true });
    state.reportLock = await acquireQueue({ ...lockOptions, lockDir: join(logDir, 'run-tests.lock'), owner: { root: ctx.root, layer } });
    const database = Object.hasOwn(databases, layer) ? databases[layer] : null;
    if (queued.includes(layer) || database) {
      const locks = [];
      state.layerLock = { release() { while (locks.length) locks.pop().release(); } };
      const targets = queued.includes(layer) ? [undefined] : [];
      if (database) targets.push(databaseLock(database));
      for (const lockDir of targets) locks.push(await acquireQueue({ ...lockOptions, lockDir, owner: { root: ctx.root, layer } }));
    }
    const stage = junitStage(junitDir, AFFECTED_STAGE);
    const before = junitSnapshot(junitDir);
    const backup = protectReports(junitDir, before);
    const log = openLog(ctx.root, layer);
    const logFd = log?.fd ?? null;
    const t0 = Date.now();
    let r;
    try {
      r = await runShell(command, { cwd: ctx.root, env: { ...env, BACO_JUNIT_DIR: stage }, capture: true, logFd });
    } finally {
      state.layerLock?.release(); state.layerLock = null;
      if (logFd !== null) { try { closeSync(logFd); } catch { /* already closed */ } }
      for (const file of changedXml(before, junitSnapshot(junitDir))) {
        copyFileSync(join(junitDir, file), join(stage, existsSync(join(stage, file)) ? `direct@${file}` : file));
        rmSync(join(junitDir, file), { force: true });
      }
      if (backup) {
        for (const file of before.keys()) renameSync(join(backup, file), join(junitDir, file));
        rmSync(backup, { recursive: true });
      }
    }
    const seconds = round1(Date.now() - t0);
    const written = [...junitSnapshot(stage).keys()].sort();
    const cases = junitCases(stage, written);
    const failures = failuresOf(cases);
    const exit = r.error ? 65 : (r.exit === 0 && failures.length ? 1 : r.exit);
    rmSync(stage, { recursive: true, force: true });
    return {
      code: exit === 0 ? 0 : (exit === 65 ? 65 : 1),
      data: { runs: [{ layer, quick: true, affected: true, command, exit, failures, seconds, log: logFd !== null ? log.rel : null }] },
      messages: [],
    };
  } finally {
    untrap();
    state.layerLock?.release();
    state.reportLock?.release();
  }
}

export async function run(args, ctx) {
  const out = ctx.io?.stderr ?? process.stderr;
  const say = (key, params) => out.write(t(ctx.lang, key, params) + '\n');
  const json = args.flags.json === true;
  const capture = json;
  const extra = args.passthrough ?? [];
  const smoke = args.flags.smoke === true;
  if (args.flags.smoke !== undefined && !smoke) return { code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] };
  if (args.flags.verbose !== undefined && args.flags.verbose !== true) return { code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] };
  const verbose = args.flags.verbose === true;
  if (smoke && (args.flags.layer !== undefined || args.flags.all !== undefined || args.flags.quick !== undefined || verbose || extra.length)) {
    return { code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] };
  }
  const affectedMode = args.flags.affected === true;
  if (args.flags.affected !== undefined && (!affectedMode || smoke || args.flags.layer !== undefined || args.flags.all !== undefined || args.flags.quick !== undefined || extra.length)) {
    return { code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] };
  }
  const quick = args.flags.quick === true;
  // With --affected, the layers are known only after reading the stamp, under the report lock.
  let planned = smoke ? null : affectedMode ? { steps: [{ layer: testLayers(ctx.config)[0] ?? 'affected' }] } : plan(args, ctx, quick);
  if (planned?.error) return planned.error;

  const env = loadEnv(ctx, say);
  const state = {};
  const untrap = trapSignals(state);
  try {
    if (smoke) {
      const result = await runSmoke(ctx, { env, capture, say });
      return state.signalCode ? { ...result, code: state.signalCode } : result;
    }
    const queued = queuedLayers(ctx.config);
    const databases = ctx.config.tests?.database ?? {};
    if (typeof databases !== 'object' || Array.isArray(databases) || !Object.values(databases).every(validDatabase)) {
      return { code: 65, data: {}, messages: [{ key: 'config.invalid_section', params: { section: 'tests.database' } }] };
    }
    const groups = parallelLayers(ctx.config, queued, databases);
    if (!groups) return { code: 65, data: {}, messages: [{ key: 'config.invalid_section', params: { section: 'tests.parallel' } }] };
    const junitDirRel = ctx.config.tests?.junit_dir ?? '.baco/junit';
    const junitDir = resolve(ctx.root, junitDirRel);
    const timeoutMs = envSeconds('BACO_QUEUE_TIMEOUT', 3600, { allowZero: true }) * 1000;
    const pollMs = envSeconds('BACO_QUEUE_POLL_MS', 2000);
    const batteryStart = Date.now();
    const wait = (h) => say('runtests.waiting', { root: h.root ?? '?', layer: h.layer ?? '?', pid: h.pid ?? '?', since: h.started ?? '?' });
    const lockOptions = { timeoutMs, pollMs, onWait: wait };
    // Separate CLI invocations in this checkout share reports and the battery stamp.
    const logDir = join(ctx.root, LOGS_DIR);
    mkdirSync(logDir, { recursive: true });
    try {
      state.reportLock = await acquireQueue({ ...lockOptions, lockDir: join(logDir, 'run-tests.lock'), owner: { root: ctx.root, layer: planned.steps[0].layer } });
    } catch (e) {
      return { code: 65, data: { runs: [] }, messages: [queueMessage(e, planned.steps[0].layer)] };
    }
    const extension = affectedMode ? planAffected(ctx) : null;
    if (extension?.refused) return extension.refused;
    if (extension?.stamp) ensureBatteryArchive(ctx.root, junitDir, extension.stamp);
    if (extension?.nothing) {
      if (extension.stamp) restoreBatteryReports(ctx.root, junitDir, extension.stamp);
      return extension.nothing;
    }
    if (extension) planned = { steps: extension.steps };
    // The code this run proves, for the event log (lib/events.mjs).
    const tested = { commit: gitText(['rev-parse', '--short', 'HEAD'], ctx.root), dirty: treeDirty(ctx.root, ctx.config) };
    const runs = [];
    const messages = [];
    let code = 0;
    // Without --verbose, the child output goes to a log file and only a summary is printed.
    const logging = !verbose;
    if (logging && !logsIgnored(ctx.root)) say('runtests.logs_not_ignored', { path: `${LOGS_DIR}/` });
    // A full battery (--all, no --quick, no extra args) writes the stamp; one layer with files after
    // `--`, without --quick, on the stamp's code and a clean tree, is a re-run of tests that failed.
    const isolate = ctx.preserveJunit === true;
    const fullBattery = !quick && args.flags.all === true && extra.length === 0;
    const rerun = !quick && args.flags.layer !== undefined && extra.length > 0;
    const savedBattery = quick || extra.length ? readStamp(ctx.root) : null;
    if (savedBattery) ensureBatteryArchive(ctx.root, junitDir, savedBattery);
    const stampBase = fullBattery || savedBattery ? {
      ...currentCode(ctx.root, ctx.config),
      branch: gitText(['rev-parse', '--abbrev-ref', 'HEAD'], ctx.root),
    } : null;
    const preserve = matchesBattery(ctx.root, stampBase, savedBattery, ctx.config);
    const previous = extra.length || preserve ? savedBattery : null;
    const evidence = new Map();
    // The machine queue and database locks of a layer: { waitedMs }, or { error } when not acquired.
    async function takeLocks(layer) {
      let waitedMs = 0;
      const database = Object.hasOwn(databases, layer) ? databases[layer] : null;
      if (queued.includes(layer) || database) {
        // Acquire in the same order everywhere. Never drop an existing machine-wide constraint.
        const locks = [];
        state.layerLock = { release() { while (locks.length) locks.pop().release(); } };
        try {
          const targets = queued.includes(layer) ? [undefined] : [];
          if (database) targets.push(databaseLock(database));
          for (const lockDir of targets) {
            const lock = await acquireQueue({
              ...lockOptions, lockDir, owner: { root: ctx.root, layer }, timeoutMs: Math.max(0, timeoutMs - waitedMs),
            });
            locks.push(lock);
            waitedMs += lock.waitedMs;
          }
        } catch (e) {
          return { error: { code: 65, messages: [queueMessage(e, layer)] } };
        }
      }
      return { waitedMs };
    }
    // One layer of `--affected`: its command writes into a scratch folder given as BACO_JUNIT_DIR. A
    // command that writes into tests.junit_dir itself has its reports moved to that folder and the
    // complete reports put back byte for byte. The layer proves the extension only when it exits 0,
    // wrote a report, failed nothing, showed every battery failure of the layer passing and skipped no
    // test that passed in the reports it extends. A re-run of the battery failures (`mode` retry) is
    // run and judged the same way.
    async function runAffected({ layer, command, affected, mode = 'affected' }) {
      const layerMessages = [];
      const lock = await takeLocks(layer);
      if (lock.error) return lock.error;
      say('runtests.start', { layer, mode: t(ctx.lang, `runtests.mode.${mode}`), command });
      const stage = junitStage(junitDir, AFFECTED_STAGE);
      const before = junitSnapshot(junitDir);
      const backup = protectReports(junitDir, before);
      const log = logging ? openLog(ctx.root, layer) : null;
      if (log && log.fd === null) say('runtests.log_unavailable', { path: log.rel, message: log.error?.message ?? '' });
      const logFd = log?.fd ?? null;
      const extEnv = {
        ...env, BACO_JUNIT_DIR: stage, BACO_AFFECTED_BASE: extension.base, BACO_AFFECTED_HEAD: extension.head,
        BACO_AFFECTED_FILES: extension.files.join('\n'), BACO_AFFECTED_FAILED: affected.failedFiles.join('\n'),
      };
      const t0 = Date.now();
      let r;
      try {
        r = await runShell(command, { cwd: ctx.root, env: extEnv, capture: capture || logFd !== null, logFd });
      } finally {
        state.layerLock?.release(); state.layerLock = null;
        if (logFd !== null) { try { closeSync(logFd); } catch { /* already closed */ } }
        for (const file of changedXml(before, junitSnapshot(junitDir))) {
          copyFileSync(join(junitDir, file), join(stage, existsSync(join(stage, file)) ? `direct@${file}` : file));
          rmSync(join(junitDir, file), { force: true });
        }
        if (backup) {
          for (const file of before.keys()) renameSync(join(backup, file), join(junitDir, file));
          rmSync(backup, { recursive: true });
        }
      }
      const seconds = round1(Date.now() - t0);
      if (r.error) return { code: 65, messages: [{ key: 'runtests.spawn_error', params: { layer, message: r.error.message } }] };
      const written = [...junitSnapshot(stage).keys()].sort();
      const cases = junitCases(stage, written);
      const failures = failuresOf(cases);
      const passing = cases.filter((c) => c.status === 'passed');
      const passed = [...new Set(passing.map((c) => c.name))];
      const keys = new Set(passing.map(caseKey));
      const missing = affected.expected.filter(f => f.file ? !keys.has(caseKey(f)) : !passed.includes(f.name))
        .map(f => f.file ? f.name + ' (' + f.file + ')' : f.name);
      const skipped = cases.filter((c) => c.status === 'skipped');
      const earlier = skipped.length ? [
        ...junitCases(junitDir, [...before.keys()]),
        ...(existsSync(join(ctx.root, BATTERY_JUNIT_DIR))
          ? junitCases(join(ctx.root, BATTERY_JUNIT_DIR), [...junitSnapshot(join(ctx.root, BATTERY_JUNIT_DIR)).keys()])
          : []),
      ] : [];
      const lost = [...new Set(skipped.filter((c) => earlier.some((old) => old.status !== 'skipped' && c.name === old.name && c.file === old.file && c.classname === old.classname)).map((c) => c.name))];
      const proven = r.exit === 0 && written.length > 0 && !failures.length && !missing.length && !lost.length;
      const exit = proven ? 0 : (r.exit === 0 ? 1 : r.exit);
      const logRel = logFd !== null ? log.rel : null;
      const result = {
        layer, quick: false, command, exit, junitWritten: written.length > 0, junitReports: written.map((f) => relative(ctx.root, join(stage, f))),
        seconds, waitedSeconds: round1(lock.waitedMs), output: capture ? r.output : null, log: logRel, failures,
        passed: written.length ? passing.length : null,
      };
      if (proven) layerMessages.push({ key: 'runtests.passed', params: { layer, seconds } });
      else {
        layerMessages.push({ key: 'runtests.failed', params: { layer, exit: exit ?? r.signal, seconds } });
        for (const f of failures.slice(0, MAX_FAILURES)) layerMessages.push({ key: 'runtests.failure', params: { name: f.name, where: f.file ?? f.classname ?? '-', message: failureMessage(f.message, ctx.lang) } });
        if (failures.length > MAX_FAILURES) layerMessages.push({ key: 'runtests.failures_more', params: { count: failures.length - MAX_FAILURES } });
        if (!written.length) layerMessages.push({ key: 'runtests.affected.no_junit', params: { layer } });
        if (missing.length) layerMessages.push({ key: 'runtests.affected.missing_failure', params: { layer, tests: missing.join(', ') } });
        if (lost.length) layerMessages.push({ key: 'runtests.affected.skipped', params: { layer, tests: lost.join(', ') } });
        if (!failures.length && r.output !== null && r.output.trim()) layerMessages.push({ key: 'runtests.output_tail', params: { layer, lines: TAIL_LINES, text: lastLines(r.output, TAIL_LINES) } });
      }
      if (logRel) layerMessages.push({ key: 'runtests.log', params: { layer, path: logRel } });
      return {
        code: proven ? 0 : 1, result, messages: layerMessages,
        affected: { stage, written, passed, resolved: affected.expected, cases, lost: lost.length > 0, exit: r.exit === 0 && failures.length ? 1 : r.exit },
      };
    }
    // `--affected` with no code change: repeats only the files of the battery failures still open, layer
    // by layer, until each one passed FLAKY_PASSES times, and records each re-run in the stamp. Stops at
    // the first re-run that does not show all of them passing.
    async function retryFailures() {
      const { stamp } = extension;
      const flaky = () => classifyFailures(stamp).failures.filter((f) => f.status === 'flaky');
      const stop = (stopCode, key, params) => ({ code: stopCode, data: { runs, ...tested }, messages: key ? [...messages, { key, params }] : messages });
      const openIn = (layer) => classifyFailures(stamp).failures.filter((f) => f.layer === layer && f.status === 'unproven');
      say('runtests.affected.retry', { tests: failureLabels(extension.retry), count: FLAKY_PASSES });
      for (const layer of [...new Set(extension.retry.map((f) => f.layer))]) {
        for (let round = 0, open = openIn(layer); open.length; round++, open = openIn(layer)) {
          const manual = { layer, tests: failureLabels(open), files: [...new Set(open.map((f) => repoTestFile(ctx.root, f.file)))].sort() };
          if (round === FLAKY_PASSES) return stop(1, 'runtests.affected.retry_unproven', { ...manual, files: manual.files.join(' ') });
          const { files } = manual;
          const command = `${affectedCommand(ctx.config, layer) || layerCommand(ctx.config, layer, false)} ${files.map(shellQuote).join(' ')}`;
          const value = await runAffected({ layer, command, mode: 'retry', affected: { failedFiles: files, expected: open } });
          messages.push(...value.messages);
          if (value.result) runs.push(value.result);
          if (state.signalCode) return stop(state.signalCode);
          if (!value.affected) return stop(value.code);
          const { stage, written, cases, lost, exit } = value.affected;
          const sameCode = matchesBattery(ctx.root, currentCode(ctx.root, ctx.config), stamp, ctx.config);
          const record = rerunRecord({ battery: stamp, layer, args: files, exit, cases, skippedProof: lost, passes: value.code === 0 && sameCode });
          if (record) {
            stamp.reruns = [...(Array.isArray(stamp.reruns) ? stamp.reruns : []), record];
            try {
              writeStamp(ctx.root, stamp);
            } catch (error) {
              return stop(1, 'runtests.stamp_failed', { path: STAMP_FILE, message: error.message });
            }
            messages.push({ key: 'runtests.rerun_recorded', params: { path: STAMP_FILE, layer } });
          }
          // A new failure, or a test now skipped, is offered to trace like that of any filtered run.
          if (lost || newFailure(junitDir, [...junitSnapshot(junitDir).keys()], cases)) saveReports(stage, written, junitDir, `${FILTERED_PREFIX}${relative(junitDir, stage).slice(AFFECTED_STAGE.length)}@`);
          const again = open.filter((f) => record?.failed.includes(f.name));
          if (again.length) return stop(1, 'runtests.affected.failed_again', { tests: failureLabels(again) });
          if (record?.invalidated) return stop(1, 'runtests.affected.adverse', { layers: layer });
          if (!sameCode) return stop(1, 'runtests.affected.retry_moved');
          if (value.code !== 0) return stop(1, 'runtests.affected.retry_unproven', { ...manual, files: files.join(' ') });
        }
      }
      const done = stop(0, 'runtests.affected.flaky', { tests: failureLabels(flaky()), count: FLAKY_PASSES });
      return { ...done, data: { ...done.data, ...flakyData(flaky()) } };
    }
    async function runLayer({ layer, command: base, fast }) {
      const layerMessages = [];
      const command = extra.length ? `${base} ${extra.map(shellQuote).join(' ')}` : base;
      const lock = await takeLocks(layer);
      if (lock.error) return lock.error;
      const { waitedMs } = lock;
      say('runtests.start', { layer, mode: t(ctx.lang, fast ? 'runtests.mode.quick' : 'runtests.mode.full'), command });
      const stage = isolate
        ? junitStage(junitDir, '.baco-quick-')
        : (groups.has(layer) ? junitStage(junitDir, '.baco-layer-') : null);
      const prefix = !isolate && stage ? `${encodeURIComponent(layer)}@` : '';
      const source = stage ?? junitDir;
      const before = stage ? new Map() : junitSnapshot(junitDir);
      const canonicalBefore = isolate || (previous && stage) ? junitSnapshot(junitDir) : before;
      const backup = isolate || (previous && !(stage && preserve)) ? protectReports(junitDir, canonicalBefore) : null;
      const log = logging ? openLog(ctx.root, layer) : null;
      if (log && log.fd === null) say('runtests.log_unavailable', { path: log.rel, message: log.error?.message ?? '' });
      const logFd = log?.fd ?? null;
      const t0 = Date.now();
      let r;
      try {
        r = await runShell(command, { cwd: ctx.root, env: stage ? { ...env, BACO_JUNIT_DIR: stage } : env, capture: capture || logFd !== null, logFd });
      } finally {
        state.layerLock?.release(); state.layerLock = null;
        if (logFd !== null) { try { closeSync(logFd); } catch { /* already closed */ } }
        if (isolate) {
          for (const file of changedXml(canonicalBefore, junitSnapshot(junitDir))) {
            copyFileSync(join(junitDir, file), join(stage, existsSync(join(stage, file)) ? `direct@${file}` : file));
            rmSync(join(junitDir, file), { force: true });
          }
          if (backup) {
            for (const file of canonicalBefore.keys()) renameSync(join(backup, file), join(junitDir, file));
            rmSync(backup, { recursive: true });
          }
        }
      }
      const seconds = round1(Date.now() - t0);
      const changed = changedXml(before, junitSnapshot(source));
      const junitWritten = changed.length > 0;
      if (!junitWritten) say('runtests.no_junit', { layer, dir: stage ? '$BACO_JUNIT_DIR' : junitDirRel });
      const cases = junitCases(source, changed);
      const failures = failuresOf(cases);
      const exit = r.exit === 0 && failures.length ? 1 : r.exit;
      const skipped = cases.filter((c) => c.status === 'skipped');
      const earlier = skipped.length && preserve && !isolate ? junitCases(backup ?? junitDir, [...canonicalBefore.keys()]) : [];
      const skippedProof = skipped.some((c) => earlier.some((old) => old.status !== 'skipped' && c.name === old.name && c.file === old.file && c.classname === old.classname));
      const adverse = skippedProof || (preserve && !isolate ? newFailure(backup ?? junitDir, [...canonicalBefore.keys()], cases) : failures.length > 0);
      // Which reports are this layer's, as they were when it ended (a later layer may overwrite one).
      const reports = fullBattery ? changed.map((file) => ({ file: prefix + file, sha256: sha256(readFileSync(join(source, file))) })) : [];
      let paths = changed.map((file) => join(source, file));
      try {
        if (!isolate && (extra.length || preserve) && (backup || stage)) {
          paths = finishFilter({ dir: junitDir, source, changed, backup, before: canonicalBefore, preserve: preserve || Boolean(state.signalCode), adverse, prefix });
        } else if (!isolate && stage) paths = saveReports(source, changed, junitDir, prefix);
      } finally {
        if (stage) rmSync(stage, { recursive: true, force: true });
      }
      if (r.error) return { code: 65, messages: [{ key: 'runtests.spawn_error', params: { layer, message: r.error.message } }] };
      if (!isolate && stage && r.exit === 0 && !junitWritten) return { code: 65, messages: [{ key: 'runtests.parallel_no_junit', params: { layer } }] };
      const logRel = logFd !== null ? log.rel : null;
      const result = { layer, quick, command, exit, junitWritten, junitReports: paths.map((file) => relative(ctx.root, file)), seconds, waitedSeconds: round1(waitedMs), output: capture ? r.output : null, log: logRel, failures, passed: junitWritten ? cases.filter((c) => c.status === 'passed').length : null };
      if (exit === 0) layerMessages.push({ key: 'runtests.passed', params: { layer, seconds } });
      else {
        layerMessages.push({ key: 'runtests.failed', params: { layer, exit: exit ?? r.signal, seconds } });
        for (const f of failures.slice(0, MAX_FAILURES)) layerMessages.push({ key: 'runtests.failure', params: { name: f.name, where: f.file ?? f.classname ?? '-', message: failureMessage(f.message, ctx.lang) } });
        if (failures.length > MAX_FAILURES) layerMessages.push({ key: 'runtests.failures_more', params: { count: failures.length - MAX_FAILURES } });
        if (!failures.length && r.output !== null && r.output.trim()) layerMessages.push({ key: 'runtests.output_tail', params: { layer, lines: TAIL_LINES, text: lastLines(r.output, TAIL_LINES) } });
      }
      if (logRel) layerMessages.push({ key: 'runtests.log', params: { layer, path: logRel } });
      if ((extra.length || preserve) && result.junitReports.length) layerMessages.push({ key: 'runtests.filtered_junit', params: { layer, files: result.junitReports.join(', ') } });
      return { code: exit === 0 ? 0 : 1, result, evidence: { cases, skippedProof, reports }, messages: layerMessages };
    }
    if (extension?.retry) return await retryFailures();
    const proofs = new Map();
    // Affected and isolated quick commands may write directly to the same top-level XML files.
    for (const batch of batches(planned.steps, extension || isolate ? new Map() : groups)) {
      const results = await Promise.allSettled(batch.map(extension ? runAffected : runLayer));
      for (const step of results) {
        if (step.status === 'rejected') throw step.reason;
        const value = step.value;
        code = Math.max(code, value.code);
        messages.push(...value.messages);
        if (value.result) runs.push(value.result);
        if (value.evidence) evidence.set(value.result.layer, value.evidence);
        if (value.affected) proofs.set(value.result.layer, value.affected);
      }
      if (state.signalCode) return { code: state.signalCode, data: { runs }, messages };
      if (code === 65) break;
    }
    if (extension) {
      recordExtension({ ctx, extension, runs, proofs, code, junitDir, started: batteryStart, messages, say });
      return { code, data: { runs, ...tested }, messages };
    }
    if (stampBase?.head) {
      try {
        if (fullBattery) {
          // A layer that did not run (queue or spawn error) is recorded with exit null: never a pass.
          const layers = planned.steps.map(({ layer }) => {
            const r = runs.find((x) => x.layer === layer);
            if (!r) return { layer, exit: null, seconds: 0, failures: [], reports: [] };
            const { cases, reports } = evidence.get(layer);
            // `cases`: how many times a test of that name and file ran (one per browser), when more than one.
            const failures = r.failures.map((f) => {
              const ran = cases.filter((c) => c.status !== 'skipped' && caseKey(c) === caseKey(f)).length;
              return { name: f.name, file: f.file || caseFile(f), ...(ran > 1 ? { cases: ran } : {}) };
            });
            return { layer, exit: r.exit, seconds: r.seconds, failures, reports };
          });
          writeStamp(ctx.root, {
            at: new Date().toISOString(), head: stampBase.head, branch: stampBase.branch, dirty: stampBase.dirty,
            seconds: round1(Date.now() - batteryStart), passed: layers.every((l) => l.exit === 0), layers, reruns: [],
          });
          archiveBatteryReports(ctx.root, junitDir, layers);
          for (const file of junitSnapshot(junitDir).keys()) {
            if (file.startsWith(FILTERED_PREFIX)) rmSync(join(junitDir, file), { force: true });
          }
          clearExtensionReports(junitDir);
          messages.push({ key: 'runtests.stamp_written', params: { path: STAMP_FILE, head: stampBase.head.slice(0, 12) } });
        } else if (!isolate && preserve && Array.isArray(previous.reruns)) {
          // Passes count for the code of the battery itself, before any extension, still there at the end.
          const provesFlaky = rerun && !previous.extensions?.length && matchesBattery(ctx.root, currentCode(ctx.root, ctx.config), previous, ctx.config);
          const records = runs.map(({ layer, exit }) => {
            const { cases, skippedProof } = evidence.get(layer);
            return rerunRecord({ battery: previous, layer, args: [...extra], exit, cases, skippedProof, passes: provesFlaky });
          }).filter(Boolean);
          if (records.length) {
            previous.reruns.push(...records);
            writeStamp(ctx.root, previous);
            for (const { layer } of records) messages.push({ key: 'runtests.rerun_recorded', params: { path: STAMP_FILE, layer } });
          }
        }
      } catch (error) {
        say('runtests.stamp_failed', { path: STAMP_FILE, message: error.message });
      }
    }
    return { code, data: { runs, ...tested }, messages };
  } finally {
    state.layerLock?.release();
    state.reportLock?.release();
    untrap();
  }
}
