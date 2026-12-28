// The agents table of a plan, in the forms planners really write it: who reviews each task, with which
// model and effort, and what the engine says when it cannot tell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentRows, builderMaker, maxReviews, modelAt, plannedReviewer, reviewerFor, rolesOf, taskIds, unreadReviewers } from '../skills/baco-sdd/scripts/ops/lib/planagents.mjs';

const config = {
  harnesses: {
    codex: { models: { forte: 'astra', medio: 'sol', leve: 'luna' } },
    'claude-code': { models: { forte: 'opus', medio: 'sonnet', leve: 'haiku' } },
    antigravity: { models: { forte: 'neon', medio: 'neon', leve: 'hydrogen' } },
    'antigravity-claude': { tool: 'antigravity', models: { forte: 'opus', medio: 'sonnet' } },
  },
};
const HEAD = '| Papel | O que faz | Nível | Harness | Modelo e esforço | Máximo de revisões |\n|---|---|---|---|---|---|\n';
const plan = (...rows) => `# Plano | ENT-001 loja\n\n## Agentes desta entrega\n\n${HEAD}${rows.map((r) => `| ${r.join(' | ')} |\n`).join('')}\n## Faixas\n`;
const row = (harness, models, { role = 'revisor de tarefa', what = 'revisa cada tarefa', level = 'medio', max = '3' } = {}) => [role, what, level, harness, models, max];
const shown = (options) => options.map((o) => `${o.harness} ${o.model} ${o.effort}`);
const review = (text, { id = 'T-001', cls = 'standard', last = false, builder } = {}) => shown(reviewerFor(agentRows(text, config), config, { ids: [id], cls, last, builder }));

test('roles: the name of the role is found in any of the ways a plan writes it', () => {
  const cases = {
    'revisor de tarefa': ['task-reviewer'],
    'revisor de tarefa do back-end (T-001 a T-006)': ['task-reviewer'],
    'Revisor de tarefa, telas (`task_reviewer`)': ['task-reviewer'],
    'revisor de tarefa do que o Claude construiu (`T-001`, `T-002`)': ['task-reviewer'],
    'revisão por tarefa': ['task-reviewer'],
    'task_reviewer, inclusive última': ['task-reviewer'],
    task_reviewer_last: ['task-reviewer-last'],
    'revisor da última revisão da tarefa': ['task-reviewer-last'],
    'revisor final (`final_reviewer`)': ['final-reviewer'],
    'revisor final (todas as tarefas)': ['final-reviewer'],
    'revisor final e do PR': ['final-reviewer', 'pr-reviewer'],
    'Revisor do PR (dividido por parte)': ['pr-reviewer'],
    '`pr_reviewer`': ['pr-reviewer'],
    'baco:pr-reviewer': ['pr-reviewer'],
    'implementador back-end, arriscada (`backend`)': ['implementer'],
    'implementer-risky': ['implementer'],
    'triagem do CI e validador do aceite': [],
    simplificador: [],
  };
  for (const [text, roles] of Object.entries(cases)) assert.deepEqual(rolesOf(text), roles, text);
});

test('task IDs: a range names every task in it', () => {
  const ids = (text) => [...taskIds(text)];
  assert.deepEqual(ids('`T-001`, `T-003` a `T-005` e INT-02'), ['T-001', 'T-003', 'T-004', 'T-005', 'INT-02']);
  assert.deepEqual(ids('T-001–T-003'), ['T-001', 'T-002', 'T-003']);
  assert.deepEqual(ids('T-001 a 3 pessoas'), ['T-001']);
});

test('one row: reserves by comma or semicolon, account notes and pinned reserves', () => {
  const full = ['codex gpt-9-astra high', 'antigravity gemini-8-neon-high high', 'antigravity gemini-8-carbon-low low'];
  assert.deepEqual(review(plan(row('`codex` (2 contas); reservas: `antigravity`, `antigravity/carbon@baixo`', '`gpt-9-astra`, alto; `gemini-8-neon-high`; `gemini-8-carbon-low`'))), full);
  assert.deepEqual(review(plan(row('codex; reserva: antigravity; reserva: antigravity/carbon@baixo', 'gpt-9-astra, high; reserva: gemini-8-neon-high; gemini-8-carbon-low'))), full);
  assert.deepEqual(review(plan(row('`codex` (2 contas); reservas: `antigravity` Gemini (4 contas*), `antigravity/carbon@baixo` (4 contas, menos independente)',
    '`codex`: `gpt-9-astra`, `high`; reservas: `antigravity`: `gemini-8-neon-high`; `antigravity`: `gemini-8-carbon-low`'))), full);
  assert.deepEqual(review(plan(row('codex (2), antigravity (4), antigravity (4), com a divisão abaixo', 'gpt-9-astra high, gemini-8-neon-high, gemini-8-carbon-low'))), full);
  // The list whole in the Harness column, as references/planning.md shows it.
  assert.deepEqual(review(plan(row('`antigravity (4 contas): gemini-8-neon-high; reserva: claude-code: opus, baixo`', 'conforme a lista'))),
    ['antigravity gemini-8-neon-high high', 'claude-code opus low']);
  assert.deepEqual(review(plan(row('`claude-code` (subagente do condutor)', '`sonnet` (`claude-sonnet-9-1`), alto'))), ['claude-code sonnet high']);
  assert.deepEqual(review(plan(row('claude-code', 'opus/sonnet, medio'))), ['claude-code opus medium']);
});

