// The agents table of an approved plan (`## Agentes desta entrega` of plano.md): who runs each reviewer
// role, with its reserves, and the maximum of reviews of each class. Read by review-round, review-task
// and harness-run, so the three always pick the same harness, model and effort.
import { fold, tables } from './markdown.mjs';
import { harnessTool } from './config.mjs';
import { modelEffort, normalizeEffort } from './plannedeffort.mjs';

const CLASS_WORDS = { mechanical: /\b(?:mecanic[ao]s?|mechanical)\b/, standard: /\b(?:padrao|standard)\b/, risky: /\b(?:arriscad[ao]s?|risky)\b/ };
const DEFAULT_ROUNDS = { mechanical: 2, standard: 3, risky: 4 };
const RESERVE = /^\s*(?:reservas?|principal)\s*\d*\s*:\s*/i;

// The class named in a text (`arriscada`, `padrão`...) as its config key, or null.
export function classOf(text) {
  const folded = fold(text ?? '');
  return Object.keys(CLASS_WORDS).find((k) => CLASS_WORDS[k].test(folded)) ?? null;
}

// The role of a `Papel` cell (or of an `--agent` name), or null when it is not one read here.
export function roleOf(text) {
  const role = fold(text).trim().replace(/^baco[:-]/, '').replace(/_/g, '-');
  if (/^(revisor final|revisao final|final-reviewer)$/.test(role)) return 'final-reviewer';
  if (/^(revisor (do )?pr|revisao (do )?pr|pr-reviewer)$/.test(role)) return 'pr-reviewer';
  const last = /\b(?:last|ultim[ao])\b/.test(role);
  if (/^task-reviewer\b/.test(role) || /^(?:ultima )?revis(?:or|ao)\b.*\btarefas?\b/.test(role) || /^revis(?:or|ao) da ultima (?:rodada|revisao)\b/.test(role)) {
    return last ? 'task-reviewer-last' : 'task-reviewer';
  }
  return /^(?:implement|construt|construc)/.test(role) ? 'implementer' : null;
}

// `codex (2 contas); reserva: claude-code: opus, baixo` as [{ harness, spec }] in order.
function harnessList(cell, config) {
  const out = [];
  for (const raw of cell.split(';')) {
    const text = raw.replace(RESERVE, '').trim();
    const names = text.split(',').map((s) => s.trim());
    if (names.length > 1 && names.every((n) => Object.hasOwn(config.harnesses ?? {}, n))) {
      out.push(...names.map((harness) => ({ harness, spec: null })));
      continue;
    }
    const m = /^([a-z0-9][a-z0-9._-]*)(?:\/([^\s@:,;]+))?(?:@(\p{L}+))?(.*)$/iu.exec(text);
    if (!m) continue;
    const listed = /^\s*(?:\([^)]*\))?\s*:\s*(.+)$/.exec(m[4])?.[1];
    out.push({ harness: m[1], spec: listed ?? ([m[2], m[3]].filter(Boolean).join(', ') || null) });
  }
  return out;
}

// { harness, model, effort } of one entry; model or effort is null when the plan and the harness level
// give none, and the entry then cannot be run. Never invented here.
function resolveEntry(harness, spec, { config, level, effortCell }) {
  const tool = harnessTool(config, harness);
  const words = String(spec ?? '').trim().replace(/[/@](alto|m[eé]dio|baixo|high|medium|low)$/i, ', $1').split(/[,\s()]+/).filter(Boolean);
  const [name] = words;
  const model = name && !normalizeEffort(name) ? name : config.harnesses?.[harness]?.models?.[level] ?? null;
  const effort = words.map(normalizeEffort).find(Boolean) ?? normalizeEffort(effortCell) ?? (tool === 'antigravity' ? modelEffort(model) : null);
  return { harness, model, effort: ['low', 'medium', 'high'].includes(effort) ? effort : null };
}

