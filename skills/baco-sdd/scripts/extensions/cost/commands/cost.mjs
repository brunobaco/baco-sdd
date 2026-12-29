import { join, relative } from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { deliveryDir, ENT_ID } from '../../../core/lib/delivery.mjs';
import { readState } from '../../../core/lib/state.mjs';
import { tables, fold } from '../../../core/lib/markdown.mjs';
import { formatLocal, personZone, readEvents, wallTime, withZoneLine, zoneLine, zoneWarning } from '../../../core/lib/events.mjs';
import { addMetric, deliveryMetrics, pairMetrics, snapshot, taskId } from '../lib/metrics.mjs';
import { git, mainCheckout, worktrees } from '../../../core/lib/git.mjs';
import { antigravityDataDir, claudeHome, codexSessionsDir, encodeProjectDir, measureUsage, opencodeDbPath, parentSessions, totals, TOOL_LEDGER } from '../lib/usage.mjs';
import { TYPES } from '../lib/conductor-types.mjs';
import { recordedConversations } from '../lib/stages.mjs';
import { accountSources, readRoleCalls, uniqueDirs } from '../../../ops/lib/rolecalls.mjs';
import { compareEffective } from '../lib/effective.mjs';
import { formatDuration, produceTimeline } from '../lib/timeline.mjs';
import { t } from '../../../core/lib/messages.mjs';

export const usage = 'baco cost add <ENT-NNN> --phase <n> --agent <name> --model <m> --effort <e> --note <texto> [--harness <h>] [--turns n] [--tokens n] [--seconds n] | baco cost summary | baco cost summary <ENT-NNN> | baco cost summary --project | baco cost measure [<ENT-NNN>] [--since <AAAA-MM-DD HH:MM>] [--until <AAAA-MM-DD HH:MM>] [--session <id>]... [--claude-dir <dir>]... [--codex-dir <dir>]... [--no-codex] [--antigravity-dir <dir> | --no-antigravity] [--opencode-db <arquivo> | --no-opencode] [--conductor-harness <claude-code|codex|antigravity> | --conductor-session <harness:id>...] [--write [--label <etapa>]] [--json] | baco cost history [--json] | baco cost timeline <ENT-NNN> [--write] [--json] | baco cost review <ENT-NNN> --task <id> --round <n> --implementer <harness:model:effort> --reviewer <harness:model:effort> --accepted <n> --rejected <n> [--code <n>] [--tests <n>] [--both <n>] [--risk mecanica|padrao|arriscada] [--complexity low|medium|high] | baco cost environment <ENT-NNN> --kind quota|login|network|sandbox|dependency|timeout|other [--task <id>] | baco cost snapshot <ENT-NNN> [--cwd <dir>]';

const DASH = '—';
const HARNESS_NAME = { 'claude-code': 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };
const HEADERS = ['Data/hora', 'Fase', 'Agente', 'Modelo', 'Esforço', 'Turnos', 'Tokens', 'Segundos', 'Nota', 'Harness'];
const MEASURED_SECTION = '## Medido nas transcrições';
const MEASURED_HEADERS = ['Etapa', 'Janela', 'Harness', 'Modelo', 'Quem', 'Respostas', 'Entrada', 'Cache lido', 'Cache gravado', 'Saída', 'Total', 'Maior contexto'];
const PROJECT_FILE = 'custo-projeto.md';
const NUMERIC = ['responses', 'input', 'cacheRead', 'cacheWrite', 'output', 'total'];