test('what a note says is never read as a harness or a model', () => {
  assert.deepEqual(review(plan(row('antigravity (claude-code não entra: mesma família; codex fora desde ontem, por decisão)', 'gemini-8-neon-high'))), ['antigravity gemini-8-neon-high high']);
  assert.deepEqual(review(plan(row('claude-code; codex fora desde ontem', 'opus, alto'))), ['claude-code opus high']);
  assert.deepEqual(review(plan(row('`codex`, que não escreveu nada; reserva se `codex` ficar sem cota: uma por parte, back-end com `antigravity`', '`gpt-9-astra`, alto'))), ['codex gpt-9-astra high']);
  // Nothing readable: no model at all, never a word of the sentence.
  for (const models of ['conforme a lista', 'o do papel', '-', '']) {
    assert.deepEqual(review(plan(row('opencode', models))), ['opencode null null'], models);
  }
});

test('rows by task, by class and by part choose the reviewer of each task', () => {
  const parts = plan(
    row('codex', 'gpt-9-sol, alto', { role: 'revisor de tarefa do que o Claude construiu (`T-001` a `T-004`)' }),
    row('claude-code; reserva: claude-code/fable@baixo', '`T-005`: sonnet, high; `T-006` e `T-007`: opus, high; reserva: fable, low', { role: 'revisor de tarefa', what: 'revisa `T-005` a `T-007`' }),
  );
  assert.deepEqual(review(parts, { id: 'T-003' }), ['codex gpt-9-sol high']);
  assert.deepEqual(review(parts, { id: 'T-005' }), ['claude-code sonnet high', 'claude-code fable low']);
  assert.deepEqual(review(parts, { id: 'T-007' }), ['claude-code opus high', 'claude-code fable low']);
  const classes = plan(row('antigravity; reserva: codex', 'gemini-8-neon-high nas arriscadas, gemini-8-neon-medium na padrão, gemini-8-hydrogen-low na mecânica; reserva: gpt-9-sol, high nas arriscadas e medium nas demais'));
  assert.deepEqual(review(classes, { cls: 'risky' }), ['antigravity gemini-8-neon-high high', 'codex gpt-9-sol high']);
  assert.equal(review(classes, { cls: 'standard' })[0], 'antigravity gemini-8-neon-medium medium');
  assert.equal(review(classes, { cls: 'mechanical' })[0], 'antigravity gemini-8-hydrogen-low low');
  const own = plan(row('claude-code', 'opus, high nas arriscadas; sonnet, medium nas padrão'));
  assert.deepEqual([review(own, { cls: 'risky' }), review(own, { cls: 'standard' })], [['claude-code opus high'], ['claude-code sonnet medium']]);
  // The first of two alternatives; the other is still a planned one.
  const two = plan(row('codex', '`gpt-9-astra`, high (1ª revisão) / `gpt-9-sol`, medium (conferência)'));
  assert.deepEqual(review(two), ['codex gpt-9-astra high']);
  assert.deepEqual(plannedReviewer(two, config, 'task-reviewer', { names: ['codex'], model: 'gpt-9-sol', effort: 'medium' }), { harness: 'codex', model: 'gpt-9-sol', effort: 'medium' });
});

test('a list by task has no choice for a planned task it leaves out; a fix, born later, takes the first', () => {
  const listed = plan(row('claude-code', '`T-001`: sonnet, alto; `T-002`: opus, baixo'));
  assert.deepEqual(review(listed, { id: 'T-002' }), ['claude-code opus low']);
  assert.deepEqual(review(listed, { id: 'T-003' }), ['claude-code null null']);
  assert.deepEqual(review(listed, { id: 'FIX-01' }), ['claude-code sonnet high']);
  assert.deepEqual(review(plan(row('claude-code', '`T-001`: sonnet, alto; demais: opus, baixo')), { id: 'T-003' }), ['claude-code opus low']);
});

test('a model written in the Harness column is called only by a tool that runs it, and keeps the split by part', () => {
  assert.deepEqual(review(plan(row('codex: opus, alto', 'conforme a lista'))), ['codex null null']);
  assert.deepEqual(review(plan(row('codex: claude-opus-5-5-high', 'conforme a lista'))), ['codex null null']);
  assert.deepEqual(review(plan(row('claude-code: gpt-9-sol, alto; reserva: antigravity: gpt-9-sol, alto; reserva: codex: gpt-9-sol, alto', '-', { level: '-' }))),
    ['claude-code null null', 'antigravity null null', 'codex gpt-9-sol high']);
  assert.deepEqual(review(plan(row('antigravity: claude-opus-5-5-high; reserva: claude-code: opus, alto', 'conforme a lista'))),
    ['antigravity claude-opus-5-5-high high', 'claude-code opus high']);
  const [split] = agentRows(plan(row('back-end: codex: gpt-9-sol, alto; front-end: claude-code: opus, alto', 'conforme a lista', { role: 'revisor final' })), config);
  assert.deepEqual(split.options.map((o) => [o.harness, o.model, o.part]), [['codex', 'gpt-9-sol', true], ['claude-code', 'opus', true]]);
});

