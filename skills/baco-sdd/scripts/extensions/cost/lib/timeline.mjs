// The timeline of a delivery, built from the engine's events and the delivery's records: plan
// approval, each task, each review verdict, fix waves, batteries, CI waits, merge and publication.
// Deterministic and local. Overlapping intervals count once; what no event covers is reported as
// unknown time, never filled in.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatLocal, personZone, readEventFile, readEvents, wallTime, zoneLine } from '../../../core/lib/events.mjs';
import { git, isAncestor, refExists, tagTarget } from '../../../core/lib/git.mjs';
import { taskId } from './metrics.mjs';
import { t } from '../../../core/lib/messages.mjs';

export const TIMELINE_FILE = 'linha-do-tempo.md';
const GAP_MIN_MS = 10 * 60 * 1000;
const key = (e) => `${e.at}|${e.kind}|${e.task ?? ''}`;
const when = (e) => Date.parse(e.at);

// Live events first (they have the full detail); the sanitized `eventos.jsonl` of the delivery folder
// adds what the live log no longer has (a delivery whose branch was cleaned up).
export function timelineEvents(root, ent, dir) {
  const live = readEvents(root, ent).filter((e) => e?.ent === ent);
  const seen = new Set(live.map(key));
  const kept = readEventFile(join(dir, 'eventos.jsonl')).filter((e) => e?.ent === ent && !seen.has(key(e)));
  return [...live, ...kept].filter((e) => Number.isFinite(when(e))).sort((a, b) => when(a) - when(b));
}

// `**Data:** 2026-12-08 11:10 ...` of aprovacao-plano.md, read in the person's zone; null when absent.
function planApprovalTime(root, dir) {
  const file = join(dir, 'aprovacao-plano.md');
  if (!existsSync(file)) return null;
  const m = /^- \*\*Data:\*\*\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/m.exec(readFileSync(file, 'utf8'));
  if (!m) return null;
  const v = wallTime(personZone(root), +m[1], +m[2], +m[3], +m[4], +m[5]);
  return Number.isNaN(v) ? null : v;
}

// The first commit of the main line of `dest` that holds `tip`: { sha, at }, or null. Holding it is
// monotonic along that line, so it is found by halving.
function arrival(root, tip, dest) {
  if (!isAncestor(tip, dest, root)) return null;
  const line = git(['log', '--first-parent', '--format=%H %ct', dest], root).split('\n').map((l) => l.split(' '));
  let low = 0, high = line.length - 1; // newest first: line[low] holds the tip
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (isAncestor(tip, line[mid][0], root)) low = mid; else high = mid - 1;
  }
  return { sha: line[low][0], at: Number(line[low][1]) * 1000 };
}

// When the delivery reached the integration or main branch according to git, for a junction no
// merge-check recorded (a script of the project made it): { at, target }, or null without proof (a
// squash leaves none). The delivery tag marks what was delivered, so it is proof wherever it sits;
// a branch tip on the main line itself may just be a branch with no commit of its own.
function gitJunction(root, ent, config) {
  const { integration = null, main = null } = config?.branches ?? {};
  const tag = tagTarget(`entrega/${ent}`, root);
  const tips = [
    ...(tag ? [{ tip: tag, tagged: true }] : []),
    ...[`baco/${ent}`, `origin/baco/${ent}`].filter((r) => refExists(r, root)).map((tip) => ({ tip, tagged: false })),
  ];
  for (const target of [integration, main].filter(Boolean)) {
    for (const { tip, tagged } of tips) {
      const found = [target, `origin/${target}`].filter((r) => refExists(r, root))
        .map((dest) => arrival(root, tip, dest))
        .filter((a) => a && (tagged || a.sha !== git(['rev-parse', `${tip}^{commit}`], root)));
      if (found.length) return { at: Math.min(...found.map((a) => a.at)), target };
    }
  }
  return null;
}

