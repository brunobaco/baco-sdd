// The full battery stamp: which code it proves, its extensions by diff (`run-tests --affected`), the
// changes that always need the whole battery (tests.full_paths) and what became of each failure.
// Shared by run-tests (writes and reuses the stamp), merge-check and trace.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { globToRegExp } from './glob.mjs';
import { caseKey, normFile, parseJUnit } from './junit.mjs';

export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

// Battery stamp: written by a full `run-tests --all` (no --quick, no extra args).
export const LOGS_DIR = '.baco/logs';
export const STAMP_FILE = `${LOGS_DIR}/bateria-completa.json`;
// Protected copy of the full battery's canonical JUnit XML files (verified by sha256 against the stamp)
// so intermediate `--quick` or filtered runs before `--affected` never destroy full battery traceability.
export const BATTERY_JUNIT_DIR = `${LOGS_DIR}/bateria-junit`;

export function readStamp(root) {
  try { return JSON.parse(readFileSync(join(root, STAMP_FILE), 'utf8')); } catch { return null; }
}

// Pathspecs of what counts as code for the battery: everything except the delivery records
// (<docs_root>/entregas/**) and the Markdown documents under <docs_root> (specs, QA files, plans).
// Markdown elsewhere may be read by the code or a test (a prompt, a fixture), so it counts.
export function codePathspecs(config) {
  const docsRoot = String(config?.docs_root ?? 'docs').replace(/\/+$/, '') || 'docs';
  return ['.', `:(exclude)${docsRoot}/entregas/**`, `:(exclude,glob)${docsRoot}/**/*.md`];
}

// A glob matches the whole repo-relative path; an entry without wildcards also covers everything
// under it (a folder), as git does for a pathspec.
export function fullPathMatches(path, globs) {
  return (globs ?? []).some((g) => {
    const entry = String(g);
    if (!/[*?{]/.test(entry)) return path === entry || path.startsWith(`${entry}/`);
    return globToRegExp(entry).test(path);
  });
}

// Code files changed from `base` to `head` (codePathspecs), renames split into a deletion and an
// addition: [{ status, path }] sorted by path, or null when git cannot tell.
export function codeChanges(root, base, head, config) {
  const r = spawnSync('git', ['diff', '--name-status', '--no-renames', '-z', base, head, '--', ...codePathspecs(config)], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.status !== 0) return null;
  const parts = r.stdout.split('\0').filter((x) => x !== '');
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i][0], path: parts[i + 1] });
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const commitExists = (root, sha) => spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: root, stdio: 'ignore' }).status === 0;

// Whether the stamp's extensions form an unbroken chain from the battery head. Each extension must
// start where the previous one (or the battery) ended, end on a commit that exists, have passed in
// every layer of the battery, and record exactly the code files git sees between its two heads, none
// of them deleted and none matching the current tests.full_paths. Returns { ok: true, head,
// extensions } (head: the last extended commit, the battery head with no extension) or { ok: false,
// reason, index }.
export function extensionChain(root, stamp, config) {
  const list = stamp?.extensions;
  if (list === undefined) return { ok: true, head: stamp?.head ?? null, extensions: [] };
  if (!Array.isArray(list)) return { ok: false, reason: 'not_a_list', index: 0 };
  const layers = (Array.isArray(stamp.layers) ? stamp.layers : []).map((l) => l?.layer);
  const fullPaths = config?.tests?.full_paths ?? [];
  let head = stamp.head;
  for (const [index, ext] of list.entries()) {
    const fail = (reason) => ({ ok: false, reason, index });
    if (!ext || typeof ext !== 'object') return fail('shape');
    if (ext.base !== head) return fail('base');
    if (typeof ext.head !== 'string' || !SHA_RE.test(ext.head) || !commitExists(root, ext.head)) return fail('head');
    if (ext.passed !== true || !Array.isArray(ext.layers) || !Array.isArray(ext.files)) return fail('shape');
    const ran = new Set();
    for (const l of ext.layers) {
      if (l?.exit !== 0 || ran.has(l.layer) || !Array.isArray(l.passed) ||
          !Array.isArray(l.failed) || l.failed.length ||
          !Array.isArray(l.reports) || !l.reports.some(r => typeof r === 'string' && r.trim())) return fail('layers');
      ran.add(l.layer);
    }
    if (!layers.length || layers.some(l => !ran.has(l))) return fail('layers');
    const changes = codeChanges(root, ext.base, ext.head, config);
    if (changes === null) return fail('git');
    const real = changes.map((c) => c.path);
    const recorded = [...ext.files].map(String).sort();
    if (real.length !== recorded.length || real.some((p, i) => p !== recorded[i])) return fail('files');
    if (changes.some((c) => c.status === 'D') || real.some((p) => fullPathMatches(p, fullPaths))) return fail('full_paths');
    head = ext.head;
  }
  return { ok: true, head, extensions: list };
}