test('a model the plan wrote and its tool cannot run is never replaced by the one of the level', () => {
  const exact = { harnesses: { ...config.harnesses, antigravity: { models: { medio: 'gemini-8-neon-high' } } } };
  const read = (...rows) => shown(reviewerFor(agentRows(plan(...rows), exact), exact, { ids: ['T-001'], cls: 'standard' }));
  for (const [harness, models] of [['antigravity: gpt-9-sol, alto', 'conforme a lista'], ['antigravity', 'gpt-9-sol, alto'], ['antigravity', '`T-001`: gpt-9-sol, alto'],
    ['antigravity: gpt-9-sol', 'alto'], ['antigravity/gpt-9-sol@alto', '-']]) {
    assert.deepEqual(read(row(harness, models)), ['antigravity null null'], `${harness} | ${models}`);
    assert.deepEqual(unreadReviewers(plan(row(harness, models)), exact, [{ id: 'T-001', classe: 'padrão' }]).tasks, ['T-001']);
  }
  // Only the entry it was written for is left without a call: the others keep what the plan gave them.
  for (const [harness, models] of [['claude-code/opus@alto; reserva: antigravity', 'reserva: antigravity: gpt-9-sol, alto'], ['claude-code/opus@alto; reserva: antigravity', 'reserva: gpt-9-sol, alto'],
    ['claude-code: opus, alto; reserva: antigravity: gpt-9-sol', 'alto'], ['claude-code; reserva: antigravity', 'opus, alto; reserva: gpt-9-sol, alto']]) {
    assert.deepEqual(read(row(harness, models)), ['claude-code opus high', 'antigravity null null'], `${harness} | ${models}`);
  }
  // What comes after `reserva:` in the model cell is never of the first entry, not even the refusal.
  const strong = { harnesses: { ...exact.harnesses, codex: { models: { medio: 'gpt-9-astra' } } } };
  for (const [harness, models, expected] of [['antigravity; reserva: claude-code', 'alto; reserva: gpt-9-sol, alto', ['antigravity gemini-8-neon-high high', 'claude-code null null']],
    ['antigravity; reserva: claude-code', 'reserva: gpt-9-sol, alto', ['antigravity gemini-8-neon-high high', 'claude-code null null']],
    ['antigravity; reserva: claude-code', 'gpt-9-sol, alto; reserva: opus, alto', ['antigravity null null', 'claude-code opus high']],
    ['codex: alto; reserva: codex/sol@baixo', 'reserva: gpt-9-sol, baixo', ['codex gpt-9-astra high', 'codex gpt-9-sol low']],
    ['codex; reserva: antigravity', 'gpt-9-sol, alto; reserva: codex: gpt-9-luna, baixo', ['codex gpt-9-sol high', 'antigravity gemini-8-neon-high high']],
    // The two cells in different orders: what the reserve leaves is of the first entry.
    ['codex; reserva: claude-code', 'opus, alto; reserva: gpt-9-sol, alto', ['codex gpt-9-sol high', 'claude-code opus high']],
    ['claude-code; reserva: antigravity', 'gemini-8-neon-high; reserva: opus, alto', ['claude-code opus high', 'antigravity gemini-8-neon-high high']]]) {
    assert.deepEqual(shown(reviewerFor(agentRows(plan(row(harness, models)), strong), strong, { ids: ['T-001'], cls: 'standard' })), expected, `${harness} | ${models}`);
  }
  assert.deepEqual(read(row('codex', 'reserva: gpt-9-sol, alto')), ['codex gpt-9-sol high'], 'the only entry there is');
  // An effort alone beside the harness goes with the model of the other cell, not with the one of the level.
  for (const [harness, models, expected] of [['codex: alto', 'gpt-9-sol', ['codex gpt-9-sol high']], ['codex: alto', 'gpt-9-sol, baixo; reserva: gemini-8-neon-high', ['codex gpt-9-sol low']],
    ['codex: alto; reserva: claude-code: medio', 'gpt-9-sol; opus', ['codex gpt-9-sol high', 'claude-code opus medium']], ['codex: alto, gpt-9-sol', '-', ['codex gpt-9-sol high']], ['codex: alto', 'opus', ['codex null null']]]) {
    assert.deepEqual(read(row(harness, models, { level: 'forte' })), expected, `${harness} | ${models}`);
  }
  // With no model written for it, the level gives one; so does a reserve next to a valid choice.
  assert.deepEqual(read(row('antigravity', 'conforme a lista')), ['antigravity gemini-8-neon-high high']);
  assert.deepEqual(read(row('antigravity: baixo', '-')), ['antigravity gemini-8-neon-high high'], 'the effort is in the name');
  assert.deepEqual(read(row('antigravity; reserva: claude-code', 'reserva: claude-code: gpt-9-sol, alto')), ['antigravity gemini-8-neon-high high', 'claude-code null null']);
  assert.deepEqual(read(row('codex; reserva: antigravity', 'gpt-9-sol, alto')), ['codex gpt-9-sol high', 'antigravity gemini-8-neon-high high']);
});

test('the first tool keeps its model whether the cell says `principal:`, a number or nothing', () => {
  const want = ['claude-code opus high', 'claude-code sonnet low'];
  for (const cell of ['principal: opus, alto; reserva: sonnet, baixo', '1. opus, alto; 2. sonnet, baixo', 'opus, alto; depois sonnet, baixo', 'opus, alto; sonnet, baixo'])
    assert.deepEqual(review(plan(row('claude-code; reserva: claude-code', cell))), want, cell);
});

