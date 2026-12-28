import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { formatLocal, deliveryOfBranch, describeEvent, readEvents, recordEvent, eventLogRel } from '../skills/baco-sdd/scripts/core/lib/events.mjs';
import { retomadaReminderDue } from '../skills/baco-sdd/scripts/ops/lib/hookrules.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

// The conductor's cost is responses times context. These tests cover what lets it write less by
// hand: the engine logs its own events (with the person's local time) and `baco progress` prints
// where the delivery is in a few lines, so the conductor neither greps progresso.md nor calls `date`.

const g = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
const run = async (args) => {
  const out = { stdout: '', stderr: '' };
  const code = await main(args, { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } });
  return { code, out, data: args.includes('--json') ? JSON.parse(out.stdout) : null };
};

const IGNORE = '.worktrees/\n.baco/logs/\n.baco/local.env\n';

test('formatLocal: date, time, offset and zone name in the zone asked for', () => {
  const d = new Date('2026-12-08T14:10:00Z');
  assert.equal(formatLocal(d, 'America/Sao_Paulo').text, '2026-12-08 11:10 (UTC-03:00, America/Sao_Paulo)');
  assert.equal(formatLocal(d, 'America/Sao_Paulo').stamp, '2026-12-08 11:10');
  assert.equal(formatLocal(d, 'UTC').text, '2026-12-08 14:10 (UTC+00:00, UTC)');
  // An unknown zone falls back to the process zone, never throws.
  assert.match(formatLocal(d, 'Nowhere/Nada').text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}/);
});

test('deliveryOfBranch: the delivery and the task of a BACO branch, nothing for other branches', () => {
  assert.deepEqual(deliveryOfBranch('baco/ENT-001'), { ent: 'ENT-001', task: null });
  assert.deepEqual(deliveryOfBranch('baco/ENT-012-T-003'), { ent: 'ENT-012', task: 'T-003' });
  assert.deepEqual(deliveryOfBranch('baco/ENT-012-FIX-01'), { ent: 'ENT-012', task: 'FIX-01' });
  assert.equal(deliveryOfBranch('main'), null);
  assert.equal(deliveryOfBranch('baco/configuracao'), null);
});

test('describeEvent: one short event per command that knows the delivery; none for usage errors', () => {
  const ctx = { root: null, branch: 'baco/ENT-001-T-002' };
  const tests = describeEvent('run-tests', { _: [], flags: { layer: 'unit', quick: true } }, ctx, { code: 1, data: { runs: [{ layer: 'unit', quick: true, exit: 1, failures: [{}, {}] }] } });
  assert.deepEqual(tests, { ent: 'ENT-001', task: 'T-002', kind: 'run-tests', code: 1, detail: { layers: 'unit --quick', failures: 2 } });
  assert.equal(describeEvent('run-tests', { _: [], flags: {} }, ctx, { code: 64, data: {} }), null);
  // What was tested goes along when the run says it: the commit, the files given and the count.
  const proof = (over, passed = [2, 3]) => describeEvent('run-tests', { _: [], flags: {}, passthrough: ['test/a.test.js'] }, ctx, {
    code: 0, data: { runs: passed.map((n, i) => ({ layer: `l${i}`, quick: true, exit: 0, failures: [], passed: n })), commit: 'abc1234', dirty: false, ...over },
  }).detail;
  assert.deepEqual(proof({}), { layers: 'l0 --quick, l1 --quick', failures: 0, commit: 'abc1234', args: ['test/a.test.js'], passed: 5 });
  assert.equal(proof({ dirty: true }).dirty, true);
  assert.equal(describeEvent('run-tests', { _: [], flags: { affected: true } }, ctx, { code: 0, data: { runs: [{ layer: 'unit', quick: false, exit: 0, failures: [] }], commit: 'abc1234' } }).detail.affected, true);
  assert.equal('passed' in proof({}, [null]), false, 'no JUnit, no count');
  const cost = describeEvent('cost', { _: ['add', 'ENT-002'], flags: { agent: 'task-reviewer', model: 'm', effort: 'alto', note: 'T-004 round 2' } }, { branch: 'main' }, { code: 0, data: {} });
  assert.equal(cost.ent, 'ENT-002');
  assert.equal(cost.kind, 'cost');
  assert.equal(describeEvent('cost', { _: ['summary', 'ENT-002'], flags: {} }, ctx, { code: 0, data: {} }), null);
  const verdict = describeEvent('import-pr-verdict', { _: ['ENT-001'], flags: {} }, ctx, { code: 0, data: { verdict: 'aprovado', round: 2, fixes: [] } });
  assert.deepEqual(verdict.detail, { verdict: 'aprovado', round: 2, fixes: 0 });
  const removed = describeEvent('worktree-remove', { _: ['x'], flags: {} }, { branch: 'main' }, { code: 0, data: { removed: true }, messages: [{ key: 'worktree.removed', params: { branch: 'baco/ENT-003-T-001' } }] });
  assert.equal(removed.ent, 'ENT-003');
  assert.equal(removed.task, 'T-001');
  assert.equal(describeEvent('validate-spec', { _: ['a.md'], flags: {} }, ctx, { code: 0, data: {} }), null);
});