// Index the latest proof per failure. A list of names alone only proves a
// failure whose original report did not identify a file.
export function resolvedByExtensions(extensions) {
  const out = new Map();
  for (const ext of extensions ?? []) {
    for (const l of Array.isArray(ext?.layers) ? ext.layers : []) {
      if (l?.exit !== 0 || !Array.isArray(l.passed)) continue;
      for (const name of l.passed) if (typeof name === 'string') out.set(`${l.layer}\0${name}\0`, ext);
      for (const f of Array.isArray(l.resolved) ? l.resolved : []) {
        if (f?.file && l.passed.includes(f.name)) out.set(`${l.layer}\0${f.name}\0${f.file}`, ext);
      }
    }
  }
  return out;
}

export const gitText = (args, root) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout.trim() : null;
};

// Uncommitted changes to code (codePathspecs), leaving out what the engine and the tests write
// (.baco/logs/, the JUnit folder). When git cannot tell, the tree counts as dirty (fail safe).
export function treeDirty(root, config) {
  const specs = [...codePathspecs(config), `:(exclude)${LOGS_DIR}/**`];
  const junit = String(config?.tests?.junit_dir ?? '.baco/junit').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (junit && !junit.startsWith('/') && !junit.startsWith('..')) specs.push(`:(exclude)${junit}/**`);
  const out = gitText(['status', '--porcelain', '--untracked-files=all', '--', ...specs], root);
  return out === null ? true : out !== '';
}

// The code of this checkout now, to compare with the stamp's: { head, dirty }.
export const currentCode = (root, config) => ({ head: gitText(['rev-parse', 'HEAD'], root), dirty: treeDirty(root, config) });

// Whether `code` ({ head, dirty }) is the code the stamp proves: its head or, when extended by diff,
// the head of its last extension (an unbroken chain), with no code change since. A commit that only
// changes documents keeps it.
export function matchesBattery(root, code, stamp, config) {
  if (!stamp || stamp.dirty !== false || !code || code.dirty !== false || !code.head || !SHA_RE.test(String(stamp.head))) return false;
  const chain = extensionChain(root, stamp, config);
  if (!chain.ok) return false;
  if (chain.head === code.head) return true;
  return spawnSync('git', ['diff', '--quiet', chain.head, code.head, '--', ...codePathspecs(config)], { cwd: root, stdio: 'ignore' }).status === 0;
}

// A flaky test fails once and then passes in FLAKY_PASSES re-runs of only what failed, on the same
// code; failing in any re-run makes it a real failure, so re-running more often never turns a
// failure into a pass.
export const FLAKY_PASSES = 2;

const textList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const sameFile = (a, b) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

// Whether a re-run entry shows a battery failure passing, in at least `times` cases (the test may run in
// several browsers, which the report does not name: an entry with options, which may have chosen some of
// them, does not tell). By name and file. An entry recorded before `passedIn` names no file per test: its
// arguments must point to this file and to none of the `others`, the failures of the same name elsewhere.
// An entry that failed, was invalidated, lists the name as failed too, or has no name lists proves nothing.
function showsPassing(rerun, failure, times, others) {
  if (rerun.exit !== 0 || rerun.invalidated === true || textList(rerun.failed).includes(failure.name)) return false;
  if (!textList(rerun.passed).includes(failure.name)) return false;
  const args = textList(rerun.args);
  if (times > 1 && args.some((a) => a.startsWith('-'))) return false;
  if (rerun.passedIn === undefined) {
    const given = (f) => !f.file || args.some((a) => sameFile(normFile(a), normFile(f.file)));
    return times === 1 && given(failure) && !others.some(given);
  }
  if (!Array.isArray(rerun.passedIn)) return false;
  const key = caseKey(failure);
  return rerun.passedIn.filter((p) => p && p.name === failure.name && (!failure.file || (typeof p.file === 'string' && caseKey(p) === key))).length >= times;
}