test('a family in the Harness column takes the effort the model column gives alone', () => {
  const used = row('codex', 'gpt-9-sol, alto; gpt-9-astra, alto', { role: 'implementador' });
  assert.deepEqual(review(plan(used, row('codex/sol; reserva: claude-code', 'alto; reserva: opus, baixo'))), ['codex gpt-9-sol high', 'claude-code opus low']);
  assert.deepEqual(review(plan(used, row('claude-code; reserva: codex/sol', 'opus, alto; reserva: baixo'))), ['claude-code opus high', 'codex gpt-9-sol low']);
  assert.deepEqual(review(plan(used, row('codex/sol; reserva: codex/astra', 'alto; reserva: gpt-9-astra, baixo'))), ['codex gpt-9-sol high', 'codex gpt-9-astra low']);
});

test('what the model column says again of a tool that has its own model is not for the other one', () => {
  const used = row('codex', 'gpt-9-sol, alto; gpt-9-astra, alto', { role: 'implementador' });
  assert.deepEqual(review(plan(used, row('codex/sol@alto; reserva: claude-code: fable, baixo', 'reserva: baixo'))), ['codex gpt-9-sol high', 'claude-code fable low']);
  assert.deepEqual(review(plan(used, row('codex: gpt-9-sol, alto; reserva: codex', 'gpt-9-sol, alto; reserva: gpt-9-astra, baixo'))), ['codex gpt-9-sol high', 'codex gpt-9-astra low']);
  assert.deepEqual(review(plan(used, row('codex: gpt-9-sol, alto; reserva: codex', 'gpt-9-astra, baixo'))), ['codex gpt-9-sol high', 'codex gpt-9-astra low']);
  assert.deepEqual(review(plan(used, row('codex: gpt-9-sol; reserva: claude-code', 'alto; reserva: opus, baixo'))), ['codex gpt-9-sol high', 'claude-code opus low']);
});

test('a tool that has its model and effort leaves a value another one still needs', () => {
  const used = row('codex', 'gpt-9-sol, alto; gpt-9-astra, alto', { role: 'implementador' });
  const read = (harness, models, id = 'T-001', cls = 'standard') => review(plan(used, row(harness, models)), { id, cls });
  for (const [id, effort] of [['T-001', 'low'], ['T-002', 'medium']])
    assert.deepEqual(read('claude-code/opus@alto; reserva: codex', 'T-001: baixo; T-002: médio', id), ['claude-code opus high', `codex gpt-9-sol ${effort}`]);
  assert.deepEqual(read('claude-code/opus@alto; reserva: codex', 'arriscada: médio; demais: baixo', 'T-001', 'risky'), ['claude-code opus high', 'codex gpt-9-sol medium']);
  assert.deepEqual(read('antigravity; reserva: claude-code: opus, alto; reserva: codex', 'gemini-8-neon-high; reserva: baixo'), ['antigravity gemini-8-neon-high high', 'claude-code opus high', 'codex gpt-9-sol low']);
  // The list that gives the effort of its own model, by task or by class, is its own.
  assert.deepEqual(read('claude-code: opus; reserva: codex', 'T-001: opus, alto; T-002: opus, médio; baixo', 'T-002'), ['claude-code opus medium', 'codex gpt-9-sol low']);
  assert.deepEqual(read('claude-code: opus; reserva: codex', 'arriscada: alto; demais: médio; reserva: baixo'), ['claude-code opus medium', 'codex gpt-9-sol low']);
  assert.deepEqual(read('claude-code: opus; reserva: claude-code', 'alto; opus, baixo'), ['claude-code opus high', 'claude-code opus low']);
});

// Every pair of tools, in each way the README of the engine lets a plan write them, with the answer known
// from what was written: no form may lose a model or an effort, or give it to the other tool.
test('two tools and their models are read the same in every form a plan may write them', () => {
  const known = {
    codex: { family: 'sol', model: 'gpt-9-sol', level: 'sol' },
    'claude-code': { family: 'opus', model: 'opus', level: 'sonnet' },
  };
  const other = { codex: { family: 'astra', model: 'gpt-9-astra', level: 'sol' }, 'claude-code': { family: 'fable', model: 'fable', level: 'sonnet' } };
  const inTool = (h, { family, model }, effort) => [
    { text: h }, { text: `${h} (2 contas)` }, { text: `${h}/${family}`, model }, { text: `${h}/${family}@${effort}`, model, effort },
    { text: `${h}: ${effort}`, effort, colon: true }, { text: `${h}: ${model}`, model, colon: true }, { text: `${h}: ${model}, ${effort}`, model, effort, colon: true },
  ];
  const inModel = ({ model }, effort) => [{ text: `${model}, ${effort}`, model, effort }, { text: model, model }, { text: effort, effort }];
  const joins = {
    semicolon: (a, b) => `${a}; ${b}`, reserve: (a, b) => `${a}; reserva: ${b}`, main: (a, b) => `principal: ${a}; reserva: ${b}`,
    numbers: (a, b) => `1. ${a}; 2. ${b}`, then: (a, b) => `${a}; depois ${b}`,
  };
  const used = row('codex', 'gpt-9-sol, alto; gpt-9-astra, alto', { role: 'implementador' });
  const answer = (h, tool, cell, { level }) => {
    const effort = (tool.model && tool.colon ? tool.effort : null) ?? cell.effort ?? tool.effort;
    return `${h} ${tool.model ?? cell.model ?? (h === 'codex' ? `gpt-9-${level}` : level)} ${{ alto: 'high', baixo: 'low' }[effort] ?? null}`;
  };
  const wrong = [];
  let read = 0;
  for (const a of Object.keys(known)) for (const b of Object.keys(other)) {
    for (const ta of inTool(a, known[a], 'alto')) for (const tb of inTool(b, other[b], 'baixo')) for (const [name, joinTools] of Object.entries({ ...joins, comma: (x, y) => `${x}, ${y}` })) {
      if (name === 'comma' && (ta.colon || tb.colon)) continue;
      for (const ma of inModel(known[a], 'alto')) for (const mb of inModel(other[b], 'baixo')) for (const joinModels of Object.values(joins)) {
        const cells = [joinTools(ta.text, tb.text), joinModels(ma.text, mb.text)];
        const got = review(plan(used, row(...cells))).join('; ');
        const want = `${answer(a, ta, ma, known[a])}; ${answer(b, tb, mb, other[b])}`;
        read += 1;
        if (got !== want) wrong.push(`${cells.join(' | ')}: ${got}, not ${want}`);
      }
    }
  }
  assert.ok(read > 30000, String(read));
  assert.deepEqual(wrong.slice(0, 5), []);
});