test('events: cost add logs to .baco/logs/eventos-ENT-NNN.jsonl and prints the local time, from TZ in .baco/local.env', async () => {
  const dir = await makeRepo({ '.gitignore': IGNORE, 'docs/entregas/ENT-001-a/plano.md': '# Plano\n' });
  mkdirSync(join(dir, '.baco'), { recursive: true });
  writeFileSync(join(dir, '.baco', 'local.env'), 'TZ=America/Sao_Paulo\n');
  const r = await run(['cost', 'add', 'ENT-001', '--phase', '6', '--agent', 'implementer', '--model', 'm', '--effort', 'medio', '--note', 'T-001', '--cwd', dir]);
  assert.equal(r.code, 0, r.out.stderr);
  assert.match(r.out.stdout, /Registrado às \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC-03:00, America\/Sao_Paulo\)/);
  const events = readEvents(dir, 'ENT-001');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'cost');
  assert.match(events[0].local, /America\/Sao_Paulo/);
});

test('events: off while .baco/logs/ is not ignored; the command output stays as it was', async () => {
  const dir = await makeRepo({ '.gitignore': '.worktrees/\n', 'docs/entregas/ENT-001-a/plano.md': '# Plano\n' });
  const r = await run(['cost', 'add', 'ENT-001', '--phase', '6', '--agent', 'implementer', '--model', 'm', '--effort', 'medio', '--note', 'T-001', '--cwd', dir]);
  assert.equal(r.code, 0, r.out.stderr);
  assert.doesNotMatch(r.out.stdout, /Registrado/);
  assert.equal(existsSync(join(dir, eventLogRel('ENT-001'))), false);
  assert.equal(recordEvent(dir, 'ENT-001', { kind: 'cost', code: 0 }), null);
});

test('events: a command run in a task folder logs in the main checkout, with the task taken from the branch', async () => {
  const dir = await makeRepo({ '.gitignore': IGNORE });
  g(dir, 'branch', 'baco/ENT-001');
  g(dir, 'worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', '.worktrees/ENT-001-T-001', 'baco/ENT-001');
  g(dir, 'worktree', 'add', '-q', '-b', 'baco/ENT-001-T-002', '.worktrees/ENT-001-T-002', 'baco/ENT-001');
  const r = await run(['worktree-remove', 'ENT-001-T-001', '--cwd', join(dir, '.worktrees', 'ENT-001-T-002')]);
  assert.equal(r.code, 0, r.out.stderr);
  const events = readEvents(dir, 'ENT-001');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'worktree-remove');
  assert.equal(events[0].task, 'T-001');
  assert.equal(existsSync(join(dir, '.worktrees', 'ENT-001-T-002', eventLogRel('ENT-001'))), false, 'never in the task folder');
});

