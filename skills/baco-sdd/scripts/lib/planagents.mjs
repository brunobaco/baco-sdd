// The agents table of an approved plan (`## Agentes desta entrega` of plano.md): who runs each reviewer
// role, with its reserves, and the maximum of reviews of each class. Read by review-round, review-task
// and harness-run, so the three always pick the same harness, model and effort.
//
// Planners write these cells as prose: notes in parentheses, reserves by `;` or `,`, a model per class or
// per task. Only names of harnesses, models and efforts are read; what cannot be told is null, never a
// guess, and plan-freshness and approve-plan say so before the approval (`unreadReviewers`).
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { accountTool, family } from './accounts.mjs';
import { harnessTool } from './config.mjs';
import { fold, readText, tables } from './markdown.mjs';
import { modelEffort, normalizeEffort, planCell } from './plannedeffort.mjs';

// From the lightest class to the heaviest.
const CLASS_WORDS = { mechanical: /\b(?:mecanic[ao]s?|mechanical)\b/, standard: /\b(?:padrao|standard)\b/, risky: /\b(?:arriscad[ao]s?|risky)\b/ };
const CLASSES = Object.keys(CLASS_WORDS);
const OTHERS = 'others';
const DEFAULT_ROUNDS = { mechanical: 2, standard: 3, risky: 4 };
const EFFORTS = ['low', 'medium', 'high'];
const HARNESSES = ['claude-code', 'codex', 'antigravity', 'opencode', 'grok'];
// The names Claude Code takes as they are. A family of any other tool is not a name it can be called by.
const CLAUDE_NAMES = ['opus', 'sonnet', 'haiku', 'fable'];

const classesIn = (text) => {
  const folded = fold(text);
  return [...CLASSES.filter((c) => CLASS_WORDS[c].test(folded)), ...(/\b(?:demais|outr[ao]s|restante)\b/.test(folded) ? [OTHERS] : [])];
};

// The class named in a text (`arriscada`, `padrão`...) as its config key, or null.
export function classOf(text) {
  const folded = fold(text ?? '');
  return CLASSES.find((k) => CLASS_WORDS[k].test(folded)) ?? null;
}

// A text without its notes: parentheses (nested ones too), backticks and bold.
function plain(text) {
  let out = String(text ?? '').replace(/[`*]/g, '');
  for (let before = null; before !== out;) {
    before = out;
    out = out.replace(/\([^()]*\)/g, ' ');
  }
  return out.trim();
}

// The roles a `Papel` cell (or an `--agent` name) names: `revisor final e do PR` names two.
export function rolesOf(text) {
  const all = fold(text).replace(/[`*]/g, '').replace(/_/g, '-').trim();
  const last = /\b(?:last|ultim[ao])\b/.test(all) && !/\b(?:inclusive|incluindo|tambem)\b/.test(all);
  const task = last ? 'task-reviewer-last' : 'task-reviewer';
  const read = (s) => {
    const agents = [...s.matchAll(/\b(final|pr|task)[- ]reviewer\b/g)].map((m) => (m[1] === 'task' ? task : `${m[1]}-reviewer`));
    if (agents.length) return agents;
    if (/^(?:implement|construt|construc)/.test(s)) return ['implementer'];
    if (!/^(?:ultima )?revis(?:or|ao)\b/.test(s)) return [];
    return s.split(/[,;/]|\be\b/).flatMap((part) => {
      if (/\bfinal\b/.test(part)) return ['final-reviewer'];
      if (/\b(?:pr|pull request)\b/.test(part)) return ['pr-reviewer'];
      return /\btarefas?\b|\bultima (?:rodada|revisao)\b/.test(part) ? [task] : [];
    });
  };
  const named = read(plain(all));
  return [...new Set(named.length ? named : read(all))];
}

export const roleOf = (text) => rolesOf(text)[0] ?? null;

const TASK_IDS = /\b(T|INT|FIX|CI)-(\d+)\b(?:\s*(?:\ba\b|at[ée]|\bto\b|\.{2,3}|[-–—])\s*(?:(T|INT|FIX|CI)-)?(\d+)\b)?/g;