test('a list by class or by task of one tool, of the other or of both is read in every form', () => {
  const used = row('codex', 'gpt-9-sol, alto; gpt-9-astra, alto', { role: 'implementador' });
  const effort = { alto: 'high', médio: 'medium', baixo: 'low' };
  const tools = {
    'claude-code': [{ text: 'claude-code' }, { text: 'claude-code/opus', model: 'opus' }, { text: 'claude-code: opus', model: 'opus' }, { text: 'claude-code: opus, alto', model: 'opus', effort: 'alto' }],
    codex: [{ text: 'codex' }, { text: 'codex/astra', model: 'gpt-9-astra' }, { text: 'codex/astra@baixo', model: 'gpt-9-astra', weak: 'baixo' }, { text: 'codex: gpt-9-astra', model: 'gpt-9-astra' }],
  };
  // What each cell gives to T-001 (risky) and to T-002 (standard).
  const cells = (model, one) => [
    { text: `${model}, ${one}`, model, efforts: [one, one] }, { text: one, efforts: [one, one] },
    ...[['arriscada', 'demais'], ['T-001', 'T-002']].flatMap(([a, b]) => [
      { list: a, text: `${a}: ${model}, ${one}; ${b}: ${model}, médio`, model, efforts: [one, 'médio'] },
      { list: a, text: `${a}: ${one}; ${b}: médio`, efforts: [one, 'médio'] },
    ]),
  ];
  const joins = [(a, b) => `${a}; ${b}`, (a, b) => `${a}; reserva: ${b}`, (a, b) => `principal: ${a}; reserva: ${b}`, (a, b) => `1. ${a}; 2. ${b}`];
  const answer = (h, tool, cell, n) => `${h} ${tool.model ?? cell.model ?? { codex: 'gpt-9-sol', 'claude-code': 'sonnet' }[h]} ${effort[tool.effort ?? cell.efforts[n] ?? tool.weak]}`;
  const wrong = [];
  let read = 0;
  for (const [a, b] of [['claude-code', 'codex'], ['codex', 'claude-code']]) for (const ta of tools[a]) for (const tb of tools[b]) {
    for (const ma of cells(ta.model ?? { codex: 'gpt-9-astra', 'claude-code': 'opus' }[a], 'alto')) for (const mb of cells(tb.model ?? { codex: 'gpt-9-astra', 'claude-code': 'opus' }[b], 'baixo')) joins.forEach((join, i) => {
      if (i === 0 && ma.list && mb.list && ma.list !== mb.list) return; // one list by class and by task
      const pair = [`${ta.text}; reserva: ${tb.text}`, join(ma.text, mb.text)];
      ['risky', 'standard'].forEach((cls, n) => {
        const got = review(plan(used, row(...pair)), { id: `T-00${n + 1}`, cls }).join('; ');
        const want = `${answer(a, ta, ma, n)}; ${answer(b, tb, mb, n)}`;
        read += 1;
        if (got !== want) wrong.push(`${pair.join(' | ')} (${cls}): ${got}, not ${want}`);
      });
    });
  }
  assert.ok(read > 8000, String(read));
  assert.deepEqual(wrong.slice(0, 5), []);
});

