// The engine's own event log of a delivery: one JSON line per engine command that knows the delivery
// (a test run, a cost entry, a verdict import, a merge check, a task folder removed), written by the
// engine so the conductor does not keep `progresso.md` up to date by hand between milestones. It lives
// in the main checkout, `.baco/logs/eventos-ENT-NNN.jsonl` (git-ignored), never in a task folder, and
// it is written only while git ignores it. It doubles as the run's heartbeat (check-stalled already
// counts writes under `.baco/logs`). Never in progresso.md: a file the engine changes under the
// conductor's feet makes its next edit fail until it reads the file again, which costs a response.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { mainCheckout, currentBranch } from './git.mjs';
import { readLocalEnv } from './localenv.mjs';
import { t } from './messages.mjs';

export const eventLogRel = (ent) => `.baco/logs/eventos-${ent}.jsonl`;
const base = (root) => mainCheckout(root) ?? root;
export const eventLogPath = (root, ent) => join(base(root), eventLogRel(ent));

const BRANCH = /^baco\/(ENT-\d{3})(?:-([A-Z]+-\d+))?$/;
// The delivery and task of a BACO branch (`baco/ENT-NNN`, `baco/ENT-NNN-T-NNN`); null for any other.
export function deliveryOfBranch(branch) {
  const m = BRANCH.exec(String(branch ?? ''));
  return m ? { ent: m[1], task: m[2] ?? null } : null;
}

const validZone = (z) => {
  if (typeof z !== 'string' || !z.trim()) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch { return false; }
};

// The person's time zone: `TZ` in `.baco/local.env` (main checkout's when a task folder has none),
// else null, which means the process zone (the `TZ` variable, or the machine's).
export function personZone(root) {
  try {
    const z = root ? readLocalEnv(root).vars.TZ : null;
    return validZone(z) ? z.trim() : null;
  } catch { return null; }
}

const UTC_NAMES = /^(?:UTC|UCT|GMT|Etc\/(?:UTC|UCT|GMT|Zulu|Universal)|Zulu|Universal)$/i;