const esc = (v) => String(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
const pad = (n) => String(n).padStart(2, '0');
export const formatTimestamp = (d, zone = null) => formatLocal(d, zone).stamp;
const num = (v) => (v === undefined || v === null || v === '' || v === DASH ? DASH : String(v));

const ledgerHead = () => [`| ${HEADERS.join(' | ')} |`, `|${HEADERS.map(() => '---').join('|')}|`];

// Creates the ledger when md is null; otherwise adds one row at the end of the ledger table,
// keeping every other byte untouched (a measured section below the table stays below it).
// A ledger written before the Harness column keeps its 9 cells: the harness goes into the note.
export function appendCost(md, entry) {
  const harness = entry.harness ?? null;
  const fresh = md === null || md === undefined;
  const table = fresh ? null : costTable(md);
  const withColumn = !table || harnessColumn(md) >= 0;
  const note = !withColumn && harness ? [`harness: ${harness}`, entry.note].filter(Boolean).join('; ') : entry.note ?? '';
  const cells = [
    entry.timestamp ?? formatTimestamp(new Date()), entry.phase, entry.agent, entry.model, entry.effort,
    num(entry.turns), num(entry.tokens), num(entry.seconds), note,
    ...(withColumn ? [harness ?? DASH] : []),
  ];
  const row = `| ${cells.map((c, i) => (i >= 5 && i <= 7 ? c : esc(c))).join(' | ')} |`;
  if (fresh) return [`# Custo | ${entry.ent}`, '', ...ledgerHead(), row, ''].join('\n');
  if (!table) return md.replace(/\n*$/, '\n') + ['', ...ledgerHead(), row, ''].join('\n');
  const lines = md.split('\n');
  const last = table.rows.length ? table.rows.at(-1).line : table.line + 1; // 1-based line of the table's end
  if (lines.slice(last).every((l) => !l.trim())) return md.replace(/\n*$/, '\n') + row + '\n';
  lines.splice(last, 0, row);
  return lines.join('\n');
}

// --- Measured usage (`cost measure`): a section of its own, one row per stage, harness, model and
// who (`condutor` or the agent type). Measuring a stage again replaces that stage's rows.

const measuredTable = (md) => tables(md).find((tb) => fold(tb.headers[0] ?? '') === 'etapa' && tb.headers.some((h) => fold(h) === 'total'));

export function writeMeasured(md, { label, window, rows }) {
  const cells = (r) => [label, window, r.harness, r.model, r.who, ...NUMERIC.map((k) => r[k]), r.maxContext ?? DASH];
  const newRows = rows.map((r) => `| ${cells(r).map(esc).join(' | ')} |`);
  const table = measuredTable(md);
  if (!table) {
    return md.replace(/\n*$/, '\n') + ['', MEASURED_SECTION, '', `| ${MEASURED_HEADERS.join(' | ')} |`, `|${MEASURED_HEADERS.map(() => '---').join('|')}|`, ...newRows, ''].join('\n');
  }
  const lines = md.split('\n');
  const last = table.rows.length ? table.rows.at(-1).line : table.line + 1;
  const kept = table.rows.filter((r) => fold(r.cells[0] ?? '') !== fold(label)).map((r) => lines[r.line - 1]);
  return [...lines.slice(0, table.line + 1), ...kept, ...newRows, ...lines.slice(last)].join('\n');
}

// Two more sections written by `cost measure --write`, each a table of its own whose first column is
// the stage: the conductor's responses by type and phase, and the model and effort really used by
// the roles next to the planned ones. Measuring a stage again replaces that stage's rows.
const STAGE_TABLES = {
  types: {
    title: '## Respostas do condutor por tipo', headers: ['Etapa', 'Fase', 'Tipo', 'Respostas', 'Tokens'],
    test: (tb) => fold(tb.headers[0] ?? '') === 'etapa' && fold(tb.headers[1] ?? '') === 'fase' && fold(tb.headers[2] ?? '') === 'tipo',
  },
  effective: {
    title: '## Modelo e esforço efetivos', headers: ['Etapa', 'Harness', 'Papel', 'Modelo', 'Esforço', 'Planejado', 'Situação', 'Respostas', 'Tokens'],
    test: (tb) => fold(tb.headers[0] ?? '') === 'etapa' && fold(tb.headers[2] ?? '') === 'papel' && fold(tb.headers[6] ?? '') === 'situacao',
  },
  // Spend of other stages in the same period. Its first column is not `Etapa`, so no reader of the
  // measured section can take it for part of the total.
  outside: {
    title: `## ${t('pt-BR', 'cost.outside_title')}`, headers: ['Fora da etapa', 'Harness', 'Quem', 'Respostas', 'Tokens'],
    test: (tb) => fold(tb.headers[0] ?? '') === 'fora da etapa',
  },
};

export function writeStageTable(md, kind, { label, rows }) {
  const spec = STAGE_TABLES[kind];
  const table = tables(md).find(spec.test);
  const newRows = rows.map((r) => `| ${[label, ...r].map(esc).join(' | ')} |`);
  if (!table) {
    if (!newRows.length) return md;
    return md.replace(/\n*$/, '\n') + ['', spec.title, '', `| ${spec.headers.join(' | ')} |`, `|${spec.headers.map(() => '---').join('|')}|`, ...newRows, ''].join('\n');
  }
  const lines = md.split('\n');
  const last = table.rows.length ? table.rows.at(-1).line : table.line + 1;
  const kept = table.rows.filter((r) => fold(r.cells[0] ?? '') !== fold(label)).map((r) => lines[r.line - 1]);
  return [...lines.slice(0, table.line + 1), ...kept, ...newRows, ...lines.slice(last)].join('\n');
}

// Totals of the measured section, or null when the file has none.
export function summarizeMeasured(md) {
  const rows = measuredRows(md);
  return rows ? summarizeRows(rows) : null;
}

function measuredRows(md) {
  const table = measuredTable(md);
  if (!table) return null;
  return table.rows.map(({ cells }) => {
    const [label, , harness, model, who] = cells;
    const r = { label, harness, model, who };
    NUMERIC.forEach((k, i) => { r[k] = toInt((cells[5 + i] ?? '').trim()); });
    const ctx = (cells[11] ?? '').trim();
    r.maxContext = /^\d+$/.test(ctx) ? Number(ctx) : null;
    return r;
  });
}

function summarizeRows(rows, keyOf = (r) => r.label) {
  const byLabel = {};
  for (const r of rows) (byLabel[keyOf(r)] ??= []).push(r);
  return {
    ...totals(rows),
    byLabel: Object.fromEntries(Object.entries(byLabel).map(([k, list]) => {
      const s = totals(list);
      return [k, { ...s.total, conductor: s.conductor.total, maxContext: s.conductor.maxContext }];
    })),
  };
}

// The whole project: the stages outside the deliveries (custo-projeto.md, one source per stage) and
// each delivery's measured section (one source per delivery), summed. Nothing measured yet: exit 1.
function projectTotal(ctx) {
  const docs = join(ctx.root, ctx.config?.docs_root ?? 'docs');
  const rows = [];
  const projectFile = join(docs, PROJECT_FILE);
  if (existsSync(projectFile)) rows.push(...(measuredRows(readFileSync(projectFile, 'utf8')) ?? []).map((r) => ({ ...r, source: r.label })));
  let names = [];
  try { names = readdirSync(join(docs, 'entregas'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { /* none */ }
  for (const name of names) {
    const ent = /^(ENT-\d+)/.exec(name)?.[1];
    const file = join(docs, 'entregas', name, 'custo.md');
    if (!ent || !existsSync(file)) continue;
    rows.push(...(measuredRows(readFileSync(file, 'utf8')) ?? []).map((r) => ({ ...r, source: ent })));
  }
  if (!rows.length) return { code: 1, data: { measured: null, bySource: {} }, messages: [{ key: 'cost.nothing_measured' }] };
  const s = summarizeRows(rows, (r) => r.source);
  const bySource = s.byLabel;
  delete s.byLabel;
  const messages = [{ key: 'cost.all_title' }];
  for (const [k, a] of Object.entries(bySource)) messages.push({ key: 'cost.project_row', params: { label: k, ...a } });
  messages.push({ key: 'cost.measure_total', params: totalsParams(s) });
  return { code: 0, data: { measured: s, bySource }, messages };
}

// --- History (`cost history`): one row per delivery with a measured section, for the planner's
// estimate. A measured row is classified by its `Quem` (a `baco:` prefix dropped, `_` read as `-`):
// `condutor`; implementers (`implementer*`, `backend`, `frontend`); reviewers (`task-reviewer`,
// `final-reviewer`, `pr-reviewer`, `simplifier`, also a harness call recorded with one of those roles
// by `harness-answer --agent`); everything else is `others` (planner, auditors, `exec` and `avulsa`
// sessions, whose role cannot be told).
const REVIEWER_ROLES = ['task-reviewer', 'final-reviewer', 'pr-reviewer', 'simplifier'];
export function costGroupOf(who) {
  const w = fold(String(who ?? '')).trim().replace(/^baco[:-]/, '').replace(/_/g, '-');
  if (w === 'condutor') return 'conductor';
  if (w.startsWith('implementer') || w === 'backend' || w === 'frontend') return 'implementers';
  if (REVIEWER_ROLES.some((r) => w === r || w.startsWith(`${r}-`))) return 'reviewers';
  return 'others';
}

// Reports and explicit outcome events share the same key, regardless of round padding.
export function deliveryCounts(dir, rounds = new Set()) {
  const names = (sub) => {
    try { return readdirSync(join(dir, sub), { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name); }
    catch { return []; }
  };
  const tasks = [...new Set(names('tarefas').map((n) => n.replace(/\.md$/i, '')).filter((id) => taskId.test(id)))];
  const count = (prefix) => tasks.filter((n) => n.startsWith(`${prefix}-`)).length;
  const reviews = names('revisao');
  for (const file of reviews) {
    const name = fold(file);
    const match = /^([a-z]+-\d+)-(?:revisao|rev|review)-?(\d+)\.md$/.exec(name)
      ?? /^(?:revisao|rev|review)-([a-z]+-\d+)-(\d+)\.md$/.exec(name);
    if (!match) continue;
    const id = match[1].toUpperCase(), round = Number(match[2]);
    if (taskId.test(id) && Number.isSafeInteger(round) && round > 0) rounds.add(`${id}:${round}`);
  }
  const finals = new Set(reviews.map((n) => /^revisao-final-(\d+)(?:-[^.]+)?\.md$/i.exec(n)?.[1]).filter(Boolean).map(Number));
  return {
    tasks: count('T'), int: count('INT'), fix: count('FIX'), ci: count('CI'),
    taskReviews: rounds.size,
    finalRounds: finals.size,
    prRounds: reviews.filter((n) => /^veredito-\d+\.md$/i.test(n)).length,
  };
}

const ratio = (a, b) => (b > 0 ? Math.round(a / b) : null);
function historyEntry(tokens, counts, base, rounds, environment) {
  const allTasks = counts.tasks + counts.int + counts.fix + counts.ci;
  const average = (n) => counts.tasks ? Math.round(100 * n / counts.tasks) / 100 : null;
  return {
    tokens, counts,
    work: {
      ...base, originalTasks: counts.tasks, reworkTasks: allTasks - counts.tasks,
      reworkReviews: counts.taskReviews - base.originalReviews,
      reviewsPerOriginal: average(base.originalReviews), responsesPerOriginal: average(base.conductorResponses),
      tokensPerOriginal: ratio(tokens.total, counts.tasks), conductorPerOriginal: ratio(tokens.conductor, counts.tasks),
      meanContext: ratio(base.conductorContext, base.conductorResponses),
    },
    pairs: pairMetrics(rounds), environment,
    ratios: {
      conductorPerTask: ratio(tokens.conductor, allTasks),
      builderPerReview: ratio(tokens.implementers, counts.taskReviews),
      reviewerPerReview: ratio(tokens.reviewers, counts.taskReviews + counts.finalRounds + counts.prRounds),
    },
  };
}

function history(ctx) {
  const docs = join(ctx.root, ctx.config?.docs_root ?? 'docs');
  let folders = [];
  try { folders = readdirSync(join(docs, 'entregas'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { /* none */ }
  const deliveries = [];
  const outcomes = [], incidents = {};
  for (const folder of folders) {
    const ent = /^(ENT-\d+)/.exec(folder)?.[1];
    const dir = join(docs, 'entregas', folder);
    const file = join(dir, 'custo.md');
    if (!ent || !existsSync(file)) continue;
    const rows = measuredRows(readFileSync(file, 'utf8'));
    if (!rows || !rows.length) continue;
    const tokens = { total: 0, conductor: 0, implementers: 0, reviewers: 0, others: 0 };
    for (const r of rows) { tokens.total += r.total; tokens[costGroupOf(r.who)] += r.total; }
    const { rounds, environment } = deliveryMetrics(ctx.root, ent, dir);
    const allRounds = new Set(rounds.keys());
    const counts = deliveryCounts(dir, allRounds);
    const conductor = totals(rows).conductor;
    const base = {
      originalReviews: [...allRounds].filter((key) => key.startsWith('T-')).length,
      conductorResponses: conductor.responses,
      conductorContext: conductor.input + conductor.cacheRead + conductor.cacheWrite,
    };
    outcomes.push(...rounds.values());
    for (const [k, n] of Object.entries(environment)) incidents[k] = (incidents[k] ?? 0) + n;
    deliveries.push({ ent, folder, ...historyEntry(tokens, counts, base, rounds.values(), environment) });
  }
  if (!deliveries.length) return { code: 1, data: { deliveries: [], total: null }, messages: [{ key: 'cost.history_none' }] };
  const sum = (part) => Object.fromEntries(Object.keys(deliveries[0][part]).map((k) => [k, deliveries.reduce((a, d) => a + d[part][k], 0)]));
  const { originalReviews, conductorResponses, conductorContext } = sum('work');
  const total = historyEntry(sum('tokens'), sum('counts'), { originalReviews, conductorResponses, conductorContext }, outcomes, incidents);
  const dash = (v) => (v === null ? DASH : v);
  const params = (label, e) => ({
    ent: label, ...e.tokens, tasks: `${e.counts.tasks}/${e.counts.int}/${e.counts.fix}/${e.counts.ci}`,
    taskReviews: e.counts.taskReviews, finalRounds: e.counts.finalRounds, prRounds: e.counts.prRounds,
    conductorPerTask: dash(e.ratios.conductorPerTask), builderPerReview: dash(e.ratios.builderPerReview), reviewerPerReview: dash(e.ratios.reviewerPerReview),
  });
  const messages = [{ key: 'cost.history_title' }, ...deliveries.map((d) => ({ key: 'cost.history_row', params: params(d.ent, d) }))];
  if (deliveries.length > 1) messages.push({ key: 'cost.history_total', params: params(null, total) });
  for (const d of deliveries) {
    messages.push({ key: 'cost.history_work', params: { ent: d.ent, ...d.work, reviewsPerOriginal: dash(d.work.reviewsPerOriginal), tokensPerOriginal: dash(d.work.tokensPerOriginal) } });
    for (const p of d.pairs) {
      const name = (a) => [a.harness, a.model, a.effort].join('/');
      messages.push({ key: 'cost.history_pair', params: { ...p, implementer: name(p.implementer), reviewer: name(p.reviewer) } });
    }
    for (const [kind, n] of Object.entries(d.environment)) messages.push({ key: 'cost.history_environment', params: { kind, n } });
  }
  return { code: 0, data: { deliveries, total }, messages };
}

const blank = () => ({ turns: 0, tokens: 0, seconds: 0, runs: 0 });
const toInt = (s) => (/^\d+$/.test(s) ? Number(s) : 0);

const costTable = (md) => tables(md).find((tb) => tb.headers.length >= 8 && fold(tb.headers[1]) === 'fase' && fold(tb.headers[3]) === 'modelo');
// Index of the Harness column, or -1 when the ledger predates it.
function harnessColumn(md) {
  const table = costTable(md);
  return table ? table.headers.findIndex((h) => fold(h) === 'harness') : -1;
}
const harnessOf = (cells, col) => {
  const v = col >= 0 ? (cells[col] ?? '').trim() : '';
  return v && v !== DASH ? v : null;
};

// Distinct (agent, model, effort, harness) in first-seen order, with the number of rows (runs) of
// each. `harness` is null when the row does not name one.
export function agentRuns(md) {
  const byKey = new Map();
  const col = harnessColumn(md);
  for (const { cells } of costTable(md)?.rows ?? []) {
    const [, , agent = '', model = '', effort = ''] = cells;
    const harness = harnessOf(cells, col);
    const key = JSON.stringify([agent, model, effort, harness]);
    if (!byKey.has(key)) byKey.set(key, { agent, model, effort, harness, runs: 0 });
    byKey.get(key).runs++;
  }
  return [...byKey.values()];
}

export function summarize(md) {
  const byPhase = {};
  const byModel = {};
  const byHarness = {};
  const total = { ...blank(), tokensUnknownRuns: 0 };
  const table = costTable(md);
  const col = harnessColumn(md);
  for (const { cells } of table?.rows ?? []) {
    const [, phase, , model, , turns, tokens, seconds] = cells;
    const tokenUnknown = !/^\d+$/.test(tokens ?? '');
    const harness = harnessOf(cells, col) ?? DASH;
    for (const acc of [(byPhase[phase] ??= blank()), (byModel[model] ??= blank()), (byHarness[harness] ??= blank()), total]) {
      acc.runs++;
      acc.turns += toInt(turns ?? '');
      acc.tokens += toInt(tokens ?? '');
      acc.seconds += toInt(seconds ?? '');
    }
    if (tokenUnknown) total.tokensUnknownRuns++;
  }
  return { byPhase, byModel, byHarness, total };
}

const bad = (key, params) => ({ code: 64, data: {}, messages: [{ key, params }] });
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

const resolveFile = (ctx, ent) => join(deliveryDir(ctx.root, ctx.config, ent), 'custo.md');

const row = (name, a) => ({ key: 'cost.row', params: { name, runs: a.runs, turns: a.turns, tokens: a.tokens, seconds: a.seconds } });

// True when the date and the time exist (no 2026-02-30, 24:00 or 12:60).
const validParts = (y, mo, d, h = 0, mi = 0, s = 0) =>
  mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate() && h <= 23 && mi <= 59 && s <= 59;

// `AAAA-MM-DD`, `AAAA-MM-DD HH:MM[:SS]` (local time, as `date` prints it) or ISO with a zone.
// A time without offset is read in `zone` (the person's, from `TZ` of `.baco/local.env`: the zone
// the plan's `Início` was written in), else in the process zone; one with an offset or Z keeps it.
export function parseTime(s, zone = null) {
  if (typeof s !== 'string') return null;
  const v = s.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/.exec(v);
  if (m) {
    const p = m.slice(1, 7).map((x) => +(x ?? 0));
    if (!validParts(...p)) return null;
    const t = wallTime(zone, ...p);
    return Number.isNaN(t) ? null : t;
  }
  m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))$/.exec(v);
  if (!m || !validParts(...m.slice(1, 7).map((x) => +(x ?? 0)))) return null;
  if (m[7] !== undefined && (+m[7] > 23 || +m[8] > 59)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

// Where a delivery's window starts: the plan's `**Início:**` line, else the first commit that
// touched the delivery folder (which misses the planning talk before it).
function deliveryStart(ctx, dir) {
  const plan = join(dir, 'plano.md');
  if (existsSync(plan)) {
    const m = /^\*\*In[ií]cio:\*\*\s*`?([0-9][0-9T: -]+[0-9])`?\s*$/im.exec(readFileSync(plan, 'utf8'));
    const t = m ? parseTime(m[1], personZone(ctx.root)) : null;
    if (t !== null) return t;
  }
  const first = git(['log', '--reverse', '--format=%cI', '--', relative(ctx.root, dir)], ctx.root).split('\n')[0];
  return first ? Date.parse(first) : null;
}

const readIf = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const list = (v) => (v === undefined ? [] : [].concat(v)).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());

const VALID_CONDUCTOR_HARNESSES = new Set(['claude-code', 'codex', 'antigravity']);
function normalizeConductorHarness(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'claude' || s === 'claude-code') return 'claude-code';
  if (VALID_CONDUCTOR_HARNESSES.has(s)) return s;
  return null;
}

// Reads `.baco/state/<ENT-NNN>.json` (from checkout or main worktree) and extracts the conductor's
// harness, primary `session_id`, and any `handovers` so `cost measure` does not depend on time-window
// heuristics during reconciliation (Stage 4B).
export function stateConductorInfo(root, ent) {
  let state = null;
  for (const dir of [root, mainCheckout(root)].filter((d, i, a) => d && a.indexOf(d) === i)) {
    try {
      state = readState(dir, ent);
      if (state) break;
    } catch { /* ignore unreadable state */ }
  }
  const c = state?.conductor;
  if (!c || typeof c !== 'object') return null;
  const defaultHarness = normalizeConductorHarness(c.harness);
  const keys = [];
  const ids = [];
  const add = (entry, fallbackHarness = defaultHarness) => {
    let rawId = null;
    let h = fallbackHarness;
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) return;
      const sep = trimmed.indexOf(':');
      if (sep > 0) {
        const prefix = normalizeConductorHarness(trimmed.slice(0, sep));
        if (prefix) { h = prefix; rawId = trimmed.slice(sep + 1).trim(); }
        else rawId = trimmed;
      } else rawId = trimmed;
    } else if (entry && typeof entry === 'object') {
      h = normalizeConductorHarness(entry.harness) ?? fallbackHarness;
      rawId = typeof entry.session_id === 'string' ? entry.session_id.trim() : (typeof entry.id === 'string' ? entry.id.trim() : null);
    }
    if (!rawId) return;
    if (!ids.includes(rawId)) ids.push(rawId);
    if (h) {
      const key = `${h}:${rawId}`;
      if (!keys.includes(key)) keys.push(key);
    }
  };
  add(c.session_id, defaultHarness);
  if (Array.isArray(c.handovers)) {
    for (const h of c.handovers) add(h, defaultHarness);
  }
  if (!ids.length && !defaultHarness) return null;
  return { harness: defaultHarness, keys, ids };
}

// The folders whose conversations belong to the project: the repo, its worktrees now, and every
// worktree seen by an earlier measurement, kept in a git-ignored file of this machine, so a
// measurement after the branch cleanup still finds the tasks' conversations. The file holds only
// folder paths; it is written only when git ignores it.
const SOURCES_FILE = join('.baco', 'logs', 'custo-fontes.json');
function knownRoots(root, warnings) {
  const file = join(root, SOURCES_FILE);
  let recorded = [];
  try { recorded = JSON.parse(readFileSync(file, 'utf8')).roots ?? []; } catch { /* none yet, or unreadable */ }
  const roots = [root, ...worktrees(root).map((w) => w.path), ...recorded.filter((p) => typeof p === 'string' && p)]
    .filter((p, i, a) => a.indexOf(p) === i);
  // `git check-ignore -q`: 0 = ignored, 1 = not ignored, anything else = cannot tell.
  const ignored = spawnSync('git', ['check-ignore', '-q', SOURCES_FILE], { cwd: root, stdio: 'ignore' }).status;
  if (ignored === 0) {
    if (roots.length !== recorded.length || roots.some((p, i) => p !== recorded[i])) {
      try {
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, `${JSON.stringify({ roots }, null, 2)}\n`);
      } catch { /* the record only helps a later measurement */ }
    }
  } else if (ignored === 1) warnings.push({ key: 'cost.measure_sources_not_ignored', params: { path: '.baco/logs/' } });
  return roots;
}

// Claude Code folders of those roots, plus any folder of a task worktree under `.worktrees/`
// (`.worktrees/<TASK-ID>`), found by its encoded name even when the worktree is gone.
function claudeProjectDirs(root, roots) {
  const projects = join(claudeHome(), 'projects');
  const dirs = roots.map((r) => join(projects, encodeProjectDir(r)));
  const prefix = `${encodeProjectDir(join(root, '.worktrees'))}-`;
  if (existsSync(projects)) {
    for (const e of readdirSync(projects, { withFileTypes: true })) if (e.isDirectory() && e.name.startsWith(prefix)) dirs.push(join(projects, e.name));
  }
  return dirs.filter((d, i, a) => a.indexOf(d) === i && existsSync(d));
}

async function measure(args, ctx) {
  const f = args.flags;
  // A boolean flag written before the delivery id swallows it (`--write ENT-001`): give it back.
  const pos = [...args._.slice(1)];
  for (const k of ['write', 'no-codex', 'no-antigravity', 'no-opencode']) if (typeof f[k] === 'string') { pos.push(f[k]); f[k] = true; }
  const ent = pos[0];
  if (pos.length > 1 || (ent !== undefined && !ENT_ID.test(ent))) return bad('cli.usage', { usage });
  const dir = ent ? deliveryDir(ctx.root, ctx.config, ent) : null;
  const time = {};
  const zone = personZone(ctx.root);
  for (const k of ['since', 'until']) {
    if (f[k] === undefined) { time[k] = null; continue; }
    time[k] = parseTime(f[k], zone);
    if (time[k] === null) return bad('cost.bad_time', { flag: k, value: String(f[k]) });
  }
  const sessions = [...new Set(list(f.session))];
  const selected = [].concat(f['conductor-session'] ?? []);
  if (selected.some((key) => typeof key !== 'string' || !/^(claude-code|codex|antigravity):[A-Za-z0-9_-]+$/.test(key))
      || (selected.length && f['conductor-harness'] !== undefined)
      || (f['conductor-harness'] !== undefined && !['claude-code', 'codex', 'antigravity'].includes(f['conductor-harness']))) {
    return bad('cli.usage', { usage });
  }
  const stateCond = dir ? stateConductorInfo(ctx.root, ent) : null;
  const explicitWindow = f.since !== undefined || f.until !== undefined;
  const explicitConductor = selected.length > 0 || f['conductor-harness'] !== undefined;
  if (time.since === null && dir && !sessions.length) time.since = deliveryStart(ctx, dir);
  if (time.since === null && !sessions.length && !stateCond?.ids.length) return bad('cost.measure_need_window', {});
  const write = f.write === true;
  const label = typeof f.label === 'string' && f.label.trim() ? f.label.trim() : (dir ? 'entrega' : null);
  if (write && !label) return bad('cost.measure_need_label', {});

  const warnings = [];
  const roots = knownRoots(ctx.root, warnings);
  // The role calls `baco harness-run` started (their state files live in the main checkout) name the
  // role of the conversations they opened, and the account folders those calls used are read too.
  const runs = readRoleCalls(mainCheckout(ctx.root) ?? ctx.root);
  const accounts = accountSources(runs);
  const given = list(f['claude-dir']);
  for (const d of given) if (!existsSync(d)) return { code: 65, data: {}, messages: [{ key: 'cost.measure_dir_missing', params: { path: d } }] };
  const claudeDirs = given.length ? given : uniqueDirs([...claudeProjectDirs(ctx.root, roots), ...accounts.claude]);
  let codexDirs = [];
  if (f['no-codex'] !== true) {
    for (const d of new Set(list(f['codex-dir']))) {
      if (!existsSync(d)) return { code: 65, data: {}, messages: [{ key: 'cost.measure_dir_missing', params: { path: d } }] };
      codexDirs.push(d);
    }
    if (!codexDirs.length) codexDirs = uniqueDirs([...(existsSync(codexSessionsDir()) ? [codexSessionsDir()] : []), ...accounts.codex]);
  }
  let antigravityDir = null;
  if (f['no-antigravity'] !== true) {
    if (typeof f['antigravity-dir'] === 'string') {
      if (!existsSync(f['antigravity-dir'])) return { code: 65, data: {}, messages: [{ key: 'cost.measure_dir_missing', params: { path: f['antigravity-dir'] } }] };
      antigravityDir = f['antigravity-dir'];
    } else if (existsSync(antigravityDataDir())) antigravityDir = antigravityDataDir();
  }
  let opencodeDb = null;
  if (f['no-opencode'] !== true) {
    if (typeof f['opencode-db'] === 'string') {
      if (!existsSync(f['opencode-db'])) return { code: 65, data: {}, messages: [{ key: 'cost.measure_dir_missing', params: { path: f['opencode-db'] } }] };
      opencodeDb = f['opencode-db'];
    } else if (existsSync(opencodeDbPath())) opencodeDb = opencodeDbPath();
  }
  // The calls `baco harness-answer` recorded, in the main checkout (task worktrees record there too).
  const toolLedger = join(mainCheckout(ctx.root) ?? ctx.root, TOOL_LEDGER);

  // A window with a start ends now unless --until says otherwise; chosen sessions alone have no window.
  const until = time.until ?? (time.since === null ? null : (ctx.now ? ctx.now() : new Date()).getTime());
  const conductorHarness = typeof f['conductor-harness'] === 'string' && f['conductor-harness'].trim()
    ? f['conductor-harness'].trim()
    : (stateCond?.harness ?? 'claude-code');
  const stateConductorSessions = !explicitConductor && stateCond?.keys.length ? new Set(stateCond.keys) : null;
  const stateConductorIds = !explicitConductor && stateCond?.ids.length ? new Set(stateCond.ids) : null;
  const stateConductorWindowOpen = Boolean(!explicitWindow && !sessions.length && (stateConductorSessions || stateConductorIds));
  // Phases the conductor's responses fall in: from the rows of `cost add` (phase, local time) and the
  // events of the delivery. A response belongs to the first recorded run at or after it (a row is
  // written when the work ends; the row's time has minute precision); after the last one it is unknown.
  const markers = [];
  let planned = [];
  if (dir) {
    const ledgerFile = join(dir, 'custo.md');
    if (existsSync(ledgerFile)) {
      const ledgerMd = readFileSync(ledgerFile, 'utf8');
      planned = agentRuns(ledgerMd);
      for (const { cells } of costTable(ledgerMd)?.rows ?? []) {
        const at = parseTime((cells[0] ?? '').trim(), zone);
        const phase = (cells[1] ?? '').trim();
        if (at !== null && phase && phase !== DASH) markers.push({ at, phase });
      }
    }
    for (const e of readEvents(ctx.root, ent)) {
      const phase = e.detail?.phase;
      if (e.kind === 'cost' && typeof phase === 'string' && phase !== '-' && Number.isFinite(Date.parse(e.at))) markers.push({ at: Date.parse(e.at), phase });
    }
    markers.sort((a, b) => a.at - b.at);
  }
  const phaseAt = (at) => (at === null || at === undefined ? null : markers.find((m) => m.at + 60000 >= at)?.phase ?? null);
  const recorded = dir ? recordedConversations(readIf(join(dir, 'progresso.md'))) : null;
  if (recorded && stateCond?.ids.length) {
    for (const id of stateCond.ids) recorded.add(id.toLowerCase());
  }
  const result = measureUsage({ claudeDirs, codexDirs, antigravityDir, toolLedger, config: ctx.config, opencodeDb, since: time.since, until, sessions: sessions.length ? sessions : null, roots, conductorHarness, phaseAt,
    conductorSessions: selected.length ? new Set(selected) : null,
    stateConductorSessions, stateConductorIds, stateConductorWindowOpen,
    roleCalls: runs.calls,
    delivery: dir ? { ent, recorded } : null });
  result.effective = compareEffective(result.effective, planned);
  const iso = (t) => (t === null ? null : new Date(t).toISOString());
  const data = { ent: ent ?? null, since: iso(time.since), until: iso(until), sessions, ...result };
  // Session ids stay out of the written file: the window names only how many were chosen.
  const window = sessions.length && time.since === null
    ? `${sessions.length} sessão(ões) escolhida(s)`
    : time.since === null && stateCond?.ids.length
      ? `${stateCond.ids.length} sessão(ões) do estado`
      : `${formatLocal(new Date(time.since), zone).stamp} a ${formatLocal(new Date(until), zone).stamp}`;
  const messages = [...warnings, ...zoneWarning(ctx.root), { key: 'cost.measure_title', params: { window } },
    { key: 'cost.measure_sources', params: { conductor: result.sources.claude.conductorFiles, subagents: result.sources.claude.subagentFiles, codex: result.sources.codex.sessions } },
    {
      key: 'cost.measure_sources_more',
      params: {
        antigravity: result.sources.antigravity.sessions,
        antigravitySubagents: result.sources.antigravity.subagentFiles,
        tools: result.sources.tools.calls,
        opencode: result.sources.opencode.sessions,
      },
    }];
  if (result.sources.roleCalls) messages.push({ key: 'cost.measure_role_calls', params: { n: result.sources.roleCalls } });
  if (result.sources.antigravity.unreadable) messages.push({ key: 'cost.measure_antigravity_unreadable', params: { path: join(antigravityDir, 'conversation_summaries.db') } });
  if (result.sources.opencode.unreadable) messages.push({ key: 'cost.measure_opencode_unreadable', params: { path: opencodeDb } });
  if (result.skippedLines) messages.push({ key: 'cost.measure_bad_lines', params: { n: result.skippedLines } });
  // No conductor found although a conversation of the host sits in a folder above the project (the
  // session was opened in a folder that groups projects): say so and name the flag that picks it.
  if (!result.conductor.responses && !selected.length) {
    const found = parentSessions({
      root: ctx.root, claudeProjects: join(claudeHome(), 'projects'), codexDirs, antigravityDir, since: time.since,
    });
    data.parentSessions = found;
    if (found.length) {
      messages.push({
        key: 'cost.measure_parent_sessions',
        params: { n: found.length, list: found.map((s) => `${s.harness}:${s.id} (${s.levels})`).join(', '), flag: `--conductor-session ${found[0].harness}:${found[0].id}` },
      });
    }
  }
  if (result.missingConductorSessions) return { code: 1, data,
    messages: [...messages, { key: 'cost.measure_missing_sessions', params: { n: result.missingConductorSessions } }] };
  if (!result.rows.length) {
    const dirs = [...claudeDirs, ...codexDirs, ...(antigravityDir ? [antigravityDir] : []), toolLedger, ...(opencodeDb ? [opencodeDb] : [])].join(', ') || '—';
    return { code: 1, data, messages: [...messages, { key: 'cost.measure_none', params: { dirs } }] };
  }
  messages.push({ key: 'cost.measure_head' });
  for (const r of result.rows) messages.push({ key: 'cost.measure_row', params: { ...r, maxContext: r.maxContext ?? DASH } });
  messages.push({ key: 'cost.measure_groups_head' });
  for (const g of result.groups) {
    messages.push({ key: `cost.group_${g.kind}`, params: { harness: HARNESS_NAME[g.harness] ?? g.harness, responses: g.responses, total: g.total, maxContext: g.maxContext ?? DASH } });
  }
  if (result.conductorSessions.length) {
    messages.push({ key: 'cost.measure_sessions_head' });
    for (const s of result.conductorSessions) {
      messages.push({ key: s.owner ? 'cost.measure_session_row_owner' : 'cost.measure_session_row', params: { ...s, maxContext: s.maxContext || DASH } });
    }
  }
  messages.push({ key: 'cost.measure_total', params: totalsParams(result) });
  if (result.separation === 'not-separated') messages.push({ key: 'cost.outside_not_separated', params: { ent } });
  if (result.outside.rows.length) {
    messages.push({ key: 'cost.outside_head' });
    for (const r of result.outside.rows) messages.push({ key: 'cost.outside_row', params: r });
    messages.push({ key: 'cost.outside_total', params: result.outside.total });
  }
  const typeRows = conductorTypeRows(result.conductorTypes, ctx.lang);
  if (result.conductorTypes.total.responses) {
    const c = result.conductorTypes.coverage;
    messages.push({ key: 'cost.types_head' });
    for (const r of typeRows.byType) messages.push({ key: 'cost.types_row', params: r });
    messages.push({ key: 'cost.types_phase_head' });
    for (const r of typeRows.byPhase) messages.push({ key: 'cost.types_phase_row', params: r });
    messages.push({ key: 'cost.types_coverage', params: { share: pct(c.share), classified: c.classified, responses: c.responses, sessions: result.conductorSessions.length, unknownPhase: c.unknownPhase } });
    if (c.unknownPhase) messages.push({ key: 'cost.types_gap_phase', params: { n: c.unknownPhase } });
    const partial = result.conductorSessions.filter((s) => s.who === 'condutor' && s.share < 1).length;
    if (partial) messages.push({ key: 'cost.types_gap_sessions', params: { n: partial } });
  }
  if (result.effective.length) {
    messages.push({ key: 'cost.effective_head' });
    for (const e of result.effective) {
      messages.push({ key: 'cost.effective_row', params: { ...e, harness: HARNESS_NAME[e.harness] ?? e.harness, effort: e.effort ?? '-', planned: e.planned.length ? e.planned.join(', ') : '-', status: t(ctx.lang, `cost.effective_status.${e.status}`) } });
    }
  }
  if (write) {
    const file = dir ? join(dir, 'custo.md') : join(ctx.root, ctx.config?.docs_root ?? 'docs', PROJECT_FILE);
    let md;
    if (existsSync(file)) md = readFileSync(file, 'utf8');
    else if (dir) md = [`# Custo | ${ent}`, '', ...ledgerHead(), ''].join('\n');
    else { mkdirSync(join(file, '..'), { recursive: true }); md = '# Custo do projeto\n'; }
    md = withZoneLine(writeMeasured(md, { label, window, rows: result.rows }), zoneLine(ctx.root, 'pt-BR', new Date(until ?? Date.now())));
    md = writeStageTable(md, 'types', { label, rows: typeRows.file });
    md = writeStageTable(md, 'effective', {
      label, rows: result.effective.map((e) => [HARNESS_NAME[e.harness] ?? e.harness, e.who, e.model, e.effort ?? '-', e.planned.length ? e.planned.join(', ') : '-', t(ctx.lang, `cost.effective_status.${e.status}`), e.responses, e.total]),
    });
    md = writeStageTable(md, 'outside', { label, rows: result.outside.rows.map((r) => [r.harness, r.who, r.responses, r.total]) });
    writeFileSync(file, md);
    data.written = file;
    data.label = label;
    messages.push({ key: 'cost.measure_written', params: { file, label } });
  }
  return { code: 0, data, messages };
}

// `baco cost timeline ENT-NNN [--write]`: the delivery's timeline from its events and records.
function timelineCommand(args, ctx) {
  const f = args.flags;
  const pos = [...args._.slice(1)];
  if (typeof f.write === 'string') { pos.push(f.write); f.write = true; }
  const ent = pos[0];
  if (pos.length !== 1 || !ENT_ID.test(ent)) return bad('cli.usage', { usage });
  const dir = deliveryDir(ctx.root, ctx.config, ent);
  const { timeline, file } = produceTimeline({ root: ctx.root, config: ctx.config, lang: ctx.lang, ent, dir, write: f.write === true });
  if (!timeline.items.length) return { code: 1, data: { ent, timeline, written: null }, messages: [{ key: 'cost.timeline_empty', params: { ent } }] };
  const zone = personZone(ctx.root);
  const stamp = (v) => formatLocal(new Date(v), zone).stamp;
  const i = timeline.indicators;
  const messages = [
    { key: 'cost.timeline_head', params: { ent, events: timeline.events, start: stamp(timeline.first), end: stamp(timeline.last), span: formatDuration(timeline.span), unknown: formatDuration(timeline.unknownMs) } },
    { key: 'cost.timeline_indicators', params: { a: formatDuration(i.approvalToLastTask), b: formatDuration(i.lastTaskToFinalApproval), c: formatDuration(i.regressionAndCi), d: formatDuration(i.approvalToMerge), e: formatDuration(i.waitingPerson) } },
  ];
  for (const g of timeline.gaps) messages.push({ key: 'cost.timeline_gap', params: { start: stamp(g.start), end: stamp(g.end), duration: formatDuration(g.end - g.start) } });
  if (file) messages.push({ key: 'cost.timeline_written', params: { file } });
  messages.push(...zoneWarning(ctx.root));
  return { code: 0, data: { ent, timeline, written: file }, messages };
}

// The conductor's responses by type, and by phase and type, as table cells for the output and the file.
function conductorTypeRows(types, lang) {
  const label = (k) => t(lang, `cost.type.${k}`);
  const share = (n) => (types.total.tokens ? pct(n / types.total.tokens) : '0');
  const ordered = (obj) => TYPES.filter((k) => obj[k]).map((k) => [k, obj[k]]);
  const byType = ordered(types.byType).map(([k, v]) => ({ label: label(k), responses: v.responses, tokens: v.tokens, share: share(v.tokens) }));
  const phases = Object.keys(types.byPhase).sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, undefined, { numeric: true })));
  const phaseName = (p) => (p === '' ? t(lang, 'cost.phase_unknown') : p);
  const byPhase = phases.flatMap((p) => ordered(types.byPhase[p]).map(([k, v]) => ({ phase: phaseName(p), label: label(k), responses: v.responses, tokens: v.tokens })));
  const file = byPhase.map((r) => [r.phase, r.label, r.responses, r.tokens]);
  return { byType, byPhase, file };
}