test('a row whose role names other tasks is not for a planned one, neither by class nor as the first row', () => {
  const each = plan(row('claude-code', 'sonnet, alto', { role: 'revisor de tarefa (T-001)' }), row('codex', 'gpt-9-sol, alto', { role: 'revisor de tarefa (T-002)' }));
  assert.deepEqual(review(each, { id: 'T-002' }), ['codex gpt-9-sol high']);
  assert.deepEqual(review(each, { id: 'T-003' }), []);
  assert.deepEqual(unreadReviewers(each, config, [{ id: 'T-001' }, { id: 'T-003' }]).tasks, ['T-003']);
  assert.deepEqual(review(each, { id: 'FIX-01', builder: 'claude-code: opus, alto' }), ['codex gpt-9-sol high'], 'a fix is born later');
  // Tasks only mentioned in what the row does leave it as it was.
  const noted = plan(row('codex', 'gpt-9-sol, alto', { what: 'revisa cada tarefa; na T-007 confere a migração' }));
  assert.deepEqual(review(noted, { id: 'T-003' }), ['codex gpt-9-sol high']);
  // Mentioned beside a role that names another task, it is not the one the row is for.
  const beside = row('codex', 'gpt-9-sol, alto', { role: 'revisor de tarefa (T-002)', what: 'revisa a integração com a T-001' });
  assert.deepEqual(review(plan(beside, row('claude-code', 'sonnet, alto', { role: 'revisor de tarefa (T-001)' })), { id: 'T-001' }), ['claude-code sonnet high']);
  assert.deepEqual([review(plan(beside), { id: 'T-001' }), review(plan(beside), { id: 'T-002' })], [[], ['codex gpt-9-sol high']]);
  const usual = row('codex', 'gpt-9-sol, alto');
  const last = plan(usual, row('antigravity', 'gemini-8-neon-high', { role: 'task_reviewer_last padrão (T-001)' }));
  assert.deepEqual(review(last, { id: 'T-001', last: true }), ['antigravity gemini-8-neon-high high']);
  assert.deepEqual(review(last, { id: 'T-002', last: true }), ['codex gpt-9-sol high']);
});

test('a finding task says who builds it by its class, and the plan says which maker that is', () => {
  const indirect = 'o que o plano dá aos implementadores da classe';
  const reviewers = [row('claude-code', 'sonnet, alto', { role: 'revisor de tarefa (T-001)' }), row('codex', 'gpt-9-sol, alto', { role: 'revisor de tarefa (T-002)' })];
  const builders = (standard) => [row('claude-code', 'opus, alto', { role: 'implementador padrão' }), row('codex', 'gpt-9-astra, alto', { role: 'implementador arriscada' }), ...standard];
  const fix = (cls, ...standard) => review(plan(...builders(standard), ...reviewers), { id: 'FIX-01', cls, builder: indirect });
  assert.deepEqual(fix('standard'), ['codex gpt-9-sol high']);
  assert.deepEqual(fix('risky'), ['claude-code sonnet high']);
  // Builders of two makers for the class: the plan does not tell which one, so nothing is assumed.
  assert.deepEqual(fix('standard', row('antigravity', 'gemini-8-neon-high', { role: 'implementador front-end, padrão' })), ['claude-code sonnet high']);
  const rows = (...list) => agentRows(plan(...list), config);
  assert.equal(builderMaker(rows(row('claude-code', 'opus, alto', { role: 'implementador' })), config, indirect, 'risky'), 'claude');
  assert.equal(builderMaker(rows(row('antigravity', 'gemini-8-neon-high', { role: 'implementador' })), config, indirect, 'risky'), 'gemini');
  assert.equal(builderMaker(rows(...builders([])), config, 'a definir', 'risky'), null);
  assert.equal(builderMaker([], config, 'codex: gpt-9-sol, alto', 'risky'), 'openai');
});

test('a task no row names goes to a reviewer of another maker, then to the first row', () => {
  const parts = plan(
    row('antigravity', 'gemini-8-neon-high', { role: 'revisor de tarefa do back-end (T-001 a T-004)' }),
    row('claude-code', 'sonnet, high', { role: 'revisor de tarefa do front-end (T-005, FIX e INT de tela)' }),
  );
  assert.deepEqual(review(parts, { id: 'INT-01', builder: 'antigravity: gemini-8-neon-high' }), ['claude-code sonnet high']);
  assert.deepEqual(review(parts, { id: 'INT-01', builder: 'claude-code: opus, alto' }), ['antigravity gemini-8-neon-high high']);
  assert.deepEqual(review(parts, { id: 'INT-01' }), ['antigravity gemini-8-neon-high high']);
  // The row of a task is the plan's word, even with the builder's own maker.
  assert.deepEqual(review(parts, { id: 'T-005', builder: 'claude-code: opus, alto' }), ['claude-code sonnet high']);
  assert.deepEqual(review(plan()), []);
});

test('the last review has its own row only when the plan gives it one', () => {
  const usual = row('codex', 'gpt-9-sol, alto');
  const last = row('antigravity', 'gemini-8-neon-high', { role: 'revisor da última revisão da tarefa' });
  assert.deepEqual([review(plan(usual, last)), review(plan(usual, last), { last: true })], [['codex gpt-9-sol high'], ['antigravity gemini-8-neon-high high']]);
  const both = plan(row('codex', 'gpt-9-sol, alto', { role: 'task_reviewer, inclusive última' }));
  assert.deepEqual([review(both), review(both, { last: true })], [['codex gpt-9-sol high'], ['codex gpt-9-sol high']]);
});

test('a level or a pinned family becomes the exact model the plan uses, never the name of the family', () => {
  const pr = row('codex', 'gpt-9-astra, alto', { role: 'revisor do PR', level: 'forte' });
  assert.deepEqual(review(plan(row('codex', 'alto', { level: 'forte' }), pr)), ['codex gpt-9-astra high']);
  assert.deepEqual(review(plan(row('codex', 'alto', { level: 'medio' }), pr)), ['codex null high'], 'no model of that family in the plan');
  assert.deepEqual(review(plan(row('antigravity/carbon@baixo', '-'), row('antigravity', 'gemini-8-carbon-low', { role: 'redator' }), row('antigravity', 'gemini-8-neon-high', { role: 'planner' }))), ['antigravity gemini-8-carbon-low low']);
  // A config with exact names keeps them.
  const exact = { harnesses: { codex: { models: { forte: 'modelo-b' } } } };
  assert.deepEqual(shown(agentRows(plan(row('codex', 'alto', { level: 'forte' })), exact)[0].options), ['codex modelo-b high']);
});