// True when no valid `TZ` is in `.baco/local.env` and the process runs in UTC (a server): every time
// the engine prints or writes would be UTC without anyone having said so.
export function zoneMissing(root) {
  if (personZone(root)) return false;
  try { return UTC_NAMES.test(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'); } catch { return true; }
}

// One line naming the zone the times of a file or a report use.
export function zoneLine(root, lang = 'pt-BR', date = new Date()) {
  const zone = personZone(root);
  if (!zone && zoneMissing(root)) return t(lang, 'zone.line_utc');
  const f = formatLocal(date, zone);
  return t(lang, zone ? 'zone.line' : 'zone.line_process', { zone: f.zone ? `${f.offset} (${f.zone})` : f.offset });
}

// The warning of the commands that print times, or [] when the zone is known.
export const zoneWarning = (root) => (zoneMissing(root) ? [{ key: 'zone.missing' }] : []);

// Puts `line` (a `zoneLine`) right under the first heading of a Markdown file, replacing the one an
// earlier write left there, so the file never carries two.
export function withZoneLine(md, line) {
  const kept = md.split('\n').filter((l) => !/^(?:Horários em|Times in) /.test(l));
  const at = kept.findIndex((l) => /^# /.test(l));
  if (at < 0) return [line, '', ...kept].join('\n');
  const rest = kept.slice(at + 1);
  while (rest.length && rest[0].trim() === '') rest.shift();
  return [...kept.slice(0, at + 1), '', line, '', ...rest].join('\n');
}

// `2026-12-08 11:10 (UTC-03:00, America/Sao_Paulo)`: local date and time with offset and zone name.
// An unknown zone falls back to the process zone.
export function formatLocal(date, zone = null) {
  const tz = validZone(zone) ? zone : undefined;
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(date)) parts[p.type] = p.value;
  const stamp = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  const offset = !parts.timeZoneName || parts.timeZoneName === 'GMT' ? 'UTC+00:00' : parts.timeZoneName.replace('GMT', 'UTC');
  let name = tz ?? null;
  if (!name) { try { name = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { name = null; } }
  return { stamp, offset, zone: name, text: `${stamp} (${name ? `${offset}, ${name}` : offset})` };
}

// The instant of a wall-clock date and time read in `zone` (the rule the engine uses when it writes a
// local time, as `formatLocal` does). An unknown or missing zone means the process zone.
export function wallTime(zone, y, mo, d, h = 0, mi = 0, s = 0) {
  if (!validZone(zone)) return new Date(y, mo - 1, d, h, mi, s).getTime();
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  // Offset of the zone at instant t, in ms (zone wall clock minus UTC).
  const offset = (t) => {
    const p = {};
    for (const x of fmt.formatToParts(new Date(t))) p[x.type] = x.value;
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
  };
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const first = wall - offset(wall);
  return wall - offset(first);
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const ENT_IN = /\b(ENT-\d{3})\b/;
const TASK_IN = /\b((?:T|FIX|INT|CI)-\d+)\b/;

// What one engine command tells about the delivery, or null when it tells nothing (usage error,
// no delivery known, a read-only command). `ctx.branch` is the branch of the folder it ran in.
// Returns { ent, task, kind, code, detail }; the text is rendered later from `event.<kind>`.
export function describeEvent(name, args, ctx, result) {
  const code = result?.code;
  if (typeof code !== 'number' || code >= 64) return null;
  const data = result.data ?? {};
  const fromBranch = deliveryOfBranch(ctx?.branch);
  const ev = (ent, task, detail) => (ent ? { ent, task: task ?? null, kind: name, code, detail } : null);
  switch (name) {
    case 'task-close':
      return ev(args.flags.ent, args._[0], { merged: Boolean(data.merge), removed: data.removed === true });
    case 'run-tests': {
      if (data.smoke) return ev(fromBranch?.ent, fromBranch?.task, { layers: 'smoke', failures: code === 0 ? 0 : 1 });
      const runs = Array.isArray(data.runs) ? data.runs : [];
      if (!runs.length) return null;
      const layers = runs.map((r) => `${r.layer}${r.quick ? ' --quick' : ''}`).join(', ');
      const failures = runs.reduce((n, r) => n + (Array.isArray(r.failures) ? r.failures.length : 0), 0);
      // The longest layer: a lower bound of the wall time of the run (layers may run in parallel).
      const seconds = Math.round(Math.max(0, ...runs.map((r) => (Number.isFinite(r.seconds) ? r.seconds : 0))));
      // What was tested, for the request to the task's reviewer (`review-task`): the commit the run
      // started on (`dirty` when code was not committed yet), the files given (`affected` when the engine
      // chose them, by `--affected`) and the tests that passed.
      const counts = runs.map((r) => r.passed).filter(Number.isInteger);
      return ev(fromBranch?.ent, fromBranch?.task, {
        layers, failures, ...(seconds > 0 ? { seconds } : {}),
        ...(typeof data.commit === 'string' ? { commit: data.commit, args: args.passthrough ?? [] } : {}),
        ...(args.flags?.affected === true ? { affected: true } : {}),
        ...(data.dirty === true ? { dirty: true } : {}),
        ...(counts.length ? { passed: counts.reduce((a, b) => a + b, 0) } : {}),
      });
    }
    case 'approve-plan':
      return code === 0 ? ev(args._?.[0], null, { replace: args.flags?.replace === true }) : null;
    case 'ci-wait':
      return ev(fromBranch?.ent, fromBranch?.task, { state: data.state ?? '-', waited: Math.round(Number.isFinite(data.waitedSeconds) ? data.waitedSeconds : 0) });
    case 'guard-tests':
      return ev(fromBranch?.ent, fromBranch?.task, {});
    case 'trace': {
      const ent = str(args.flags?.delivery) ?? fromBranch?.ent;
      return ev(ent, fromBranch?.ent === ent ? fromBranch?.task : null, { ca: str(args.flags?.ca) ?? '-' });
    }
    case 'cost': {
      if (args._?.[0] !== 'add') return null;
      const f = args.flags ?? {};
      const note = str(f.note);
      return ev(args._[1], note ? TASK_IN.exec(note)?.[1] : null, { agent: str(f.agent) ?? '-', model: str(f.model) ?? '-', effort: str(f.effort) ?? '-', note: note ?? '', phase: str(f.phase) ?? '-' });
    }
    case 'import-verdict':
    case 'import-pr-verdict':
      return ev(args._?.[0], null, { verdict: data.verdict ?? '-', round: data.round ?? '-', fixes: Array.isArray(data.fixes) ? data.fixes.length : 0 });
    case 'merge-check':
      return ev(args._?.[0], null, { target: data.target ?? str(args.flags?.target) ?? '-', ok: data.ok === true, merged: data.merged === true });
    case 'worktree-remove': {
      const b = deliveryOfBranch(result.messages?.find((m) => m.params?.branch)?.params.branch);
      return b ? ev(b.ent, b.task, { removed: data.removed === true }) : null;
    }
    case 'harness-answer': {
      const out = str(args.flags?.out) ?? '';
      const ent = fromBranch?.ent ?? ENT_IN.exec(out)?.[1];
      return ev(ent, fromBranch?.task ?? TASK_IN.exec(out)?.[1], { outcome: data.outcome ?? '-', agent: str(args.flags?.agent) ?? '-', harness: str(args.flags?.harness) ?? '-' });
    }
    default:
      return null;
  }
}

// Appends one event, only while git ignores the log (as the account ledger does), so it never ends
// up in a commit. Returns { file, rel, local } or null when the log is off or the write failed
// (a sandbox that cannot write outside the task folder): an event is never worth failing a command.
export function recordEvent(root, ent, event, now = new Date()) {
  try {
    const dir = base(root);
    const rel = eventLogRel(ent);
    const r = spawnSync('git', ['check-ignore', '-q', rel], { cwd: dir, stdio: 'ignore' });
    if (r.status !== 0) return null;
    const local = formatLocal(now, personZone(dir));
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ at: now.toISOString(), local: local.text, ...event, ent })}\n`);
    return { file, rel, local: local.text };
  } catch { return null; }
}

// The dispatcher's hook: describes and records the event of a command that just ran.
export function logCommandEvent(name, args, ctx, result) {
  try {
    if (!ctx?.root) return null;
    let branch = null;
    try { branch = currentBranch(ctx.root); } catch { /* detached or no git */ }
    const ev = describeEvent(name, args, { ...ctx, branch }, result);
    if (!ev) return null;
    const { ent, ...rest } = ev;
    return recordEvent(ctx.root, ent, rest, ctx.now ? ctx.now() : new Date());
  } catch { return null; }
}

// The last `limit` events of a delivery, oldest first; broken lines are skipped.
export function readEvents(root, ent, limit = Infinity) {
  const out = readEventFile(eventLogPath(root, ent));
  return Number.isFinite(limit) ? out.slice(-limit) : out;
}

export function readEventFile(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* broken line */ }
  }
  return out;
}

// Last write of the event log, or null: the hook counts it as activity of the run.
export function eventLogMtimeMs(root, ent) {
  try { return statSync(eventLogPath(root, ent)).mtimeMs; } catch { return null; }
}

// Whether the event log of `root` is on (git ignores it).
export function eventLogOn(root, ent) {
  const r = spawnSync('git', ['check-ignore', '-q', eventLogRel(ent)], { cwd: base(root), stdio: 'ignore' });
  return r.status === 0;
}