// Every row of the plan's agents tables: { role, text, max, options }, options in the order of the plan.
export function agentRows(plan, config) {
  const rows = [];
  for (const table of tables(plan)) {
    const columns = table.headers.map((h) => fold(h).trim());
    const at = (name) => columns.indexOf(name);
    if (at('papel') < 0 || at('harness') < 0) continue;
    const maxColumn = columns.findIndex((c) => c.startsWith('maximo de'));
    for (const { cells } of table.rows) {
      const cell = (name) => cells[at(name)] ?? '';
      const harnesses = harnessList(cell('harness'), config);
      const names = new Set(harnesses.map((h) => h.harness));
      const keyed = new Map();
      const positional = [];
      for (const raw of (cell('modelo e esforco') || cell('modelo')).split(';')) {
        const text = raw.replace(RESERVE, '').trim();
        const m = /^([\w.-]+)\s*(?:\([^)]*\))?\s*:\s*(.+)$/.exec(text);
        if (m && names.has(m[1])) keyed.set(m[1], [...(keyed.get(m[1]) ?? []), m[2]]);
        else positional.push(m && !names.has(m[1]) && harnesses.length < 2 ? m[2] : text);
      }
      const context = { config, level: fold(cell('nivel')).trim(), effortCell: cell('esforco') };
      rows.push({
        role: roleOf(cell('papel')), text: fold(`${cell('papel')} | ${cell('o que faz')}`), title: fold(cell('papel')),
        max: maxColumn < 0 ? '' : cells[maxColumn] ?? '',
        options: harnesses.map(({ harness, spec }, i) => resolveEntry(harness, spec ?? keyed.get(harness)?.shift() ?? positional[i], context)),
      });
    }
  }
  return rows;
}

export const runnable = (option) => Boolean(option?.model && option?.effort);

// The task reviewer's row for one task: a row that names the task, then one for its class, then one
// that names no class. `last`: the review is the last one the task may have, which has its own row in
// some plans. null when the plan has none for it.
export function taskReviewerRow(rows, { ids, cls, last }) {
  const pick = (role) => {
    const own = rows.filter((r) => r.role === role && r.options.length);
    return own.find((r) => ids.some((id) => new RegExp(`\\b${id.toLowerCase()}\\b`).test(r.text)))
      ?? own.find((r) => CLASS_WORDS[cls].test(r.title))
      ?? own.find((r) => classOf(r.title) === null && !/\b(?:t|int|fix|ci)-\d+\b/.test(r.title)) ?? null;
  };
  return (last ? pick('task-reviewer-last') : null) ?? pick('task-reviewer');
}

// The number a `Máximo de revisões` cell gives to a class: `padrão 3, arriscada 4`, or a lone number.
function maxIn(cell, cls) {
  const text = fold(cell);
  const named = new RegExp(`${CLASS_WORDS[cls].source}\\D{0,12}?(\\d+)`).exec(text)?.[1];
  if (named) return Number(named);
  const numbers = text.match(/\d+/g) ?? [];
  return numbers.length === 1 && (classOf(text) === null || CLASS_WORDS[cls].test(text)) ? Number(numbers[0]) : null;
}

// The maximum of reviews of a class: the plan's implementer row of that class, its general row, the
// reviewer's row, then `review.task_rounds` of the config.
export function maxReviews(rows, config, cls) {
  const builders = rows.filter((r) => r.role === 'implementer');
  const ordered = [...builders.filter((r) => CLASS_WORDS[cls].test(r.text)),...builders.filter((r) => classOf(r.text) === null),
    ...rows.filter((r) => r.role === 'task-reviewer')];
  for (const r of ordered) {
    const n = maxIn(r.max, cls);
    if (n) return n;
  }
  return config.review?.task_rounds?.[cls] ?? DEFAULT_ROUNDS[cls];
}

// What the plan approved for a reviewer on this harness, to compare with a call: the entry with the
// same model and effort when there is one, else the first of the role. null when the plan lists none.
export function plannedReviewer(plan, config, agent, { names, model, effort }) {
  const role = roleOf(agent);
  const options = agentRows(plan, config).filter((r) => r.role === role || (role === 'task-reviewer' && r.role === 'task-reviewer-last'))
    .flatMap((r) => r.options).filter((o) => names.includes(o.harness) && o.effort);
  return options.find((o) => o.effort === effort && o.model === model) ?? options.find((o) => o.effort === effort) ?? options[0] ?? null;
}
