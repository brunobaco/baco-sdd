import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../../core/lib/git.mjs';
import { globToRegExp } from '../../core/lib/glob.mjs';
import { raiseWait, waitFloor } from '../lib/waitfloor.mjs';

export const usage = 'baco ci-wait (--run <id> | --pr <número> [--head <commit>]) [--max <segundos>] [--every <segundos>] [--json] [--cwd <dir>]';
export const needsRepo = true;

// One blocking call per wait, under the 10-minute limit of a tool call, like harness-run wait.
export const DEFAULT_WAIT_SECONDS = 540;
const MAX_WAIT_SECONDS = 3600;
const DEFAULT_EVERY_SECONDS = 20;
const MAX_EVERY_SECONDS = 300;
// gh errors in a row before giving up: a network blip passes, a missing login does not.
export const MAX_GH_ERRORS = 3;
const LOG_DIR = '.baco/logs';
const GREEN = new Set(['success', 'skipped', 'neutral']);
const RUN_IN_URL = /\/actions\/runs\/(\d+)/;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'ci.usage', params: { usage } }] });
const whole = (v, max) => typeof v === 'string' && /^\d+$/.test(v.trim()) && Number(v) <= max;
const lastLine = (s) => String(s ?? '').trim().split('\n').filter(Boolean).pop() ?? '';

function gh(bin, args, cwd) {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error?.code === 'ENOENT') return { missing: true };
  if (r.error) return { error: r.error.message };
  if (r.status !== 0) return { error: lastLine(r.stderr) || lastLine(r.stdout) || `exit ${r.status}` };
  return { out: r.stdout };
}

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// A workflow run: pending until `completed`; green when its conclusion is success, skipped or neutral.
function readRun(res, id) {
  const r = parse(res.out);
  if (!r || typeof r !== 'object') return { error: 'resposta do gh sem JSON' };
  const name = String(r.name || `run ${id}`);
  if (r.status !== 'completed') return { pending: 1, checks: [] };
  const conclusion = String(r.conclusion || '').toLowerCase();
  const check = { name, state: GREEN.has(conclusion) ? 'pass' : 'fail', conclusion, run: id, url: r.url ?? null };
  return { pending: 0, checks: [check] };
}

// The head commit's checks of a pull request, from statusCheckRollup: CheckRun (GitHub Actions and
// apps) and StatusContext (commit statuses). The head is read in the same call, so a result never
// belongs to an older push.
function readPr(res, wantHead, patterns, root) {
  const r = parse(res.out);
  if (!r || typeof r !== 'object') return { error: 'resposta do gh sem JSON' };
  const seen = String(r.headRefOid ?? '').toLowerCase();
  if (wantHead && !seen.startsWith(wantHead)) return { otherHead: seen };
  if (r.isDraft === false && Array.isArray(r.statusCheckRollup) && !r.statusCheckRollup.length
      && patterns?.length && [seen, r.baseRefOid].every(x => typeof x === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x))) {
    // Use the full PR diff. A rename out of code must include the removed path.
    try {
      const paths = git(['diff', '--no-renames', '--name-only', '-z', `${r.baseRefOid}...${seen}`, '--'], root).split('\0').filter(Boolean);
      const rules = patterns.map(globToRegExp);
      if (paths.length && paths.every(path => rules.some(re => re.test(path)))) return { ignored: true, checks: [], pending: 0 };
    } catch { /* shallow checkout or missing base: keep waiting */ }
  }
  const checks = [];
  let pending = 0;
  for (const c of Array.isArray(r.statusCheckRollup) ? r.statusCheckRollup : []) {
    if (!c || typeof c !== 'object') continue;
    const status = c.__typename === 'StatusContext';
    const name = String((status ? c.context : c.name) || '-');
    const url = String((status ? c.targetUrl : c.detailsUrl) || '');
    const run = RUN_IN_URL.exec(url)?.[1] ?? null;
    let conclusion;
    if (status) {
      const s = String(c.state || '').toLowerCase();
      if (s === 'pending' || s === 'expected') { pending++; continue; }
      conclusion = s;
    } else {
      if (String(c.status || '').toUpperCase() !== 'COMPLETED') { pending++; continue; }
      conclusion = String(c.conclusion || '').toLowerCase();
    }
    checks.push({ name, state: GREEN.has(conclusion) ? 'pass' : 'fail', conclusion, run, url: url || null });
  }
  return { pending, checks, none: pending === 0 && checks.length === 0 };
}

// The failed log goes to a file the ci-triage role reads; the conductor gets only its path.
function saveLogs(bin, root, runs) {
  const logs = [];
  const messages = [];
  for (const id of runs) {
    const res = gh(bin, ['run', 'view', id, '--log-failed'], root);
    if (res.out === undefined) {
      messages.push({ key: 'ci.log_unavailable', params: { run: id, error: res.missing ? 'gh' : res.error } });
      continue;
    }
    const rel = `${LOG_DIR}/ci-failed-${id}.log`;
    try {
      mkdirSync(join(root, LOG_DIR), { recursive: true });
      writeFileSync(join(root, rel), res.out);
    } catch (e) {
      messages.push({ key: 'ci.log_unavailable', params: { run: id, error: e.message } });
      continue;
    }
    const lines = res.out ? res.out.replace(/\n$/, '').split('\n').length : 0;
    logs.push({ run: id, path: rel, lines });
    messages.push({ key: 'ci.log_saved', params: { run: id, path: rel, lines } });
  }
  return { logs, messages };
}

