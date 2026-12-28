import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { appendCost, agentRuns, writeMeasured, usage as costUsage } from '../skills/baco-sdd/scripts/extensions/cost/commands/cost.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
const ENT = 'docs/entregas/ENT-001-a';
const call = async (dir, ...argv) => {
  const { out, io } = capture();
  const code = await main([...argv, '--cwd', dir], io);
  return { code, ...out };
};
const base = ['--agent', 'impl', '--effort', 'medium'];

test('add x4 then summary aggregates by phase/model and counts unknown tokens', async () => {
  const dir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n' });
  const add = (...a) => call(dir, 'cost', 'add', 'ENT-001', ...base, ...a);
  assert.equal((await add('--phase', '6', '--model', 'sonnet', '--turns', '3', '--tokens', '1000', '--seconds', '60', '--note', 'T-001 rodada 1')).code, 0);
  assert.equal((await add('--phase', '6', '--model', 'sonnet', '--tokens', '500', '--note', 'a | b')).code, 0);
  assert.equal((await add('--phase', '7', '--model', 'opus', '--tokens', '200', '--note', 'revisão final')).code, 0);
  assert.equal((await add('--phase', '7', '--model', 'sonnet', '--tokens', '—', '--note', 'simplificação')).code, 0);
  const md = readFileSync(join(dir, ENT, 'custo.md'), 'utf8');
  assert.match(md, /^# Custo \| ENT-001\n/);
  assert.match(md, /\| \d{4}-\d{2}-\d{2} \d{2}:\d{2} \| 6 \| impl \| sonnet \| medium \| 3 \| 1000 \| 60 \| T-001 rodada 1 \|/);
  assert.match(md, /a \\\| b/);
  const r = await call(dir, 'cost', 'summary', 'ENT-001', '--json');
  const s = JSON.parse(r.stdout);
  assert.equal(s.byPhase['6'].runs, 2);
  assert.equal(s.byPhase['6'].tokens, 1500);
  assert.equal(s.byPhase['6'].turns, 3);
  assert.equal(s.byModel.opus.runs, 1);
  assert.equal(s.total.runs, 4);
  assert.equal(s.total.tokensUnknownRuns, 1);
  const h = await call(dir, 'cost', 'summary', 'ENT-001');
  assert.match(h.stdout, /\| Fase \|/);
  assert.match(h.stdout, /\| Modelo \|/);
  assert.match(h.stdout, /1 execução/);
});

test('appendCost keeps existing bytes and uses injected timestamp', () => {
  const first = appendCost(null, { ent: 'ENT-001', timestamp: '2026-01-01 10:00', phase: '1', agent: 'a', model: 'm', effort: 'e' });
  assert.match(first, /\| 2026-01-01 10:00 \| 1 \| a \| m \| e \| — \| — \| — \|  \|/);
  const second = appendCost(first, { ent: 'ENT-001', timestamp: '2026-01-01 10:01', phase: '2', agent: 'a', model: 'm', effort: 'e' });
  assert.ok(second.startsWith(first));
});

test('usage errors exit 64', async () => {
  const dir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n' });
  assert.equal((await call(dir, 'cost', 'add', 'ENT-001', ...base, '--model', 'x', '--note', 'n')).code, 64);
  for (const bad of ['-1', '1.5', 'abc']) {
    assert.equal((await call(dir, 'cost', 'add', 'ENT-001', ...base, '--phase', '6', '--model', 'x', '--note', 'n', '--turns', bad)).code, 64, bad);
  }
  assert.equal((await call(dir, 'cost', 'add', 'nope', ...base, '--phase', '6', '--model', 'x', '--note', 'n')).code, 64);
  assert.equal((await call(dir, 'cost', 'add', 'ENT-009', ...base, '--phase', '6', '--model', 'x', '--note', 'n')).code, 65);
  assert.equal((await call(dir, 'cost', 'summary', 'ENT-001')).code, 65);
});

test('add requires --note: without it, or empty, exit 64 with a message that says what to write, and no row', async () => {
  const dir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n' });
  for (const extra of [[], ['--note', ''], ['--note', '   ']]) {
    const r = await call(dir, 'cost', 'add', 'ENT-001', ...base, '--phase', '6', '--model', 'x', ...extra);
    assert.equal(r.code, 64, JSON.stringify(extra));
    assert.match(r.stderr + r.stdout, /--note/);
    assert.match(r.stderr + r.stdout, /descri/i);
  }
  assert.equal(existsSync(join(dir, ENT, 'custo.md')), false, 'nothing written');
  const enDir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n', '.baco/config.yaml': 'language: en\n' });
  const en = await call(enDir, 'cost', 'add', 'ENT-001', ...base, '--phase', '6', '--model', 'x');
  assert.equal(en.code, 64);
  assert.match(en.stderr + en.stdout, /--note/);
  assert.match(en.stderr + en.stdout, /short description/);
  assert.match(costUsage, /--effort <e> --note <texto> \[--harness <h>\]/);
});

test('--harness: a new ledger gets a Harness column; old calls still work and leave it unknown', async () => {
  const dir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n' });
  const add = (...a) => call(dir, 'cost', 'add', 'ENT-001', ...base, '--phase', '7', ...a);
  assert.equal((await add('--model', 'modelo-x', '--harness', 'codex', '--tokens', '10', '--note', 'PR')).code, 0);
  assert.equal((await add('--model', 'opus', '--note', 'final')).code, 0);
  const md = readFileSync(join(dir, ENT, 'custo.md'), 'utf8');
  assert.match(md, /\| Data\/hora \| Fase \| Agente \| Modelo \| Esforço \| Turnos \| Tokens \| Segundos \| Nota \| Harness \|/);
  assert.match(md, /\| 7 \| impl \| modelo-x \| medium \| — \| 10 \| — \| PR \| codex \|/);
  assert.match(md, /\| 7 \| impl \| opus \| medium \| — \| — \| — \| final \| — \|/);
  const s = JSON.parse((await call(dir, 'cost', 'summary', 'ENT-001', '--json')).stdout);
  assert.equal(s.total.runs, 2);
  assert.equal(s.byHarness.codex.runs, 1);
  assert.equal(s.byHarness['—'].runs, 1);
  assert.equal((await add('--model', 'x', '--harness', '', '--note', 'n')).code, 64);
});

test('--harness on a ledger written before the column: the row keeps 9 cells and the harness goes into the note', async () => {
  const old = appendCost(null, { ent: 'ENT-001', timestamp: '2026-01-01 10:00', phase: '6', agent: 'a', model: 'm', effort: 'e' })
    .replace(' | Harness |', ' |').replace('|---|---|---|---|---|---|---|---|---|---|', '|---|---|---|---|---|---|---|---|---|').replace(/ \| — \|\n$/, ' |\n');
  assert.match(old, /\| Nota \|\n/);
  const dir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n', [`${ENT}/custo.md`]: old });
  assert.equal((await call(dir, 'cost', 'add', 'ENT-001', ...base, '--phase', '7', '--model', 'x', '--harness', 'codex', '--note', 'PR')).code, 0);
  const md = readFileSync(join(dir, ENT, 'custo.md'), 'utf8');
  assert.ok(md.startsWith(old));
  const last = md.trim().split('\n').at(-1);
  assert.equal(last.split(' | ').length, 9);
  assert.match(last, /\| harness: codex; PR \|$/);
});

test('agentRuns tells harnesses apart when the ledger has them', () => {
  let md = appendCost(null, { ent: 'ENT-001', timestamp: 't', phase: '7', agent: 'pr-reviewer', model: 'm', effort: 'high', harness: 'codex' });
  md = appendCost(md, { ent: 'ENT-001', timestamp: 't', phase: '7', agent: 'pr-reviewer', model: 'm', effort: 'high', harness: 'opencode' });
  md = appendCost(md, { ent: 'ENT-001', timestamp: 't', phase: '6', agent: 'impl', model: 'opus', effort: 'medium' });
  assert.deepEqual(agentRuns(md), [
    { agent: 'pr-reviewer', model: 'm', effort: 'high', harness: 'codex', runs: 1 },
    { agent: 'pr-reviewer', model: 'm', effort: 'high', harness: 'opencode', runs: 1 },
    { agent: 'impl', model: 'opus', effort: 'medium', harness: null, runs: 1 },
  ]);
});

// 1.10.0: `cost history`, one row per delivery with a measured section, for the planner's estimate.
const mrow = (harness, who, total) => ({ harness, model: 'm', who, responses: 1, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total, maxContext: who === 'condutor' ? 10 : null });
const measuredMd = (ent, stages) => stages.reduce((md, [label, rows]) => writeMeasured(md, { label, window: 'w', rows }), `# Custo | ${ent}\n`);

test('cost history: tokens by conductor, implementers, reviewers and others; counts and ratios per delivery', async () => {
  const ENT2 = 'docs/entregas/ENT-002-b';
  const dir = await makeRepo({
    [`${ENT}/plano.md`]: '# p\n',
    [`${ENT}/custo.md`]: measuredMd('ENT-001', [
      ['entrega', [
        mrow('claude-code', 'condutor', 1200),
        mrow('claude-code', 'baco:implementer-standard', 300),
        mrow('claude-code', 'baco:implementer-risky', 100),
        mrow('codex', 'exec', 50),
        mrow('claude-code', 'baco:task-reviewer', 200),
        mrow('antigravity', 'task-reviewer', 40),
        mrow('claude-code', 'baco:final-reviewer', 60),
        mrow('codex', 'pr_reviewer', 30),
        mrow('claude-code', 'baco:simplifier', 10),
        mrow('claude-code', 'baco:planner', 25),
        mrow('codex', 'avulsa', 5),
      ]],
      ['fase 7', [mrow('claude-code', 'condutor', 300)]],
    ]),
    [`${ENT}/tarefas/T-001.md`]: 'x', [`${ENT}/tarefas/T-002.md`]: 'x', [`${ENT}/tarefas/INT-01.md`]: 'x',
    [`${ENT}/tarefas/FIX-01.md`]: 'x', [`${ENT}/tarefas/CI-01.md`]: 'x', [`${ENT}/tarefas/leia-me.md`]: 'x',
    [`${ENT}/revisao/T-001-revisao-01.md`]: 'x', [`${ENT}/revisao/T-001-revisao-02.md`]: 'x', [`${ENT}/revisao/T-002-revisao-01.md`]: 'x',
    [`${ENT}/revisao/FIX-01-revisao-01.md`]: 'x', [`${ENT}/revisao/dispensa-revisao-externa.md`]: 'x',
    [`${ENT}/revisao/revisao-final-01.md`]: 'x', [`${ENT}/revisao/revisao-final-02-back-end.md`]: 'x', [`${ENT}/revisao/revisao-final-02-front-end.md`]: 'x',
    [`${ENT}/revisao/veredito-01.md`]: 'x', [`${ENT}/revisao/veredito-02.md`]: 'x', [`${ENT}/revisao/handoff-01.md`]: 'x',
    // A delivery without a measured section is left out.
    [`${ENT2}/plano.md`]: '# p\n', [`${ENT2}/custo.md`]: appendCost(null, { ent: 'ENT-002', timestamp: 't', phase: '6', agent: 'a', model: 'm', effort: 'e' }),
    [`${ENT2}/tarefas/T-001.md`]: 'x',
  });
  const r = await call(dir, 'cost', 'history', '--json');
  assert.equal(r.code, 0);
  const data = JSON.parse(r.stdout);
  assert.equal(data.deliveries.length, 1);
  const [d] = data.deliveries;
  assert.equal(d.ent, 'ENT-001');
  assert.deepEqual(d.tokens, { total: 2320, conductor: 1500, implementers: 400, reviewers: 340, others: 80 });
  assert.deepEqual(d.counts, { tasks: 2, int: 1, fix: 1, ci: 1, taskReviews: 4, finalRounds: 2, prRounds: 2 });
  // conductor per task: 1500 / 5 tasks; builder per review: 400 / 4 task reviews; reviewer per review: 340 / (4 + 2 + 2).
  assert.deepEqual(d.ratios, { conductorPerTask: 300, builderPerReview: 100, reviewerPerReview: 43 });
  assert.deepEqual(data.total.tokens, d.tokens);
  assert.deepEqual(data.total.ratios, d.ratios);
  const text = await call(dir, 'cost', 'history');
  assert.match(text.stdout, /\| ENT-001 \| 1500 \| 400 \| 340 \| 80 \| 2\/1\/1\/1 \| 4 \| 2 \| 2 \| 300 \| 100 \| 43 \|/);
});

test('cost history: no delivery measured yet exits 1 with a hint; a ratio without a count is null', async () => {
  const empty = await makeRepo({ [`${ENT}/plano.md`]: '# p\n' });
  const none = await call(empty, 'cost', 'history');
  assert.equal(none.code, 1);
  assert.match(none.stdout + none.stderr, /cost measure ENT-NNN --write/);
  const dir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n', [`${ENT}/custo.md`]: measuredMd('ENT-001', [['entrega', [mrow('claude-code', 'condutor', 100)]]]) });
  const d = JSON.parse((await call(dir, 'cost', 'history', '--json')).stdout).deliveries[0];
  assert.deepEqual(d.ratios, { conductorPerTask: null, builderPerReview: null, reviewerPerReview: null });
  assert.match((await call(dir, 'cost', 'history')).stdout, /\| ENT-001 \| 100 \| 0 \| 0 \| 0 \| 0\/0\/0\/0 \| 0 \| 0 \| 0 \| — \| — \| — \|/);
  assert.equal((await call(dir, 'cost', 'history', 'ENT-001')).code, 64);
});

test('add says so when it creates custo.md, and only then', async () => {
  const dir = await makeRepo({ [`${ENT}/plano.md`]: '# p\n' });
  const first = await call(dir, 'cost', 'add', 'ENT-001', ...base, '--phase', '6', '--model', 'x', '--note', 'n');
  assert.equal(first.code, 0);
  assert.match(first.stdout, /Arquivo .*custo\.md criado\./);
  const second = await call(dir, 'cost', 'add', 'ENT-001', ...base, '--phase', '6', '--model', 'x', '--note', 'n');
  assert.doesNotMatch(second.stdout, /criado/);
  const json = JSON.parse((await call(dir, 'cost', 'add', 'ENT-001', ...base, '--phase', '7', '--model', 'x', '--note', 'n', '--json')).stdout);
  assert.equal(json.created, undefined);
});

test('usage: cost measure names --json, like cost history', () => {
  assert.match(costUsage, /\[--write \[--label <etapa>\]\] \[--json\] \| baco cost history \[--json\]/);
});

test('cost history counts a task round once across aliases, and separates product tasks from rework', async () => {
  const dir = await makeRepo({
    [`${ENT}/custo.md`]: measuredMd('ENT-001', [['entrega', [mrow('codex', 'condutor', 150)]]]),
    ...Object.fromEntries(['T-001', 'T-002', 'INT-01', 'FIX-01', 'CI-01', 'T-notes'].map((f) => [`${ENT}/tarefas/${f}.md`, 'x'])),
    ...Object.fromEntries(['T-001-revisao-01', 'T-001-rev1', 'revisao-T-001-01', 'T-001-rev02',
      'revisao-T-002-01', 'INT-01-rev-01', 'FIX-01-revisao-1', 'CI-01-rev01', 'revisao-final-01',
      'final-revisao-02', 'T-001-revisao-final-03', 'T-001-rev00', 'veredito-01'].map((f) => [`${ENT}/revisao/${f}.md`, 'x'])),
    'docs/entregas/ENT-002-b/custo.md': measuredMd('ENT-002', [['entrega', [mrow('codex', 'condutor', 90)]]]),
    'docs/entregas/ENT-002-b/tarefas/T-001.md': 'x',
  });
  const { deliveries: [first], total } = JSON.parse((await call(dir, 'cost', 'history', '--json')).stdout);
  assert.equal(first.counts.taskReviews, 6);
  assert.equal(first.work.originalTasks, 2);
  assert.equal(first.work.reworkTasks, 3);
  assert.equal(first.work.originalReviews, 3);
  assert.equal(first.work.reworkReviews, 3);
  assert.equal(first.work.reviewsPerOriginal, 1.5);
  assert.equal(first.work.conductorPerOriginal, 75);
  assert.equal(total.work.reviewsPerOriginal, 1);
  assert.equal(total.work.tokensPerOriginal, 80);
});

test('review outcomes and environment incidents survive cleanup without free text or duplicate events', async () => {
  const dir = await makeRepo({
    '.gitignore': '.baco/logs/\n',
    [`${ENT}/custo.md`]: measuredMd('ENT-001', [['entrega', [mrow('codex', 'condutor', 100)]]]),
    [`${ENT}/tarefas/T-001.md`]: 'x', [`${ENT}/revisao/T-001-rev01.md`]: 'x',
  });
  const run = (sub, ...args) => call(dir, 'cost', sub, 'ENT-001', ...args);
  const pair = ['--implementer', 'claude-code:m1:medium', '--reviewer', 'codex:m2:high'];
  const review = (...args) => run('review', '--task', 'T-001', '--risk', 'mecanica', ...args);
  const accepted = ['--round', '1', '--accepted', '3', '--rejected', '1'];
  assert.equal((await review(...pair, ...accepted, '--code', '4')).code, 64);
  assert.equal((await review(...pair, ...accepted, '--tests', '-1')).code, 64);
  assert.equal((await review(...pair, ...accepted, '--complexity', 'invalid')).code, 64);
  assert.equal((await review(...pair, ...accepted)).code, 0);
  assert.equal((await review(...pair, ...accepted, '--code', '1', '--tests', '1', '--both', '1')).code, 0);
  assert.equal((await review(...pair, '--round', '2', '--accepted', '1', '--rejected', '0')).code, 0);
  assert.equal((await review('--implementer', 'claude-code:m1:high', '--reviewer', 'antigravity:m3:low',
    '--round', '3', '--accepted', '0', '--rejected', '0')).code, 0);
  assert.equal((await review(...pair, '--round', '4', '--accepted', '1', '--rejected', '0',
    '--complexity', 'high', '--tests', '1')).code, 0);
  assert.equal((await run('environment', '--kind', 'free text')).code, 64);
  assert.equal((await run('environment', '--kind', 'sandbox', '--task', 'CI-01')).code, 0);
  assert.equal((await run('add', '--phase', '6', ...base, '--model', 'm', '--note', 'CI-01 private note')).code, 0);
  const history = async () => JSON.parse((await call(dir, 'cost', 'history', '--json')).stdout);
  const before = await history();
  assert.equal(before.total.counts.taskReviews, 4);
  assert.deepEqual(before.total.environment, { sandbox: 1 });
  const { pairs } = before.total;
  assert.equal(pairs.length, 3);
  const high = pairs.find((item) => item.complexity === 'high');
  assert.deepEqual([high.reviewer.harness, high.reviews, high.tests], ['codex', 1, 1]);
  const p = pairs.find((item) => item.reviewer.harness === 'codex' && item.complexity === 'unknown');
  assert.deepEqual(p.implementer, { harness: 'claude-code', model: 'm1', effort: 'medium' });
  assert.deepEqual([p.risk, p.reviews, p.accepted, p.rejected, p.code, p.tests, p.both, p.unclassified],
    ['mecanica', 2, 4, 1, 1, 1, 1, 1]);
  assert.equal((await run('snapshot')).code, 0);
  const file = join(dir, ENT, 'eventos.jsonl');
  const snapshot = readFileSync(file, 'utf8');
  assert.doesNotMatch(snapshot, /private|note|local/);
  assert.match(snapshot, /"kind":"cost"/);
  assert.equal((await run('snapshot')).code, 0);
  assert.equal(readFileSync(file, 'utf8'), snapshot);
  assert.deepEqual(await history(), before);
  renameSync(join(dir, '.baco/logs'), join(dir, '.baco/removed'));
  assert.deepEqual(await history(), before);
  assert.equal((await run('snapshot')).code, 0);
  assert.equal(readFileSync(file, 'utf8'), snapshot);
});

test('explicit events fail visibly if the log is not ignored', async () => {
  const dir = await makeRepo({ [`${ENT}/plano.md`]: 'x' });
  assert.equal((await call(dir, 'cost', 'environment', 'ENT-001', '--kind', 'timeout')).code, 1);
  assert.equal(existsSync(join(dir, '.baco/logs/eventos-ENT-001.jsonl')), false);
});