const PROGRESS = `# Progresso | ENT-001 \`pedidos\`

## Retomada

- **Atualizado em:** \`2026-12-08 10:40\`
- **Situação:** \`rodando\`
- **Execução autônoma:** \`sim\`
- **Próximo passo:** \`revisar T-002\`
- **Dono da execução:** \`2026-12-08 09:00\`

### Tarefas em andamento

| Tarefa | Ramo | Pasta de trabalho | Relatório | Último commit | Etapa | Revisões |
|---|---|---|---|---|---|---|
| \`T-002\` | \`baco/ENT-001-T-002\` | \`.worktrees/ENT-001-T-002\` | \`relatorios/T-002.md\` | \`abc1234\` | \`revisão\` | \`revisão 1 de 3\` |

## Registro das tarefas

| Data/hora | Tarefa | Estado | Commits | Nota |
|---|---|---|---|---|
| 2026-12-08 10:00 | T-001 | FEITO | abc | ok |

## Esperando a pessoa

| Item | Tipo | O que a pessoa precisa decidir ou fazer | Desde | Situação |
|---|---|---|---|---|
| T-001 layout | decisão no fim | conferir a lista | 2026-12-08 | esperando |
| T-000 velho | decisão | nada | 2026-12-07 | resolvido |

## Pendências

| ID | Pendência | Impacto | Responsável | Destino | Situação |
|---|---|---|---|---|---|
| P-01 | navegador não abre | baixo | pessoa | próxima | aberta |
| P-02 | quadro | baixo | pessoa | próxima | resolvida |
`;

async function deliveryRepo() {
  const d = 'docs/entregas/ENT-001-pedidos';
  const dir = await makeRepo({
    '.gitignore': IGNORE,
    [`${d}/plano.md`]: '# Plano\n',
    [`${d}/tarefas/T-001.md`]: '# T-001\n',
    [`${d}/tarefas/T-002.md`]: '# T-002\n',
    [`${d}/tarefas/T-003.md`]: '# T-003\n',
    [`${d}/progresso.md`]: PROGRESS,
  });
  g(dir, 'checkout', '-q', '-b', 'baco/ENT-001');
  g(dir, 'worktree', 'add', '-q', '-b', 'baco/ENT-001-T-002', '.worktrees/ENT-001-T-002', 'baco/ENT-001');
  commit(join(dir, '.worktrees', 'ENT-001-T-002'), { [`${d}/revisao/T-002-revisao-01.md`]: 'revisão\n', 'src/b.js': '2\n' }, 'review 1');
  mkdirSync(join(dir, '.baco'), { recursive: true });
  writeFileSync(join(dir, '.baco', 'local.env'), 'TZ=America/Sao_Paulo\n');
  return dir;
}

test('progress: the delivery in a few lines, from progresso.md, git and the engine events', async () => {
  const dir = await deliveryRepo();
  recordEvent(dir, 'ENT-001', { kind: 'run-tests', task: 'T-002', code: 0, detail: { layers: 'unit --quick', failures: 0 } }, new Date('2026-12-08T14:05:00Z'));
  const r = await run(['progress', 'ENT-001', '--json', '--cwd', dir]);
  assert.equal(r.code, 0, r.out.stderr);
  const p = r.data;
  assert.equal(p.delivery, 'ENT-001');
  assert.equal(p.situation, 'rodando');
  assert.equal(p.updatedAt, '2026-12-08 10:40');
  assert.equal(p.nextStep, 'revisar T-002');
  assert.equal(p.owner, '2026-12-08 09:00', 'the owner line, so a takeover is seen without reading the file');
  assert.deepEqual(p.tasks.done, ['T-001']);
  assert.deepEqual(p.tasks.inProgress.map((t) => [t.id, t.step, t.reviewsOnBranch]), [['T-002', 'revisão (revisão 1 de 3)', 1]]);
  assert.deepEqual(p.tasks.pending, ['T-003']);
  assert.deepEqual(p.waiting.items, ['T-001 layout']);
  assert.equal(p.openItems, 1);
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].local.slice(0, 16), '2026-12-08 11:05');
  assert.match(p.now, /\(UTC-03:00, America\/Sao_Paulo\)$/);
});