// What became of each battery failure, for `merge-check`, `trace` and `run-tests --affected`:
// - `resolved`: an extension re-ran it and saw it passing, and it did not fail after that;
// - `flaky`: FLAKY_PASSES re-runs show it passing and none shows it failing;
// - `failed_again`: it failed in a re-run, so it is a real failure;
// - `unproven`: anything else. Re-runs do not count once the stamp was extended (other code).
// Returns { failures: [{ layer, name, file, status }], unlisted, adverse }: `unlisted` are the failed
// layers that named no failure, `adverse` the layers whose filtered run changed the battery's result.
export function classifyFailures(stamp, extensions = []) {
  const resolved = resolvedByExtensions(extensions);
  const reruns = (Array.isArray(stamp?.reruns) ? stamp.reruns : []).filter((r) => r && typeof r === 'object');
  const out = { failures: [], unlisted: [], adverse: [...new Set(reruns.filter((r) => r.invalidated === true).map((r) => r.layer))] };
  for (const l of Array.isArray(stamp?.layers) ? stamp.layers : []) {
    if (l.exit === 0) continue;
    const failures = (Array.isArray(l.failures) ? l.failures : []).filter((f) => f && typeof f === 'object');
    if (!failures.length) { out.unlisted.push(l.layer); continue; }
    const own = reruns.filter((r) => r.layer === l.layer);
    const named = (f) => typeof f.name === 'string' && f.name !== '' && (f.file == null || typeof f.file === 'string');
    const statusOf = (f) => {
      if (!named(f)) return 'unproven';
      const failedAgain = own.filter((r) => textList(r.failed).includes(f.name));
      const proof = resolved.get(`${l.layer}\0${f.name}\0${f.file ?? ''}`);
      // Only a failure known to predate the fix is superseded.
      if (proof) return failedAgain.some((r) => !(Date.parse(r.at) < Date.parse(proof.at))) ? 'failed_again' : 'resolved';
      if (failedAgain.length) return 'failed_again';
      if (extensions.length) return 'unproven';
      // Every run of the test must show again: the report does not say in which browser it failed.
      const same = failures.filter((x) => named(x) && caseKey(x) === caseKey(f));
      const times = Math.max(same.length, ...same.map((x) => (Number.isInteger(x.cases) ? x.cases : 1)));
      const others = failures.filter((x) => named(x) && x.name === f.name && !same.includes(x));
      return own.filter((r) => showsPassing(r, f, times, others)).length >= FLAKY_PASSES ? 'flaky' : 'unproven';
    };
    for (const f of failures) out.failures.push({ layer: l.layer, name: f.name, file: f.file, status: statusOf(f) });
  }
  return out;
}

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// The failed cases of the battery's own reports whose failure is flaky (classifyFailures), turned into
// passed ones marked `flaky: true`. `reports` is [{ file, cases }], `head` the commit being traced.
// Any doubt keeps every case as it is: the stamp must be whole and hold for this code, with no
// filtered run that changed its result; the reports of the layer must be the ones the battery
// recorded, in tests.junit_dir and unchanged since (sha256), with exactly the failures of the stamp.
// Returns { reports, flaky: [{ layer, name, file }] }.
export function acceptFlaky(reports, { root, config, head }) {
  const none = { reports, flaky: [] };
  const stamp = readStamp(root);
  if (!stamp || !Array.isArray(stamp.reruns) || !Array.isArray(stamp.layers)
    || !stamp.layers.every((l) => l && typeof l === 'object' && typeof l.layer === 'string')) return none;
  if (new Set(stamp.layers.map((l) => l.layer)).size !== stamp.layers.length) return none;
  if (stamp.layers.every((l) => l.exit === 0)) return none;
  const code = currentCode(root, config);
  if (!head || code.head !== head || !matchesBattery(root, code, stamp, config)) return none;
  const { failures, adverse } = classifyFailures(stamp, extensionChain(root, stamp, config).extensions);
  if (adverse.length || !failures.some((f) => f.status === 'flaky')) return none;

  const junitDir = resolve(root, config?.tests?.junit_dir ?? '.baco/junit');
  const reportsOf = (l) => (Array.isArray(l.reports) ? l.reports : []);
  const claims = stamp.layers.flatMap(reportsOf).map((r) => r?.file);
  const marked = new Map(); // case -> marked case
  const flaky = [];
  for (const l of stamp.layers) {
    const own = failures.filter((f) => f.layer === l.layer);
    if (!own.some((f) => f.status === 'flaky')) continue;
    const found = reportsOf(l).map((r) => {
      if (typeof r?.file !== 'string' || claims.filter((c) => c === r.file).length !== 1) return null;
      const path = resolve(junitDir, r.file);
      const report = reports.find((x) => resolve(x.file) === path);
      try { return report && sha256(readFileSync(path)) === r.sha256 ? report : null; } catch { return null; }
    });
    if (!found.length || found.includes(null)) continue;
    const failed = found.flatMap((r) => r.cases).filter((c) => c.status === 'failed');
    for (const key of new Set(own.map(caseKey))) {
      const same = own.filter((f) => caseKey(f) === key);
      const cases = failed.filter((c) => caseKey(c) === key);
      if (cases.length !== same.length || same.some((f) => f.status !== 'flaky')) continue;
      for (const c of cases) marked.set(c, { ...c, status: 'passed', flaky: true });
      flaky.push({ layer: l.layer, name: same[0].name, file: same[0].file ?? null });
    }
  }
  if (!flaky.length) return none;
  return { reports: reports.map((r) => ({ ...r, cases: r.cases.map((c) => marked.get(c) ?? c) })), flaky };
}