async function waitCi(args, ctx) {
  const f = args.flags;
  if (args._.length) return usageError();
  const hasRun = f.run !== undefined;
  const hasPr = f.pr !== undefined;
  if (hasRun === hasPr) return usageError();
  const id = hasRun ? f.run : f.pr;
  if (typeof id !== 'string' || !/^\d+$/.test(id)) return usageError();
  if (f.head !== undefined && (!hasPr || typeof f.head !== 'string' || !/^[0-9a-f]{7,64}$/i.test(f.head))) return usageError();
  let max = DEFAULT_WAIT_SECONDS;
  if (f.max !== undefined) { if (!whole(f.max, MAX_WAIT_SECONDS)) return usageError(); max = Number(f.max); }
  let every = DEFAULT_EVERY_SECONDS;
  if (f.every !== undefined) { if (!whole(f.every, MAX_EVERY_SECONDS)) return usageError(); every = Number(f.every); }

  const bin = process.env.BACO_GH || 'gh';
  const root = ctx.root;
  const head = hasPr ? (typeof f.head === 'string' ? f.head.toLowerCase() : git(['rev-parse', 'HEAD'], root).trim()) : null;
  const target = hasRun ? `run ${id}` : `PR #${id}`;
  const ghArgs = hasRun
    ? ['run', 'view', id, '--json', 'status,conclusion,name,url,databaseId']
    : ['pr', 'view', id, '--json', 'headRefOid,baseRefOid,isDraft,statusCheckRollup'];
  const started = Date.now();
  const deadline = started + max * 1000;
  let errors = 0;
  let last = null;
  for (;;) {
    const res = gh(bin, ghArgs, root);
    if (res.missing) return { code: 65, data: { target, state: 'no_gh' }, messages: [{ key: 'ci.no_gh', params: { bin } }] };
    const read = res.error ? res : hasRun ? readRun(res, id) : readPr(res, head, ctx.config?.ci?.paths_ignore, root);
    if (read.error) {
      errors++;
      if (errors >= MAX_GH_ERRORS) return { code: 65, data: { target, state: 'gh_error', error: read.error }, messages: [{ key: 'ci.gh_error', params: { n: errors, error: read.error } }] };
    } else {
      errors = 0;
      last = read;
      if (!read.otherHead && !read.none && read.pending === 0) break;
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(Math.max(every * 1000, 200), left));
  }
  const waited = Math.round((Date.now() - started) / 1000);
  if (last?.ignored) return { code: 0, data: { target, head, state: 'ignored', checks: [], failed: [], logs: [], waitedSeconds: waited },
    messages: [{ key: 'ci.ignored', params: { target } }] };

  if (!last || last.otherHead !== undefined || last.none || last.pending > 0) {
    const data = { target, head, state: 'running', checks: last?.checks ?? [], failed: [], logs: [], waitedSeconds: waited };
    let msg;
    if (last?.otherHead !== undefined) msg = { key: 'ci.head_differs', params: { target, seen: last.otherHead.slice(0, 12), head: head.slice(0, 12), max } };
    else if (last?.none) msg = { key: 'ci.no_checks', params: { target, max } };
    else msg = { key: 'ci.waiting', params: { target, max, pending: last?.pending ?? '?' } };
    return { code: 2, data, messages: [msg] };
  }

  const failed = last.checks.filter((c) => c.state === 'fail');
  if (!failed.length) {
    return { code: 0, data: { target, head, state: 'passed', checks: last.checks, failed: [], logs: [], waitedSeconds: waited },
      messages: [{ key: 'ci.passed', params: { target, n: last.checks.length, seconds: waited } }] };
  }
  const runs = [...new Set(failed.map((c) => c.run).filter(Boolean))];
  const saved = saveLogs(bin, root, runs);
  const names = failed.map((c) => (c.conclusion === 'failure' ? c.name : `${c.name} (${c.conclusion || '?'})`));
  return {
    code: 1,
    data: { target, head, state: 'failed', checks: last.checks, failed: failed.map((c) => c.name), logs: saved.logs, waitedSeconds: waited },
    messages: [{ key: 'ci.failed', params: { target, checks: names.join(', ') } }, ...saved.messages],
  };
}

// A `--max` below the floor would turn one wait into a loop of calls: it becomes the default wait,
// and the output says so (lib/waitfloor.mjs).
export async function run(args, ctx) {
  const f = args.flags;
  let raisedFrom = null;
  let flags = f;
  if (whole(f.max, MAX_WAIT_SECONDS)) {
    const r = raiseWait(Number(f.max), DEFAULT_WAIT_SECONDS, ctx.env ?? process.env);
    if (r.raisedFrom !== null) { raisedFrom = r.raisedFrom; flags = { ...f, max: String(r.max) }; }
  }
  const res = await waitCi({ ...args, flags }, ctx);
  if (raisedFrom === null || res.code >= 64) return res;
  return { ...res, data: { ...res.data, maxRaisedFrom: raisedFrom },
    messages: [{ key: 'ci.max_raised', params: { asked: raisedFrom, min: waitFloor(ctx.env ?? process.env), used: DEFAULT_WAIT_SECONDS } }, ...res.messages] };
}