test('progress: human output is short and names the time now, so no separate date call is needed', async () => {
  const dir = await deliveryRepo();
  recordEvent(dir, 'ENT-001', { kind: 'cost', task: null, code: 0, detail: { agent: 'implementer', model: 'm', effort: 'medio', note: 'T-002' } });
  const r = await run(['progress', 'ENT-001', '--cwd', join(dir, '.worktrees', 'ENT-001-T-002')]);
  assert.equal(r.code, 0, r.out.stderr);
  const lines = r.out.stdout.trim().split('\n');
  assert.ok(lines.length <= 14, `${lines.length} lines:\n${r.out.stdout}`);
  assert.match(r.out.stdout, /Agora: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC-03:00, America\/Sao_Paulo\)/);
  assert.match(r.out.stdout, /T-002/);
  assert.match(r.out.stdout, /Esperando a pessoa: 1/);
  assert.match(r.out.stdout, /implementer/);
});

test('progress: a missing delivery exits 65; a bad id exits 64', async () => {
  const dir = await makeRepo({ '.gitignore': IGNORE });
  assert.equal((await run(['progress', 'ENT-009', '--cwd', dir])).code, 65);
  assert.equal((await run(['progress', 'X-1', '--cwd', dir])).code, 64);
});

test('retomadaReminderDue: recent engine events count as activity, so no reminder between milestones', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const min = 60000;
  const base = { progressMtimeMs: now - 60 * min, nowMs: now, hasOpenTaskBranch: true };
  assert.equal(retomadaReminderDue(base), true);
  assert.equal(retomadaReminderDue({ ...base, eventsMtimeMs: now - 5 * min }), false);
  assert.equal(retomadaReminderDue({ ...base, eventsMtimeMs: now - 50 * min }), true);
});

test('rules: one response with many calls, per host; where the delivery is from baco progress; earlier switch', async () => {
  const read = (p) => readFileSync(new URL(`../skills/baco-sdd/${p}`, import.meta.url), 'utf8');
  const skill = read('SKILL.md');
  for (const p of ['**One response, many calls.**', 'as parallel tool calls in one response', '`baco progress ENT-NNN`', 'only at milestones', 'default 300000']) assert.ok(skill.includes(p), `SKILL.md: "${p}" missing`);
  const dispatch = read('references/dispatch.md');
  for (const p of ['## 5. One response, many tool calls', '| Claude Code | yes |', '| Codex | yes |', '| Antigravity | not documented |', 'Bookkeeping never takes a response of its own', 'stays alone']) assert.ok(dispatch.includes(p), `dispatch.md: "${p}" missing`);
  const impl = read('references/implementation.md');
  for (const p of ['By hand you write only milestones', 'No heartbeat write before a long wait', 'Rode primeiro baco progress ENT-NNN', 'nunca o arquivo inteiro', 'Registrado às']) assert.ok(impl.includes(p), `implementation.md: "${p}" missing`);
  assert.ok(!impl.includes('Refresh `Atualizado em` also at the start and the end of a test battery'), 'no heartbeat edits around test batteries');
  assert.ok(read('templates/pt-BR/progresso.md').includes('eventos-ENT-NNN.jsonl'), 'progresso template names the engine log');
});

test('progress: listed as a command, with summaries in pt-BR and en', async () => {
  const { COMMANDS } = await import('../skills/baco-sdd/scripts/baco.mjs');
  const { messages } = await import('../skills/baco-sdd/scripts/core/lib/messages.mjs');
  assert.ok(COMMANDS.includes('progress'));
  for (const lang of ['pt-BR', 'en']) {
    for (const k of ['cmd.progress.summary', 'progress.head', 'progress.now', 'progress.tasks', 'event.logged', 'event.run-tests', 'event.cost']) assert.ok(messages[lang][k], `${lang}: ${k}`);
  }
  const readme = readFileSync(new URL('../skills/baco-sdd/scripts/README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('`baco progress <ENT-NNN>'), 'README documents baco progress');
  assert.ok(readme.includes('eventos-ENT-NNN.jsonl'), 'README documents the event log');
});