// Snapshots the full battery's verified JUnit XML reports into `.baco/logs/bateria-junit/`
// so a later `--quick` or filtered run cannot erase full-battery traceability before `--affected`.
export function archiveBatteryReports(root, junitDir, layers) {
  const dest = join(root, BATTERY_JUNIT_DIR);
  const items = [];
  for (const l of Array.isArray(layers) ? layers : []) {
    for (const r of Array.isArray(l?.reports) ? l.reports : []) {
      if (typeof r?.file === 'string' && r.file && typeof r?.sha256 === 'string' && r.sha256) items.push(r);
    }
  }
  if (!items.length) {
    rmSync(dest, { recursive: true, force: true });
    return;
  }
  const logsAbs = join(root, LOGS_DIR);
  mkdirSync(logsAbs, { recursive: true });
  const scratch = mkdtempSync(join(logsAbs, '.bateria-junit-'));
  try {
    for (const r of items) {
      const src = join(junitDir, r.file);
      if (!existsSync(src)) continue;
      const buf = readFileSync(src);
      if (sha256(buf) !== r.sha256) continue;
      copyFileSync(src, join(scratch, r.file));
    }
    rmSync(dest, { recursive: true, force: true });
    renameSync(scratch, dest);
  } catch (e) {
    rmSync(scratch, { recursive: true, force: true });
    throw e;
  }
}

// Lazily snapshots any verified full-battery base JUnit reports that are still intact in `junitDir`
// into `.baco/logs/bateria-junit/` when missing from the archive (e.g., stamp created before archive existed).
export function ensureBatteryArchive(root, junitDir, stamp) {
  if (!stamp || stamp.dirty !== false || !Array.isArray(stamp.layers)) return [];
  const dest = join(root, BATTERY_JUNIT_DIR);
  const saved = [];
  for (const l of stamp.layers) {
    for (const r of Array.isArray(l?.reports) ? l.reports : []) {
      if (typeof r?.file !== 'string' || !r.file || typeof r?.sha256 !== 'string' || !r.sha256) continue;
      const archived = join(dest, r.file);
      let alreadyArchived = false;
      if (existsSync(archived)) {
        try { alreadyArchived = sha256(readFileSync(archived)) === r.sha256; } catch { alreadyArchived = false; }
      }
      if (alreadyArchived) continue;
      const src = join(junitDir, r.file);
      if (!existsSync(src)) continue;
      try {
        const buf = readFileSync(src);
        if (sha256(buf) !== r.sha256) continue;
        mkdirSync(dest, { recursive: true });
        copyFileSync(src, archived);
        saved.push(r.file);
      } catch { /* ignore unreadable report */ }
    }
  }
  return saved;
}