// When the person answered, from the `AAAA-MM-DD HH:MM | ...` lines of `Instruções da pessoa`: by the
// offset after the hour when there is one, else in their zone. A line without the hour does not count.
function answerTimes(root, dir) {
  const file = join(dir, 'progresso.md');
  if (!existsSync(file)) return [];
  const section = readFileSync(file, 'utf8').split(/^## +/m).find((s) => /^Instruções da pessoa\s*$/m.test(s.split('\n')[0]));
  const zone = personZone(root);
  return [...(section ?? '').matchAll(/^\s*[-*]\s+`?(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?:\s*\(?([+-]\d{2}:\d{2})\)?)?`?\s*\|/gm)]
    .map(([, day, hour, offset]) => (offset ? Date.parse(`${day}T${hour}:00${offset}`) : wallTime(zone, ...day.split('-').map(Number), ...hour.split(':').map(Number))))
    .filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
}

const role = (e) => String(e.detail?.agent ?? '').toLowerCase().replace(/^baco[:-]/, '').replace(/_/g, '-');

// Union length of [start, end] intervals, and the gaps between them inside [from, to].
export function unionOf(intervals) {
  const sorted = intervals.filter((i) => i.end >= i.start).sort((a, b) => a.start - b.start);
  const out = [];
  for (const i of sorted) {
    const last = out.at(-1);
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}
const length = (list) => list.reduce((a, i) => a + (i.end - i.start), 0);

export function buildTimeline({ root, config, ent, dir }) {
  const events = timelineEvents(root, ent, dir);
  const items = [];
  const add = (type, at, extra = {}) => items.push({ type, at, end: extra.end ?? at, task: extra.task ?? null, detail: extra.detail ?? {} });

  const approval = events.find((e) => e.kind === 'approve-plan');
  const approvedAt = approval ? when(approval) : planApprovalTime(root, dir);
  if (approvedAt !== null) add('approval', approvedAt);

  // Tasks: observed interval, from the first to the last event that names the task.
  const byTask = new Map();
  for (const e of events) {
    if (!taskId.test(e.task ?? '')) continue;
    if (!byTask.has(e.task)) byTask.set(e.task, []);
    byTask.get(e.task).push(when(e));
  }
  for (const [task, times] of byTask) add('task', Math.min(...times), { end: Math.max(...times), task });

  const integration = config?.branches?.integration ?? null;
  const main = config?.branches?.main ?? null;
  const verdicts = [];
  for (const e of events) {
    const at = when(e), d = e.detail ?? {};
    if (e.kind === 'review') add('review_task', at, { task: e.task, detail: { round: d.round } });
    else if (['harness-answer', 'cost'].includes(e.kind) && /task-reviewer/.test(role(e))) add('review_task', at, { task: e.task, detail: { outcome: d.outcome } });
    else if (['harness-answer', 'cost'].includes(e.kind) && /final-reviewer/.test(role(e))) add('review_final', at, { detail: { outcome: d.outcome } });
    else if (e.kind === 'import-verdict' || e.kind === 'import-pr-verdict') {
      const round = Number.isFinite(d.round) ? d.round : null;
      add(round !== null && round > 1 ? 'review_conference' : 'review_external', at, { detail: { verdict: d.verdict, round, fixes: d.fixes ?? 0, pr: e.kind === 'import-pr-verdict' } });
      verdicts.push({ at, verdict: d.verdict, fixes: d.fixes ?? 0 });
    } else if (e.kind === 'run-tests' && !e.task) {
      const seconds = Number.isFinite(d.seconds) ? d.seconds : 0;
      add('battery', at, { end: at, detail: { layers: d.layers, failures: d.failures, seconds } });
      items.at(-1).start = at - seconds * 1000;
    } else if (e.kind === 'ci-wait') {
      const waited = Number.isFinite(d.waited) ? d.waited : 0;
      add('ci', at, { detail: { state: d.state, waited } });
      items.at(-1).start = at - waited * 1000;
    } else if (e.kind === 'merge-check' && d.merged === true) {
      add(d.target && d.target === main && main !== integration ? 'publish' : 'merge', at, { detail: { target: d.target } });
    }
  }
  // A fix wave opens with a verdict that asked for fixes and closes with the next verdict (the check).
  verdicts.forEach((v, i) => {
    if (v.fixes > 0) add('fix_wave', v.at, { end: verdicts[i + 1]?.at ?? v.at, detail: { fixes: v.fixes, closed: Boolean(verdicts[i + 1]) } });
  });
  if (!items.some((i) => i.type === 'merge' || i.type === 'publish')) {
    let junction = null;
    try { junction = gitJunction(root, ent, config); } catch { /* no git here: nothing to prove it */ }
    if (junction && !(junction.at < approvedAt)) {
      add(junction.target === main && main !== integration ? 'publish' : 'merge', junction.at, { detail: { target: junction.target } });
    }
  }
  for (const it of items) it.start ??= it.at;
  // `cost add` and `harness-answer` both record the same review: keep the first of the pair.
  const kept = [];
  for (const it of items) {
    const twin = ['review_task', 'review_final'].includes(it.type)
      && kept.some((k) => k.type === it.type && k.task === it.task && Math.abs(k.at - it.at) < 10 * 60 * 1000);
    if (!twin) kept.push(it);
  }
  items.length = 0;
  items.push(...kept);
  items.sort((a, b) => a.start - b.start || a.at - b.at);

  const times = items.flatMap((i) => [i.start, i.end]);
  const first = times.length ? Math.min(...times) : null;
  const last = times.length ? Math.max(...times) : null;
  // Time some event of work covers (tasks, fix waves, batteries, CI waits), each overlap counted once.
  const covered = unionOf(items.filter((i) => ['task', 'fix_wave', 'battery', 'ci'].includes(i.type)).map((i) => ({ start: i.start, end: i.end })));
  // Waiting for the person: a stretch with no event that ends with a recorded answer of theirs. It
  // starts where the last thing before the answer ended and never overlaps covered work.
  const marks = [...events.map(when), ...items.map((i) => i.at), ...covered.map((c) => c.end)];
  const waits = [];
  for (const answer of first === null ? [] : answerTimes(root, dir)) {
    if (answer <= first || answer > last || covered.some((c) => c.start < answer && answer <= c.end)) continue;
    const start = marks.reduce((m, x) => (x < answer && x > m ? x : m), first);
    waits.push({ start, end: answer });
  }
  const waitingMs = length(unionOf(waits));
  const gaps = [];
  if (first !== null) {
    let cursor = first;
    for (const c of unionOf([...covered, ...waits])) { if (c.start - cursor >= GAP_MIN_MS) gaps.push({ start: cursor, end: c.start }); cursor = Math.max(cursor, c.end); }
    if (last - cursor >= GAP_MIN_MS) gaps.push({ start: cursor, end: last });
  }
  const planned = items.filter((i) => i.type === 'task' && /^T-/.test(i.task));
  const lastPlanned = planned.length ? Math.max(...planned.map((i) => i.end)) : null;
  const finals = verdicts.filter((v) => v.verdict === 'aprovado');
  const finalApproval = finals.length ? finals.at(-1).at : null;
  const firstMerge = items.find((i) => i.type === 'merge' || i.type === 'publish');
  const regression = unionOf(items.filter((i) => i.type === 'battery' || i.type === 'ci').map((i) => ({ start: i.start, end: i.end })));
  const diff = (a, b) => (a !== null && b !== null && b >= a ? b - a : null);
  const indicators = {
    approvalToLastTask: diff(approvedAt, lastPlanned),
    lastTaskToFinalApproval: diff(lastPlanned, finalApproval),
    regressionAndCi: regression.length ? length(regression) : null,
    approvalToMerge: diff(approvedAt, firstMerge?.at ?? null),
    waitingPerson: waits.length ? waitingMs : null,
  };
  return {
    ent, events: events.length, items, first, last,
    span: first === null ? null : last - first, coveredMs: length(covered),
    unknownMs: first === null ? null : Math.max(0, last - first - length(covered) - waitingMs),
    gaps: gaps.sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, 5), indicators,
  };
}

// Builds the timeline and, with `write`, saves `linha-do-tempo.md` in the delivery folder. Returns
// { timeline, file }; `file` is null when nothing was written (no events and no approval to show,
// or write off). A write error is thrown to the caller.
export function produceTimeline({ root, config, lang = 'pt-BR', ent, dir, write = false }) {
  const timeline = buildTimeline({ root, config, ent, dir });
  if (!write || !timeline.items.length) return { timeline, file: null };
  const file = join(dir, TIMELINE_FILE);
  writeFileSync(file, renderTimeline(timeline, { root, lang, events: timelineEvents(root, ent, dir) }));
  return { timeline, file };
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) return '-';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

const cell = (v) => String(v ?? '-').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

// The Markdown file: summary indicators, the milestones, the gaps and the consolidated events.
export function renderTimeline(tl, { root, lang = 'pt-BR', events = [] }) {
  const zone = personZone(root);
  const stamp = (v) => (v === null || v === undefined ? '-' : formatLocal(new Date(v), zone).stamp);
  const L = (k, p) => t(lang, `timeline.${k}`, p);
  const text = (i) => {
    const d = i.detail;
    switch (i.type) {
      case 'review_task': return L('t.review_task', { round: d.round ?? '-', outcome: d.outcome ?? '-' });
      case 'review_final': return L('t.review_final', { outcome: d.outcome ?? '-' });
      case 'review_external': return L('t.review_external', { verdict: d.verdict ?? '-', round: d.round ?? '-', pr: d.pr ? 'PR' : '' });
      case 'review_conference': return L('t.review_conference', { verdict: d.verdict ?? '-', round: d.round ?? '-' });
      case 'fix_wave': return L(d.closed ? 't.fix_wave' : 't.fix_wave_open', { fixes: d.fixes });
      case 'battery': return L('t.battery', { layers: d.layers ?? '-', failures: d.failures ?? 0 });
      case 'ci': return L('t.ci', { state: d.state ?? '-' });
      case 'merge': case 'publish': return L(`t.${i.type}`, { target: d.target ?? '-' });
      default: return L(`t.${i.type}`, {});
    }
  };
  const out = [
    `# ${L('title', { ent: tl.ent })}`, '',
    L('intro'), '',
    zoneLine(root, lang, new Date(tl.last ?? Date.now())), '',
    `## ${L('indicators')}`, '',
    `| ${L('col.indicator')} | ${L('col.value')} |`, '|---|---|',
    `| ${L('i.approvalToLastTask')} | ${formatDuration(tl.indicators.approvalToLastTask)} |`,
    `| ${L('i.lastTaskToFinalApproval')} | ${formatDuration(tl.indicators.lastTaskToFinalApproval)} |`,
    `| ${L('i.regressionAndCi')} | ${formatDuration(tl.indicators.regressionAndCi)} |`,
    `| ${L('i.approvalToMerge')} | ${formatDuration(tl.indicators.approvalToMerge)} |`,
    `| ${L('i.span')} | ${formatDuration(tl.span)} |`,
    `| ${L('i.covered')} | ${formatDuration(tl.coveredMs)} |`,
    `| ${L('i.waitingPerson')} | ${formatDuration(tl.indicators.waitingPerson)} |`,
    `| ${L('i.unknown')} | ${formatDuration(tl.unknownMs)} |`,
    '', `## ${L('milestones')}`, '',
    `| ${L('col.start')} | ${L('col.end')} | ${L('col.duration')} | ${L('col.event')} | ${L('col.task')} |`, '|---|---|---|---|---|',
    ...tl.items.map((i) => `| ${stamp(i.start)} | ${i.end !== i.start ? stamp(i.end) : '-'} | ${i.end !== i.start ? formatDuration(i.end - i.start) : '-'} | ${cell(text(i))} | ${cell(i.task)} |`),
  ];
  if (tl.gaps.length) {
    out.push('', `## ${L('gaps')}`, '', `| ${L('col.start')} | ${L('col.end')} | ${L('col.duration')} |`, '|---|---|---|',
      ...tl.gaps.map((g) => `| ${stamp(g.start)} | ${stamp(g.end)} | ${formatDuration(g.end - g.start)} |`));
  }
  if (events.length) {
    out.push('', `## ${L('events')}`, '', `| ${L('col.start')} | ${L('col.kind')} | ${L('col.task')} | ${L('col.detail')} |`, '|---|---|---|---|',
      ...events.map((e) => {
        const d = e.detail ?? {};
        // Only the fields that are numbers, flags or role names: free text (cost notes) stays out.
        const detail = ['agent', 'outcome', 'verdict', 'round', 'fixes', 'failures', 'seconds', 'waited', 'state', 'target', 'merged', 'layers', 'phase']
          .filter((k) => d[k] !== undefined && d[k] !== '-').map((k) => `${k}=${d[k]}`).join(' ');
        return `| ${stamp(when(e))} | ${cell(e.kind)} | ${cell(e.task)} | ${cell(detail)} |`;
      }));
  }
  out.push('', L('note'), '');
  return out.join('\n');
}
