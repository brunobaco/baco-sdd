import { existsSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { deliveryDir, ENT_ID } from '../lib/delivery.mjs';
import { fold, headings, readText, tables } from '../lib/markdown.mjs';
import { mainCheckout, refExists } from '../lib/git.mjs';
import { t } from '../lib/messages.mjs';
import { eventLogOn, eventLogRel, formatLocal, personZone, readEvents, zoneWarning } from '../lib/events.mjs';
import { gitMergedTasks, readProgress } from './board.mjs';
import { waitingState } from './merge-check.mjs';
import { openItems } from './acceptance-report.mjs';
import { activeCalls, localFinish } from '../lib/activity.mjs';

export const usage = 'baco progress <ENT-NNN> [--events <n>] [--json] [--cwd <dir>]';

const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });
const TASK_FILE = /^([A-Z]+-\d+)\.md$/;
const DONE = /^FEITO(_COM_RESSALVAS)?(?![A-Z_])/;
const clean = (s) => String(s ?? '').replace(/[`*]/g, '').trim();
const isPlaceholder = (s) => !s || s.startsWith('<');

// The labelled lines of `## Retomada` (`- **Label:** value`), by folded label.
export function retomadaFields(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const hs = headings(md);
  const i = hs.findIndex((h) => fold(h.title).trim().startsWith('retomada'));
  const out = {};
  if (i < 0) return out;
  const end = hs.slice(i + 1).find((h) => h.level <= hs[i].level)?.line ?? lines.length + 1;
  for (let n = hs[i].line; n < end - 1; n++) {
    const m = /^\s*[-*]\s*\*\*\s*([^*:]+?)\s*:?\s*\*\*\s*:?\s*(.*)$/.exec(lines[n]);
    if (!m) continue;
    const label = fold(m[1]).replace(/:$/, '').trim();
    const value = clean(m[2]);
    if (!(label in out)) out[label] = isPlaceholder(value) ? null : value;
  }
  return out;
}

// `Tarefas em andamento`: the step and the review count as written, by task.
function taskRows(md) {
  const hs = headings(md);
  const i = hs.findIndex((h) => fold(h.title).trim().startsWith('tarefas em andamento'));
  const rows = new Map();
  if (i < 0) return rows;
  const end = hs.slice(i + 1).find((h) => h.level <= hs[i].level)?.line ?? Infinity;
  for (const tb of tables(md)) {
    if (tb.line <= hs[i].line || tb.line >= end) continue;
    const col = (name) => tb.headers.findIndex((h) => fold(h).trim().startsWith(name));
    const c = { id: col('tarefa'), step: col('etapa'), reviews: col('revis') };
    if (c.id < 0) continue;
    for (const r of tb.rows) {
      const id = clean(r.cells[c.id]);
      if (!/^[A-Z]+-\d+$/.test(id)) continue;
      rows.set(id, { step: c.step >= 0 ? clean(r.cells[c.step]) : '', reviews: c.reviews >= 0 ? clean(r.cells[c.reviews]) : '' });
    }
    break;
  }
  return rows;
}

// Review reports committed on the task branch (`revisao/<TASK>-revisao-NN.md`): the live count, even
// when the table was not updated since the last review.
function reviewsOnBranch(root, branch, revRel, id) {
  const r = spawnSync('git', ['ls-tree', '--name-only', `refs/heads/${branch}`, '--', `${revRel}/`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status !== 0) return 0;
  const re = new RegExp(`(^|/)${id}-revisao-\\d+\\.md$`);
  return r.stdout.split('\n').filter((l) => re.test(l.trim())).length;
}

// Where the delivery is, in a few lines: the Retomada's situation and next step, tasks merged, in
// progress and not started (files, progresso.md and git), what waits for the person, open items,
// the last engine events and the time now in the person's zone. Read-only. It reads the main
// checkout's progresso.md even from a task folder, whose copy is behind.
export async function run(args, ctx) {
  const entId = args._[0];
  if (!entId || args._.length > 1 || !ENT_ID.test(entId)) return usageError();
  let limit = 5;
  if (args.flags.events !== undefined) {
    if (typeof args.flags.events !== 'string' || !/^\d+$/.test(args.flags.events)) return usageError();
    limit = Number(args.flags.events);
  }
  const root = mainCheckout(ctx.root) ?? ctx.root;
  const dir = deliveryDir(root, ctx.config, entId); // not found -> 65 in the dispatcher
  const progressPath = join(dir, 'progresso.md');
  const md = existsSync(progressPath) ? readText(progressPath) : '';
  const fields = retomadaFields(md);

  const taskDir = join(dir, 'tarefas');
  const ids = (existsSync(taskDir) ? readdirSync(taskDir) : []).map((n) => TASK_FILE.exec(n)?.[1]).filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const { registro } = readProgress(md);
  const rows = taskRows(md);
  for (const id of [...rows.keys(), ...registro.keys()]) if (!ids.includes(id)) ids.push(id);
  const gitMerged = gitMergedTasks(root, entId, ids);
  const revRel = relative(root, join(dir, 'revisao')).split(sep).join('/');
  const done = [];
  const inProgress = [];
  const pending = [];
  for (const id of ids) {
    const branch = `baco/${entId}-${id}`;
    const hasBranch = refExists(`refs/heads/${branch}`, root);
    if (gitMerged.has(id) || (DONE.test(registro.get(id) ?? '') && !rows.has(id))) { done.push(id); continue; }
    if (!rows.has(id) && !hasBranch && !registro.has(id)) { pending.push(id); continue; }
    const row = rows.get(id);
    const step = row ? [row.step, row.reviews ? `(${row.reviews})` : ''].filter(Boolean).join(' ') : (registro.get(id) ?? '-');
    inProgress.push({ id, step: step || '-', reviewsOnBranch: hasBranch ? reviewsOnBranch(root, branch, revRel, id) : 0, branch: hasBranch ? branch : null });
  }

  const waiting = waitingState(md);
  const open = openItems(md).length;
  const on = eventLogOn(root, entId);
  const events = readEvents(root, entId, limit);
  const now = formatLocal(ctx.now ? ctx.now() : new Date(), personZone(root)).text;
  const data = {
    delivery: entId,
    situation: localFinish(root, entId, progressPath) ? 'fim' : fields.situacao ?? null,
    activeCalls: activeCalls(root, entId, Date.now(), ctx.includeCallTasks === true),
    updatedAt: fields['atualizado em'] ?? null,
    nextStep: fields['proximo passo'] ?? null,
    owner: fields['dono da execucao'] ?? null,
    now,
    tasks: { done, inProgress, pending },
    waiting: waiting.readable ? { readable: true, items: waiting.items, blocking: waiting.blocking } : { readable: false, items: [], blocking: [] },
    openItems: open,
    eventLog: { on, file: eventLogRel(entId) },
    events,
  };

  const last = events.at(-1);
  const messages = [
    { key: 'progress.head', params: { id: entId, situation: data.situation ?? '-', updated: data.updatedAt ?? '-', last: last ? `${String(last.local ?? '').slice(0, 16)} (${last.kind})` : '-' } },
    { key: data.owner ? 'progress.now_owner' : 'progress.now', params: { now, owner: data.owner } },
    { key: 'progress.tasks', params: { total: ids.length, done: done.length, doing: inProgress.length, pending: pending.length } },
  ];
  if (done.length) messages.push({ key: 'progress.done_list', params: { ids: done.join(', ') } });
  for (const x of inProgress) messages.push({ key: 'progress.doing_item', params: { id: x.id, step: x.step, reviews: x.reviewsOnBranch } });
  if (pending.length) messages.push({ key: 'progress.pending_list', params: { ids: pending.join(', ') } });
  if (!waiting.readable) messages.push({ key: 'progress.waiting_unreadable' });
  else if (waiting.items.length) messages.push({ key: 'progress.waiting', params: { n: waiting.items.length, items: waiting.items.join('; ') } });
  else messages.push({ key: 'progress.waiting_none' });
  messages.push({ key: 'progress.open_items', params: { n: open } });
  if (data.nextStep) messages.push({ key: 'progress.next', params: { next: data.nextStep } });
  if (!on) messages.push({ key: 'progress.events_off', params: { file: eventLogRel(entId) } });
  else if (!events.length) messages.push({ key: 'progress.events_none' });
  else {
    messages.push({ key: 'progress.events_head', params: { n: events.length } });
    for (const e of events) {
      const text = t(ctx.lang, `event.${e.kind}`, { ...(e.detail ?? {}), code: e.code });
      messages.push({ key: 'progress.event_item', params: { time: String(e.local ?? '').slice(0, 16), task: e.task ? `${e.task} ` : '', text } });
    }
  }
  messages.push(...zoneWarning(root));
  return { code: 0, data, messages };
}