test('modelAt: the model of a level is one the plan uses at the planned effort, else the planned one', () => {
  const rows = agentRows(plan(row('codex; reserva: antigravity', 'gpt-9-sol, alto; gemini-8-neon-high'),
    row('codex', 'gpt-9-astra, medio', { role: 'revisor do PR', level: 'forte' }), row('antigravity', 'gemini-8-hydrogen-low', { role: 'redator' })), config);
  const [codex, antigravity] = rows[0].options;
  assert.equal(modelAt(rows, config, codex, 'forte'), 'gpt-9-astra');
  assert.equal(modelAt(rows, config, codex, 'leve'), 'gpt-9-sol', 'no model of that family in the plan');
  assert.equal(modelAt(rows, config, antigravity, 'forte'), 'gemini-8-neon-high');
  assert.equal(modelAt(rows, config, antigravity, 'leve'), 'gemini-8-neon-high', 'the effort is in the name');
  assert.equal(modelAt(rows, config, { harness: 'claude-code', model: 'sonnet', effort: 'high' }, 'forte'), 'opus');
});

test('the maximum of reviews comes from the row of the builder, then of the reviewer', () => {
  const rows = agentRows(plan(row('codex', 'gpt-9-sol, alto', { max: '3 nas arriscadas, 2 nas mecânicas' })), config);
  assert.deepEqual([maxReviews(rows, config, 'risky'), maxReviews(rows, config, 'mechanical'), maxReviews(rows, config, 'standard')], [3, 2, 3]);
  const built = agentRows(plan(row('claude-code', 'opus, alto', { role: 'implementador, arriscada', what: '`T-001`', max: '5 (`review.task_rounds.risky`)' }), row('codex', 'gpt-9-sol, alto', { max: 'o da tarefa' })), config);
  assert.equal(maxReviews(built, config, 'risky'), 5);
});

test('unreadReviewers: names the tasks, the reviews and the reserves no command could run', () => {
  const tasks = [{ id: 'T-001', classe: 'padrão' }, { id: 'T-002', classe: 'arriscada' }];
  const alone = (...rows) => unreadReviewers(plan(...rows), config, tasks);
  const whole = row('codex', 'gpt-9-astra, alto', { role: 'revisor final e do PR' });
  const unread = (...rows) => (rows.some(([role]) => /final/.test(role)) ? alone(...rows) : alone(...rows, whole));
  const good = row('codex; reserva: antigravity', 'gpt-9-sol, alto; gemini-8-neon-high');
  assert.deepEqual(unread(good), { tasks: [], roles: [], reserves: [] });
  assert.deepEqual(unread(row('codex; reserva: antigravity', 'gpt-9-sol, alto')), { tasks: [], roles: [], reserves: ['antigravity'] });
  assert.deepEqual(unread(row('conforme a conta livre', 'o melhor modelo')), { tasks: ['T-001', 'T-002'], roles: [], reserves: [] });
  assert.deepEqual(unread(row('codex', 'sem modelo', { role: 'revisor de tarefa (T-001)' }), row('claude-code', 'opus, alto', { role: 'revisor de tarefa (T-002)' })), { tasks: ['T-001'], roles: [], reserves: [] });
  assert.deepEqual(unread(), { tasks: ['T-001', 'T-002'], roles: [], reserves: [] });
  // A name of the wrong tool is never called.
  assert.deepEqual(unread(row('codex; reserva: claude-code', 'opus, alto; gpt-9-sol, alto')).tasks, []);
  assert.deepEqual(unread(row('codex', 'opus, alto')).tasks, ['T-001', 'T-002']);
  // One review split by part needs one call per part, which the table alone does not give.
  const split = (role) => row('antigravity no back-end; claude-code no front-end; reservas antigravity/carbon@baixo e claude-code/fable@baixo', 'gemini-8-neon-high no back-end; opus, high no front-end; reservas: gemini-8-carbon-low e fable, low', { role });
  assert.deepEqual(unread(good, split('revisor final'), split('revisor do PR (dividido por parte)')), { tasks: [], roles: ['final-reviewer', 'pr-reviewer'], reserves: [] });
  assert.deepEqual(unread(good, row('parte back-end/API: `antigravity` (4 contas); parte front-end: `codex` (2 contas)', 'back-end: `antigravity`: `gemini-8-neon-high`; front-end: `codex`: `gpt-9-astra`, `high`', { role: 'revisor final e do PR' })).roles, ['final-reviewer', 'pr-reviewer']);
  const half = (part, harness, models) => row(harness, models, { role: `revisor do PR, ${part}` });
  assert.deepEqual(unread(good, half('back-end', 'antigravity', 'gemini-8-neon-high'), half('front-end', 'claude-code', 'opus, alto')).roles, ['pr-reviewer']);
  assert.deepEqual(unread(good, row('codex (2 contas), que não escreveu nada; reserva: uma por parte, back-end com antigravity Gemini e front-end com claude-code; depois antigravity/carbon (back-end) e claude-code/fable (front-end)',
    '`gpt-9-astra`, high; `gemini-8-neon-high` e `opus`, alto; `gemini-8-carbon-low`; `fable`, baixo', { role: 'revisor final (`final_reviewer`)' })), { tasks: [], roles: [], reserves: [] });
});