// Restores any full-battery base JUnit report that is missing or was overwritten in `junitDir`
// from the sha256-verified archive `.baco/logs/bateria-junit/`.
export function restoreBatteryReports(root, junitDir, stamp) {
  const archiveDir = join(root, BATTERY_JUNIT_DIR);
  if (!existsSync(archiveDir) || !Array.isArray(stamp?.layers)) return [];
  const restored = [];
  mkdirSync(junitDir, { recursive: true });
  for (const l of stamp.layers) {
    for (const r of Array.isArray(l?.reports) ? l.reports : []) {
      if (typeof r?.file !== 'string' || !r.file || typeof r?.sha256 !== 'string' || !r.sha256) continue;
      const target = join(junitDir, r.file);
      let intact = false;
      if (existsSync(target)) {
        try { intact = sha256(readFileSync(target)) === r.sha256; } catch { intact = false; }
      }
      if (intact) continue;
      const src = join(archiveDir, r.file);
      if (!existsSync(src)) continue;
      try {
        if (sha256(readFileSync(src)) !== r.sha256) continue;
        copyFileSync(src, target);
        restored.push(r.file);
      } catch { /* ignore unreadable archive entry */ }
    }
  }
  return restored;
}

// For `baco trace` (when `--junit` was not explicitly passed): if a valid full battery stamp (with
// zero or more valid `--affected` extensions) covers `head` (clean tree, unbroken chain, zero adverse
// reruns), ensures every base battery report is read with its verified sha256 contents from
// `.baco/logs/bateria-junit/` whenever the copy in `junitDir` is missing or was overwritten by a
// partial non-failing run. Never replaces a report in `junitDir` that contains failures; fail-closed otherwise.
export function withArchivedBatteryReports(reports, { root, config, head }) {
  const stamp = readStamp(root);
  if (!stamp || !Array.isArray(stamp.layers)) return reports;
  const code = currentCode(root, config);
  if (!head || code.head !== head || !matchesBattery(root, code, stamp, config)) return reports;
  const chain = extensionChain(root, stamp, config);
  if (!chain.ok) return reports;
  if (classifyFailures(stamp, chain.extensions).adverse.length) return reports;
  const archiveDir = join(root, BATTERY_JUNIT_DIR);
  if (!existsSync(archiveDir)) return reports;
  const junitDir = resolve(root, config?.tests?.junit_dir ?? '.baco/junit');
  const out = [...reports];
  const indexByFile = new Map(out.map((r, i) => [resolve(r.file), i]));
  for (const l of stamp.layers) {
    for (const r of Array.isArray(l?.reports) ? l.reports : []) {
      if (typeof r?.file !== 'string' || !r.file || typeof r?.sha256 !== 'string' || !r.sha256) continue;
      const dest = resolve(junitDir, r.file);
      let intact = false;
      if (existsSync(dest)) {
        try { intact = sha256(readFileSync(dest)) === r.sha256; } catch { intact = false; }
      }
      if (intact && indexByFile.has(dest)) continue;
      if (indexByFile.has(dest) && out[indexByFile.get(dest)].cases.some((c) => c.status === 'failed')) continue;
      const src = join(archiveDir, r.file);
      if (!existsSync(src)) continue;
      try {
        const buf = readFileSync(src);
        if (sha256(buf) !== r.sha256) continue;
        const entry = { file: dest, cases: parseJUnit(buf.toString('utf8')) };
        if (indexByFile.has(dest)) out[indexByFile.get(dest)] = entry;
        else { indexByFile.set(dest, out.length); out.push(entry); }
      } catch { /* ignore unreadable archive entry */ }
    }
  }
  return out;
}