// The task IDs a text names, every one of a range (`T-003 a T-012`).
export function taskIds(text) {
  const out = new Set();
  for (const [, kind, first, endKind, end] of String(text).replace(/[`*]/g, '').matchAll(TASK_IDS)) {
    out.add(`${kind}-${first}`);
    if (endKind) out.add(`${endKind}-${end}`);
    if (end === undefined || (endKind ? endKind !== kind : end.length !== first.length)) continue;
    for (let n = Number(first) + 1; n <= Math.min(Number(end), Number(first) + 200); n++) out.add(`${kind}-${String(n).padStart(first.length, '0')}`);
  }
  return new Set([...out].sort((a, b) => a.split('-')[0] === b.split('-')[0] && Number(a.split('-')[1]) - Number(b.split('-')[1])));
}

// Who made a model, whatever the tool that runs it, or null when neither says.
export function makerOf(config, harness, model) {
  const known = CLAUDE_NAMES.includes(fold(model ?? '')) ? 'claude' : family(model);
  if (known && known !== 'other') return known;
  return { codex: 'openai', 'claude-code': 'claude' }[accountTool(harnessTool(config, harness))] ?? null;
}

// The implementer rows for a class: the ones that name it, else the ones that name none.
function buildersOf(rows, cls) {
  const all = rows.filter((r) => r.role === 'implementer');
  const named = all.filter((r) => CLASS_WORDS[cls].test(r.text));
  return named.length ? named : all.filter((r) => classOf(r.text) === null);
}

// The maker of who builds a task, from its row `Harness e modelo`. A finding task the engine wrote says only
// "the implementers of the class": the maker is then the one of those rows, null when they have more than one.
export function builderMaker(rows, config, cell, cls) {
  const [, harness, model] = /^\s*([\w.-]+)\s*:\s*([^,;\s]+)/.exec(cell ?? '') ?? [];
  if (harness) return makerOf(config, harness, model);
  if (!/\bimplementador(?:es)? da classe\b/.test(fold(cell ?? ''))) return null;
  const makers = new Set(buildersOf(rows, cls).map((r) => r.optionsFor({ cls })[0]).map((o) => (o ? makerOf(config, o.harness, o.model) : null)));
  return makers.size === 1 ? [...makers][0] : null;
}

const TASK_FILE = /^((?:T|INT|FIX|CI)-\d+)\.md$/;
export const taskRow = (md, field) => new RegExp(`^\\|\\s*${field}\\s*\\|(.*)\\|\\s*$`, 'im').exec(md)?.[1].replace(/`/g, '').trim() ?? '';

// What the choice of a reviewer asks of a task, from the files of `dir`: the tasks reviewed with it (a group
// of findings shares the `branch` of its first one), their heaviest class and who builds it.
export function reviewedTask(dir, task, branch) {
  const read = (id) => readText(join(dir, `${id}.md`));
  const others = readdirSync(dir).map((n) => TASK_FILE.exec(n)?.[1]).filter((id) => id && id !== task && branch && taskRow(read(id), 'Branch') === branch);
  const ids = [task, ...others.sort()];
  const texts = ids.map(read);
  const classes = texts.map((md) => classOf(taskRow(md, 'Classe')));
  return { ids, texts, cls: ['risky', 'standard', 'mechanical'].find((c) => classes.includes(c)) ?? 'standard', builder: planCell(texts[0]) };
}

// Whether the tool of a harness can run a model of this maker, so a misplaced name is never called.
function canRun(config, harness, model) {
  const tool = accountTool(harnessTool(config, harness));
  const maker = makerOf({}, null, model);
  if (maker === null) return true;
  if (tool === 'antigravity') return maker !== 'openai' || /oss/i.test(model);
  return !['codex', 'claude-code'].includes(tool) || maker === makerOf(config, harness, null);
}

// The place a piece says it has (`principal:`, `reserva 2:`, `1.`), and the ones that say it is the first.
const PLACE = /^(?:(?:reservas?|principal|depois|sen[aã]o)\b\s*\d*|\d+[.)ºª])\s*:?\s*/i;
const FIRST = /^(?:principal\b|0*1[.)ºª])/i;

// What the cells of one config can name: the harnesses and the models written without a digit.
function vocabulary(config) {
  const entries = Object.values(config.harnesses ?? {});
  const models = [...CLAUDE_NAMES, ...entries.flatMap((h) => Object.values(h?.models ?? {}))].filter((m) => typeof m === 'string' && m);
  const byName = (list) => new Map(list.map((n) => [fold(n), n]));
  return { harnesses: byName([...HARNESSES, ...Object.keys(config.harnesses ?? {})]), models: byName(models) };
}

// `antigravity/carbon@baixo` or `codex` at the start of a text, or null. `part`: the entry covers only
// one part of the work (`antigravity no back-end`), which no single call can stand for.
function entryOf(text, vocab) {
  const m = /^([\w.-]+)(?:\/([\w.-]+))?(?:@(\p{L}+))?(?![\w/@])(.*)$/u.exec(text.trim().replace(/^claude code\b/i, 'claude-code'));
  const harness = m && vocab.harnesses.get(fold(m[1]));
  const rest = m && fold(m[4]).trim();
  if (!harness || /^(?:fora|sai|saiu|nao|sem|exceto)\b/.test(rest)) return null;
  return { harness, pin: m[2] ?? null, effort: normalizeEffort(m[3]), part: /^(?:n[ao]s?|para|so|apenas)\b/.test(rest), rest: m[4].trim() };
}

const LABEL = /^([^:]+?)\s*:(\s*)(.+)$/;

// The entries of a `Harness` cell in order, each with the text after its colon (`claude-code: opus, alto`).
function harnessEntries(cell, vocab) {
  const out = [];
  for (const piece of plain(cell).split(';')) {
    let text = piece.trim().replace(PLACE, '');
    let part = false;
    let entry = null;
    for (let m; !entry && (m = LABEL.exec(text));) {
      entry = entryOf(m[1], vocab);
      if (entry) out.push({ ...entry, part: part || entry.part, spec: m[3] });
      part ||= /^parte\b|\b(?:back|front)-?end\b/.test(fold(m[1]));
      text = m[3].replace(PLACE, '');
    }
    if (entry) continue;
    for (const name of text.split(/,|\s(?:e|ou|\/)\s/)) {
      const found = entryOf(name.trim().replace(PLACE, ''), vocab);
      if (found) out.push({ ...found, part: part || found.part, spec: null });
    }
  }
  return out;
}

const JOINER = /^(?:e|ou|n[ao]s?|em|para|[ao]s?|com|de|d[ao]s?|esforco|tarefas?)$/;
const looksLikeModel = (word) => /^[a-z][\w.:/+-]*$/i.test(word) && /\d/.test(word) && !/^[A-Z]{1,6}-\d+$/.test(word);

// The words of a text. `opus/sonnet` is two names; `openrouter/qwen3` is one.
const wordsOf = (text, vocab) => text.split(/\s+/).flatMap((w) => {
  const pieces = w.split('/').filter(Boolean);
  const each = (p) => vocab.models.has(fold(p)) || normalizeEffort(p.replace(/^-/, '')) || looksLikeModel(p);
  return pieces.length === 1 || pieces.every(each) ? pieces : [w];
}).map((w) => w.replace(/^[-@"'“]+|[.:"'”]+$/g, '')).filter(Boolean);

// The models of a text in order: [{ model, effort, classes }]. An effort goes to the names before it that
// have none, and a second one repeats the last name; a class goes to the name it follows, or to the next.
function choicesOf(text, vocab) {
  const out = [];
  let waiting = null;
  const add = (model, effort) => { out.push({ model, effort, classes: waiting }); waiting = null; };
  for (const part of text.split(',')) {
    const words = wordsOf(part, vocab);
    const alone = words.filter((w) => !normalizeEffort(w) && !classesIn(w).length && !JOINER.test(fold(w))).length === 1;
    let joins = false;
    for (const word of words) {
      const effort = normalizeEffort(word);
      const classes = classesIn(word);
      const last = out.at(-1);
      const model = vocab.models.get(fold(word)) ?? (looksLikeModel(word) || (alone && /\w-\w/.test(word) && !effort && !/^(?:back|front)-end$/i.test(word)) ? word : null);
      if (model) add(model, modelEffort(model));
      else if (effort) {
        const bare = out.filter((c) => !c.effort);
        if (bare.length) bare.forEach((c) => { c.effort = effort; });
        else if (!last) add(null, effort);
        else if (last.effort !== effort) add(modelEffort(last.model) ? last.model.replace(/-[a-z]+$/i, `-${effort}`) : last.model, effort);
      } else if (classes.length) {
        if (last && (!last.classes || joins)) last.classes = [...(last.classes ?? []), ...classes];
        else waiting = [...(waiting ?? []), ...classes];
      }
      joins = classes.length > 0 || (joins && JOINER.test(fold(word)));
    }
  }
  if (waiting && out.length) out.at(-1).classes = [...(out.at(-1).classes ?? []), ...waiting];
  return out;
}

// One `;` piece of a `Modelo e esforço` cell, with what its labels say (its place, a harness, tasks, a class).
// `reserve` is null when the piece does not say its place.
function segmentOf(piece, vocab) {
  const out = { reserve: null, harness: null, choices: [] };
  let tasks = null;
  let classes = null;
  const strip = (s) => {
    if (!PLACE.test(s)) return s;
    out.reserve = !FIRST.test(s);
    return s.replace(PLACE, '');
  };
  let text = piece.trim();
  for (let m; (m = LABEL.exec(text)); text = m[3]) {
    const label = strip(m[1]);
    const entry = entryOf(label, vocab);
    const ids = taskIds(label);
    if (entry) out.harness = entry.harness;
    else if (ids.size) tasks = ids;
    else if (choicesOf(label, vocab).some((c) => c.model)) break; // a note after the model, not a label
    else if (classesIn(label).length) classes = classesIn(label);
    else if (!m[2] && out.reserve === null) break; // the colon belongs to a model name
  }
  text = strip(text);
  const entry = entryOf(text, vocab);
  if (entry) { out.harness = entry.harness; text = entry.rest; }
  out.choices = choicesOf(text, vocab).map((c) => ({ ...c, tasks, classes: c.classes ?? classes }));
  return out;
}

// The choices of a `Modelo e esforço` cell, one group per entry of the `Harness` cell: a list by class or
// by task is one group, and a list by commas has one name per entry. `reserve`: the group comes after a
// `reserva:`, so it is not of the first entry.
function modelGroups(cell, entries, vocab) {
  const keys = (choices) => choices.flatMap((c) => [...(c.tasks ?? []), ...(c.classes ?? [])]);
  const groups = [];
  for (const { reserve, harness, choices } of plain(cell).split(';').map((s) => segmentOf(s, vocab))) {
    if (!choices.length) continue;
    const last = groups.at(-1);
    const [own, before] = [keys(choices), last ? keys(last.choices) : []];
    if (own.length && before.length && !reserve && harness === last.harness && !own.some((k) => before.includes(k))) last.choices.push(...choices);
    else groups.push({ harness, reserve: reserve ?? last?.reserve ?? false, choices });
  }
  const all = groups.flatMap((g) => g.choices);
  const listed = groups.length < entries.length && all.length === entries.length && !keys(all).length && groups.every((g) => !g.harness);
  return listed ? groups.flatMap((g) => g.choices.map((c) => ({ ...g, choices: [c] }))) : groups;
}

// Whether a model is of the family `name`: `gpt-9-astra` carries `astra`.
export const carries = (model, name) => fold(model) === fold(name) || fold(model).split(/[-/]/).includes(fold(name));

// Each entry with the choices written for it: the ones after its own colon, else the first group of the model
// cell it can use (of its harness, of its pinned family, then in order; a pinned family also goes with a group
// that has only an effort). An effort alone after the colon (`codex: alto`) goes with the model of that group,
// and a model alone with its effort (`repeated`: the group that says again what the entry has is not for the
// next one). What comes after `reserva:` is for the first entry only when the others leave it. A group nobody
// took stays with the harness that runs it (`spare`).
// `refused`: the entry has no model its tool runs, and one was written for it that the tool does not run (in
// its own cell, or left over in the model cell when it got nothing there); the model of the level never takes
// its place. The other entries of the row keep what the plan gave them.
function assign(entries, groups, config, vocab) {
  const all = entries.map((e) => {
    const spec = e.spec ? choicesOf(e.spec, vocab) : [];
    return { ...e, effort: e.effort ?? spec.find((c) => !c.model)?.effort ?? null, written: spec.filter((c) => c.model) };
  });
  const [first, ...reserves] = all;
  const free = new Set(groups);
  const runs = (entry, model) => canRun(config, entry.harness, model);
  const mine = (entry) => (c) => c.model === null || runs(entry, c.model);
  const isFor = (entry, group) => (group.harness ?? entry.harness) === entry.harness;
  const ofReserve = (entry, group) => group.reserve && entry === first && reserves.length > 0;
  const chosen = new Map(all.map((e) => [e, e.written.filter(mine(e))]));
  const repeated = (entry, offered) => {
    const [own, ...more] = chosen.get(entry);
    if (more.length) return;
    const says = (model) => ({ choices: [c, ...rest], ...g }) => !rest.length && !c.tasks && !c.classes && c.model === model && isFor(entry, g)
      && (!own.effort || g.reserve || groups.length >= all.length);
    const group = offered.find(says(own.model)) ?? offered.find(says(null));
    if (!group) return;
    free.delete(group);
    chosen.set(entry, [{ ...own, effort: own.effort ?? group.choices[0].effort }]);
  };
  const take = (entry, offered) => {
    if (chosen.get(entry).length) return repeated(entry, offered);
    const fits = (g) => isFor(entry, g) && g.choices.some((c) => mine(entry)(c) && (!entry.pin || (c.model && carries(c.model, entry.pin))));
    const effortOnly = (g) => isFor(entry, g) && g.choices.every((c) => c.model === null);
    const group = offered.find((g) => g.harness && fits(g)) ?? offered.find(fits) ?? offered.find(effortOnly);
    if (!group) return;
    free.delete(group);
    chosen.set(entry, group.choices.filter(mine(entry)));
  };
  if (first) take(first, groups.filter((g) => !ofReserve(first, g)));
  for (const entry of reserves) take(entry, [...free]);
  if (first && !chosen.get(first).length) take(first, [...free]);
  const left = [...free].flatMap((g) => g.choices.filter((c) => c.model)
    .map((c) => ({ ...g, entry: all.find((e) => isFor(e, g) && runs(e, c.model)), choices: [c] })));
  const refused = (entry, choices) => !choices.some((c) => c.model) && !(entry.pin && runs(entry, entry.pin))
    && Boolean(entry.pin || entry.written.length || (!choices.length && left.some((s) => !s.entry && isFor(entry, s) && !ofReserve(entry, s))));
  return { own: all.map((entry) => ({ entry, choices: chosen.get(entry), refused: refused(entry, chosen.get(entry)) })), spare: left.filter((s) => s.entry) };
}

// The choices for one task, the one to call first: those that name it, then those of its class, then of the
// nearest heavier class. None when a list by task leaves a planned task out: the model of another task is
// not its own. A task born later (`INT`, `FIX`, `CI`), which no plan could list, takes the list as it is.
function choicesFor(choices, { ids = [], cls = null }) {
  const named = choices.filter((c) => c.tasks && ids.some((id) => c.tasks.has(id)));
  const open = choices.filter((c) => !c.tasks);
  const list = [named, open, ids.some((id) => id.startsWith('T-')) ? [] : choices].find((l) => l.length) ?? [];
  if (cls === null || !list.some((c) => c.classes)) return list;
  const of = (k) => list.filter((c) => c.classes?.includes(k));
  const at = CLASSES.indexOf(cls);
  const near = [...CLASSES.slice(at + 1), ...CLASSES.slice(0, at).reverse()].map(of);
  return [of(cls), of(OTHERS), list.filter((c) => !c.classes), ...near].find((l) => l.length);
}

// The exact name a tool takes for `name`. A family (`astra`) is only worth the exact name the plan uses for
// it, with the planned effort when the name carries one; null when the plan uses none.
function exactName(name, { config, harness, effort, used }) {
  if (!name || !/^\p{L}+$/u.test(name)) return name ?? null;
  const tool = harnessTool(config, harness);
  if (accountTool(tool) === 'claude-code' && CLAUDE_NAMES.includes(fold(name))) return name;
  return used.find((m) => fold(m) !== fold(name) && carries(m, name) && canRun(config, harness, m)
    && (accountTool(tool) !== 'antigravity' || !effort || [null, effort].includes(modelEffort(m)))) ?? null;
}

const usedModels = (rows) => [...new Set(rows.flatMap((r) => r.models))];

// Every row of the plan's agents tables, once per role it names: { role, title, text, ids, only, max, models,
// options, optionsFor, allFor }. `ids` are the tasks the row mentions and `only` the ones its role names.
// `options` follow the order of the plan, and `optionsFor({ ids, cls })` picks those of one task; `allFor`
// also has the alternatives of each entry (of every task when none is given).
export function agentRows(plan, config) {
  const rows = [];
  const vocab = vocabulary(config);
  for (const table of tables(plan)) {
    const columns = table.headers.map((h) => fold(h).trim());
    const at = (...names) => columns.findIndex((c) => names.some((n) => c.startsWith(n)));
    const [role, harness] = [at('papel'), at('harness', 'ferramenta')];
    if (role < 0 || harness < 0 || at('modelo') < 0) continue;
    for (const { cells } of table.rows) {
      const cell = (...names) => cells[at(...names)] ?? '';
      const entries = harnessEntries(cells[harness] ?? '', vocab);
      const { own, spare } = assign(entries, modelGroups(cell('modelo'), entries, vocab), config, vocab);
      const level = /\b(?:forte|medio|leve)\b/.exec(fold(cell('nivel')))?.[0];
      const resolve = (entry, choice) => {
        const asked = choice?.effort ?? entry.effort ?? normalizeEffort(cell('esforco'));
        const name = choice?.model ?? entry.pin ?? config.harnesses?.[entry.harness]?.models?.[level] ?? null;
        const model = exactName(name, { config, harness: entry.harness, effort: asked, used: usedModels(rows) });
        const effort = (accountTool(harnessTool(config, entry.harness)) === 'antigravity' ? modelEffort(model) : null) ?? asked;
        return { harness: entry.harness, model, effort: EFFORTS.includes(effort) ? effort : null, ...(entry.part ? { part: true } : {}) };
      };
      const text = `${cells[role] ?? ''} | ${cell('o que faz')}`;
      const row = {
        title: fold(cells[role] ?? ''), text: fold(text), ids: taskIds(text), only: taskIds(cells[role] ?? ''), max: cell('maximo de'),
        models: [...own, ...spare].flatMap((o) => o.choices).map((c) => c.model).filter((m) => m && !/^\p{L}+$/u.test(m)),
        optionsFor: (task) => own.map(({ entry, choices, refused }) => {
          const [choice] = choicesFor(choices, task);
          return refused || (choices.length && !choice) ? { harness: entry.harness, model: null, effort: null } : resolve(entry, choice);
        }),
        get options() { return this.optionsFor({}); },
        allFor: (task) => [...own, ...spare].filter((o) => !o.refused)
          .flatMap(({ entry, choices }) => (choices.length ? (task ? choicesFor(choices, task) : choices) : [null]).map((c) => resolve(entry, c))),
      };
      const roles = rolesOf(cells[role] ?? '');
      for (const name of roles.length ? roles : [null]) rows.push(Object.defineProperties({ role: name }, Object.getOwnPropertyDescriptors(row)));
    }
  }
  return rows;
}

export const runnable = (option) => Boolean(option?.model && option?.effort && !option.part);

// The row of the reviewer of one task: the one that names the task, then the one of its class, then the
// general one. A task no row covers (`INT`, `FIX`) goes to the first reviewer of another maker than the
// builder's (`builder` is the task's `Harness e modelo`), then to the first row. A row whose role names only
// other tasks is never taken for a planned one (`T`). `last`: the last review the task may have, which has
// its own row in some plans.
export function reviewerRow(rows, config, { ids, cls, last = false, builder = null }) {
  const names = (r) => ids.some((id) => r.ids.has(id));
  const planned = ids.some((id) => id.startsWith('T-'));
  const open = rows.filter((r) => !planned || !r.only.size || ids.some((id) => r.only.has(id)));
  const covering = (role) => {
    const own = open.filter((r) => r.role === role);
    return own.find(names) ?? own.find((r) => CLASS_WORDS[cls].test(r.title)) ?? own.find((r) => classOf(r.title) === null && !r.ids.size);
  };
  const others = open.filter((r) => r.role === 'task-reviewer');
  const maker = builderMaker(rows, config, builder, cls);
  const independent = (r) => maker !== null && runnable(r.options[0]) && makerOf(config, r.options[0].harness, r.options[0].model) !== maker;
  return (last ? covering('task-reviewer-last') : null) ?? covering('task-reviewer') ?? others.find(independent) ?? others[0] ?? null;
}

// The options of that row for the task, in the order of the plan.
export const reviewerFor = (rows, config, task) => reviewerRow(rows, config, task)?.optionsFor(task) ?? [];

// The options of a review of the whole delivery (`final-reviewer`, `pr-reviewer`), from its only row. Two
// rows split the review by part, which no single call can stand for.
export function wholeReviewer(rows, role) {
  const own = rows.filter((r) => r.role === role);
  return own.length === 1 ? own[0].options : [];
}

// The model of a level (`forte`, `medio`) on the harness of a planned option, at the planned effort. Only a
// model the plan or the config names exactly; the planned one when there is none.
export function modelAt(rows, config, { harness, model, effort }, level) {
  const name = config.harnesses?.[harness]?.models?.[level];
  return exactName(name, { config, harness, effort, used: [model, ...usedModels(rows)].filter(Boolean) }) ?? model;
}

// The number a `Máximo de revisões` cell gives to a class (`padrão 3, arriscada 4`, `3 nas arriscadas, 2 nas
// mecânicas`), or its lone number.
function maxIn(cell, cls) {
  const isNumber = (w) => /^\d/.test(w);
  const text = fold(cell).replace(/\b(?:t|int|fix|ci)-\d+/g, ' ');
  if (classOf(text) === null) {
    const numbers = plain(text).match(/\d+/g) ?? [];
    return numbers.length === 1 ? Number(numbers[0]) : null;
  }
  const words = text.match(/\d+|\b(?:mecanic[ao]s?|mechanical|padrao|standard|arriscad[ao]s?|risky)\b/g);
  const i = words.findIndex((w) => CLASS_WORDS[cls].test(w));
  if (i < 0) return null;
  const number = (isNumber(words[0]) ? words.slice(0, i).reverse() : words.slice(i)).find(isNumber);
  return number === undefined ? null : Number(number);
}

// The maximum of reviews of a class: the plan's implementer row of that class, its general row, the
// reviewer's row, then `review.task_rounds` of the config.
export function maxReviews(rows, config, cls) {
  const builders = rows.filter((r) => r.role === 'implementer');
  const ordered = [...buildersOf(rows, cls), ...builders.filter((r) => classOf(r.text) === null),
    ...rows.filter((r) => r.role === 'task-reviewer')];
  for (const r of ordered) {
    const n = maxIn(r.max, cls);
    if (n) return n;
  }
  return config.review?.task_rounds?.[cls] ?? DEFAULT_ROUNDS[cls];
}

// What the plan approved for a reviewer on this harness, to compare with a call: the entry with the
// same model and effort when there is one, else the first of the role. null when the plan lists none.
// `task` (`reviewedTask`) keeps only what the plan gives to that task, in its usual and its last review; a
// harness the plan does not give to it is compared with the whole role.
export function plannedReviewer(plan, config, agent, { names, model, effort, task = null }) {
  const role = roleOf(agent);
  const rows = agentRows(plan, config);
  const listed = (from, of) => from.flatMap((r) => r.allFor(of)).filter((o) => names.includes(o.harness) && o.effort).map(({ part, ...o }) => o);
  const own = task && role === 'task-reviewer' ? [false, true].map((last) => reviewerRow(rows, config, { ...task, last })).filter(Boolean) : [];
  const forTask = listed([...new Set(own)], task);
  const options = forTask.length ? forTask : listed(rows.filter((r) => r.role === role || (role === 'task-reviewer' && r.role === 'task-reviewer-last')));
  return options.find((o) => o.effort === effort && o.model === model) ?? options.find((o) => o.effort === effort) ?? options[0] ?? null;
}

const externalReview = (plan) => /^\s*(?:revisao externa|modo de revisao|handoff)\s*:\s*(.*)$/m.exec(fold(plan).replace(/[*`]/g, ''))?.[1] ?? '';

// The mode of the external review the plan records in `**Revisão externa:**`.
export const planMode = (plan) => /\b(pr|repositorio|pacote)\b/.exec(externalReview(plan))?.[1] ?? 'pr';

// Whether an agent reviews the delivery's PR: the config says so and the plan records no other way.
function agentReviewsPr(plan, config) {
  const line = externalReview(plan);
  const otherWay = /\bdispensad[ao]\b/.test(line) || (/\bpessoa\b/.test(line) && !/\b(?:agente|ambos)\b/.test(line));
  return ['agente', 'ambos'].includes(config.review?.pr?.reviewer) && planMode(plan) === 'pr' && !otherWay;
}

// What a plan would leave without a ready call: the tasks and the reviewer roles whose first choice the
// engine cannot read (or, for a review every delivery has, with no row), and the reserves it would skip.
// `tasks` come from the plan ({ id, classe, harness }).
export function unreadReviewers(plan, config, tasks) {
  const rows = agentRows(plan, config);
  const reserves = new Set();
  const unread = (options) => {
    if (!runnable(options[0])) return true;
    for (const o of options) if (!runnable(o)) reserves.add(o.harness);
    return false;
  };
  const asked = ({ id, classe, harness }) => ({ ids: [id], cls: classOf(classe) ?? 'standard', builder: harness });
  const lastUnread = (task) => {
    const row = reviewerRow(rows, config, { ...asked(task), last: true });
    return row?.role === 'task-reviewer-last' && unread(row.optionsFor(asked(task)));
  };
  const required = { 'final-reviewer': tasks.length > 0, 'pr-reviewer': tasks.length > 0 && agentReviewsPr(plan, config) };
  return {
    tasks: tasks.filter((task) => unread(reviewerFor(rows, config, asked(task)))).map(({ id }) => id),
    roles: [
      ...(tasks.filter(lastUnread).length ? ['task-reviewer-last'] : []),
      ...Object.keys(required).filter((role) => (required[role] || rows.some((r) => r.role === role)) && unread(wholeReviewer(rows, role))),
    ],
    reserves: [...reserves],
  };
}

const UNREAD = { tasks: 'plan.unread_tasks', roles: 'plan.unread_roles', reserves: 'plan.unread_reserves' };

// The same as warnings of plan-freshness and approve-plan: { agents, messages }, `agents` null when all is read.
export function agentWarnings(plan, config, tasks) {
  const agents = unreadReviewers(plan, config, tasks);
  const messages = Object.keys(UNREAD).filter((k) => agents[k].length).map((k) => ({ key: UNREAD[k], params: { names: agents[k].join(', ') } }));
  return { agents: messages.length ? agents : null, messages };
}