// The share as a percentage with one decimal, written with a decimal comma (the message is pt-BR
// by default; an English reader still reads "24,1%" right).
const pct = (share) => (Math.round(share * 1000) / 10).toString().replace('.', ',');
// `subagents` is the Claude (conductor's harness) subagents only; every other harness follows in
// `others` (" Codex: N tokens."). The JSON keeps `subagents.total` as the sum of both.
const totalsParams = (s) => {
  const name = (h) => HARNESS_NAME[h] ?? h;
  const mine = (s.groups ?? []).filter((g) => g.kind === 'subagents');
  const others = (s.groups ?? []).filter((g) => g.kind === 'harness').map((g) => ` ${name(g.harness)}: ${g.total} tokens.`).join('');
  return {
    total: s.total.total, responses: s.total.responses, conductor: s.conductor.total, share: pct(s.conductorShare), maxContext: s.conductor.maxContext,
    subagents: mine.reduce((a, g) => a + g.total, 0),
    harness: s.conductorHarness === 'mixed' ? s.groups.filter((g) => g.kind === 'conductor').map((g) => name(g.harness)).join(', ') : name(s.conductorHarness ?? 'claude-code'), others,
  };
};

export async function run(args, ctx) {
  const [sub, ent] = args._;
  if (['review', 'environment', 'snapshot'].includes(sub)) {
    if (args._.length !== 2 || !ENT_ID.test(ent)) return bad('cli.usage', { usage });
    const dir = deliveryDir(ctx.root, ctx.config, ent);
    if (sub === 'snapshot') return snapshot(ctx.root, ent, dir);
    return addMetric(ctx, ent, sub, args.flags) ?? bad('cli.usage', { usage });
  }
  if (sub === 'measure') return measure(args, ctx);
  if (sub === 'timeline') return timelineCommand(args, ctx);
  if (sub === 'history') return ent === undefined ? history(ctx) : bad('cli.usage', { usage });
  if (sub === 'summary' && args.flags.project === true && ent === undefined) {
    const s = summarizeMeasured(readFileSync(join(ctx.root, ctx.config?.docs_root ?? 'docs', PROJECT_FILE), 'utf8')); // ENOENT -> 65
    const messages = [{ key: 'cost.project_title' }];
    for (const [k, a] of Object.entries(s?.byLabel ?? {})) messages.push({ key: 'cost.project_row', params: { label: k, ...a } });
    if (s) messages.push({ key: 'cost.measure_total', params: totalsParams(s) });
    return { code: 0, data: { measured: s }, messages };
  }
  if (sub === 'summary' && ent === undefined && args.flags.project === undefined) return projectTotal(ctx);
  if (!['add', 'summary'].includes(sub) || !ent || !ENT_ID.test(ent)) return bad('cli.usage', { usage });
  const f = args.flags;
  if (sub === 'add') {
    const v = Object.fromEntries(['phase', 'agent', 'model', 'effort'].map((k) => [k, str(f[k])]));
    if (!v.phase || !v.agent || !v.model || !v.effort) return bad('cli.usage', { usage });
    const harness = f.harness === undefined ? null : str(f.harness);
    if (f.harness !== undefined && !harness) return bad('cli.usage', { usage });
    const note = str(f.note);
    if (!note) return bad('cost.note_required', {});
    const n = {};
    for (const k of ['turns', 'tokens', 'seconds']) {
      const raw = f[k];
      if (raw === undefined || raw === DASH) { n[k] = DASH; continue; }
      if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return bad('cost.bad_number', { flag: k, value: String(raw) });
      n[k] = raw.trim();
    }
    const path = resolveFile(ctx, ent);
    const md = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const now = ctx.now ? ctx.now() : new Date();
    const next = appendCost(md, { ent, timestamp: formatTimestamp(now, personZone(ctx.root)), ...v, ...n, note, harness });
    // The zone line goes into a new ledger, or replaces the one an earlier write left; a ledger that
    // never had one keeps every other byte, as appendCost promises.
    const named = md === null || /^(?:Horários em|Times in) /m.test(md);
    writeFileSync(path, named ? withZoneLine(next, zoneLine(ctx.root, 'pt-BR', now)) : next);
    const created = md === null;
    return {
      code: 0, data: { ent, ...v, harness, ...n, ...(created ? { created: path } : {}) },
      messages: [...(created ? [{ key: 'cost.created', params: { file: path } }] : []), { key: 'cost.added', params: { ent, phase: v.phase, model: v.model } }],
    };
  }
  const path = resolveFile(ctx, ent);
  const md = readFileSync(path, 'utf8'); // ENOENT -> 65 in the dispatcher
  const s = { ...summarize(md), measured: summarizeMeasured(md) };
  const messages = [{ key: 'cost.summary_title', params: { ent } }, { key: 'cost.by_phase_head' }];
  for (const [k, a] of Object.entries(s.byPhase)) messages.push(row(k, a));
  messages.push({ key: 'cost.by_model_head' });
  for (const [k, a] of Object.entries(s.byModel)) messages.push(row(k, a));
  if (Object.keys(s.byHarness).some((k) => k !== DASH)) {
    messages.push({ key: 'cost.by_harness_head' });
    for (const [k, a] of Object.entries(s.byHarness)) messages.push(row(k, a));
  }
  messages.push({ key: 'cost.total', params: { runs: s.total.runs, turns: s.total.turns, tokens: s.total.tokens, seconds: s.total.seconds } });
  if (s.total.tokensUnknownRuns) messages.push({ key: 'cost.unknown_tokens', params: { n: s.total.tokensUnknownRuns } });
  if (s.measured) messages.push({ key: 'cost.measured_summary', params: totalsParams(s.measured) });
  else messages.push({ key: 'cost.not_measured', params: { ent } });
  return { code: 0, data: s, messages };
}