test('unreadReviewers: the last review without a ready call and a required review without a row are named', () => {
  const tasks = [{ id: 'T-001', classe: 'padrão' }];
  const byAgent = { ...config, review: { pr: { reviewer: 'agente' } } };
  const roles = (cfg, body, list = tasks) => unreadReviewers(body, cfg, list).roles;
  const usual = row('codex', 'gpt-9-sol, alto');
  const whole = row('codex', 'gpt-9-astra, alto', { role: 'revisor final e do PR' });
  const final = row('codex', 'gpt-9-astra, alto', { role: 'revisor final' });
  const last = (models, role = 'revisor da última revisão da tarefa') => row('antigravity', models, { role });
  assert.deepEqual(roles(config, plan(usual, whole, last('neon'))), ['task-reviewer-last']);
  assert.deepEqual(roles(config, plan(usual, whole, last('gemini-8-neon-high'))), []);
  assert.deepEqual(roles(config, plan(usual, whole, last('neon', 'task_reviewer_last (T-009)'))), [], 'a row for another task');
  assert.deepEqual(roles(byAgent, plan(usual)), ['final-reviewer', 'pr-reviewer']);
  assert.deepEqual(roles(byAgent, plan(usual, final)), ['pr-reviewer']);
  assert.deepEqual(roles({ ...config, review: { pr: { reviewer: 'pessoa' } } }, plan(usual, final)), []);
  assert.deepEqual(roles(byAgent, plan(usual), []), [], 'a plan with no task has nothing to review');
  // The plan may record another way for this delivery.
  for (const way of ['dispensada, a pedido da pessoa', 'revisão por pessoa, modo `pr`', 'modo repositório', 'pacote']) {
    assert.deepEqual(roles(byAgent, `**Revisão externa:** ${way}\n\n${plan(usual, final)}`), [], way);
  }
  assert.deepEqual(roles(byAgent, `**Revisão externa:** por agente e depois pessoa, modo \`pr\`\n\n${plan(usual, final)}`), ['pr-reviewer']);
});

test('plannedReviewer: with the task known, only what the plan gives to that task counts', () => {
  const agreed = (text, task, effort, harness = 'codex') => plannedReviewer(text, config, 'task-reviewer', { names: [harness], model: 'gpt-9-sol', effort, task })?.effort;
  const task = (id, cls = 'standard') => ({ ids: [id], cls, builder: null });
  const rows = plan(row('codex', 'gpt-9-sol, alto', { role: 'revisor de tarefa (T-001)' }), row('codex', 'gpt-9-sol, baixo', { role: 'revisor de tarefa (T-002)' }));
  assert.deepEqual([agreed(rows, task('T-001'), 'low'), agreed(rows, task('T-002'), 'low'), agreed(rows, null, 'low')], ['high', 'low', 'low']);
  const classes = plan(row('codex', 'gpt-9-sol, high nas arriscadas e low nas demais'));
  assert.deepEqual([agreed(classes, task('T-001', 'risky'), 'low'), agreed(classes, task('T-001'), 'low')], ['high', 'low']);
  // The row of the last review is of the same task; a harness out of the task's rows is compared as before.
  const last = plan(row('codex', 'gpt-9-sol, alto'), row('codex', 'gpt-9-sol, medio', { role: 'task_reviewer_last' }));
  assert.deepEqual(['high', 'medium', 'low'].map((e) => agreed(last, task('T-001'), e)), ['high', 'medium', 'high']);
  const two = plan(row('codex', '`gpt-9-astra`, high (1ª revisão) / `gpt-9-sol`, medium (conferência)'));
  assert.deepEqual([agreed(two, task('T-001'), 'high'), agreed(two, task('T-001'), 'medium')], ['high', 'medium']);
  const other = plan(row('codex', 'gpt-9-sol, alto', { role: 'revisor de tarefa (T-001)' }), row('claude-code', 'opus, alto', { role: 'revisor de tarefa (T-002)' }));
  assert.equal(agreed(other, task('T-001'), 'low', 'claude-code'), 'high');
});

test('plannedReviewer: a split review still says which model and effort each part was planned with', () => {
  const split = plan(row('antigravity no que o Claude construiu; claude-code no que o Gemini construiu; reservas antigravity/carbon@baixo e claude-code/fable@baixo', 'gemini-8-neon-high; opus, high; reservas: gemini-8-carbon-low e fable, low', { role: 'revisor do PR' }));
  const planned = (harness, model, effort) => plannedReviewer(split, config, 'pr-reviewer', { names: [harness], model, effort });
  assert.deepEqual(planned('claude-code', 'opus', 'high'), { harness: 'claude-code', model: 'opus', effort: 'high' });
  assert.deepEqual(planned('claude-code', 'fable', 'low'), { harness: 'claude-code', model: 'fable', effort: 'low' });
  assert.deepEqual(planned('antigravity', 'gemini-8-carbon-low', 'low'), { harness: 'antigravity', model: 'gemini-8-carbon-low', effort: 'low' });
  assert.equal(planned('codex', 'gpt-9-astra', 'high'), null);
});
