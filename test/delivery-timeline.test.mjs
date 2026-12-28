import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { unionOf } from '../skills/baco-sdd/scripts/extensions/cost/lib/timeline.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

// All events below are fictitious; the shape follows lib/events.mjs.
const g = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
const call = async (dir, ...argv) => {
  const out = { stdout: '', stderr: '' };
  const code = await main([...argv, '--cwd', dir], { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } });
  return { code, ...out };
};
const ENT = 'docs/entregas/ENT-001-a';
const CONFIG = 'branches:\n  main: main\n  integration: develop\n';
const at = (hhmm) => `2026-03-10T${hhmm}:00.000Z`;
const ev = (hhmm, kind, task, detail = {}) => ({ at: at(hhmm), local: '', kind, task, code: 0, detail, ent: 'ENT-001' });

const EVENTS = [
  ev('10:00', 'approve-plan', null, { replace: false }),
  ev('10:05', 'harness-answer', 'T-001', { outcome: 'ok', agent: 'implementer-standard', harness: 'codex' }),
  ev('10:30', 'harness-answer', 'T-002', { outcome: 'ok', agent: 'implementer-standard', harness: 'codex' }),
  ev('10:40', 'cost', 'T-001', { agent: 'implementer-standard', model: 'm', effort: 'medium', note: 'T-001 texto livre que nao deve ir ao arquivo', phase: '6' }),
  ev('10:45', 'harness-answer', 'T-001', { outcome: 'ok', agent: 'task-reviewer', harness: 'codex' }),
  ev('10:47', 'cost', 'T-001', { agent: 'baco:task-reviewer', model: 'm', effort: 'high', note: 'T-001 revisao', phase: '6' }),
  ev('11:10', 'harness-answer', 'T-002', { outcome: 'ok', agent: 'implementer-standard', harness: 'codex' }),
  ev('11:20', 'run-tests', null, { layers: 'unit, integration', failures: 0, seconds: 600 }),
  ev('11:25', 'import-verdict', null, { verdict: 'ajustes', round: 1, fixes: 2 }),
  ev('11:30', 'harness-answer', 'FIX-001', { outcome: 'ok', agent: 'implementer-standard', harness: 'codex' }),
  ev('11:50', 'harness-answer', 'FIX-001', { outcome: 'ok', agent: 'implementer-standard', harness: 'codex' }),
  ev('12:00', 'import-verdict', null, { verdict: 'aprovado', round: 2, fixes: 0 }),
  ev('12:05', 'ci-wait', null, { state: 'passed', waited: 300 }),
  ev('12:10', 'merge-check', null, { target: 'develop', ok: true, merged: true }),
];

async function deliveryRepo() {
  const dir = await makeRepo({ '.baco/config.yaml': CONFIG, [`${ENT}/plano.md`]: '# Plano\n', '.gitignore': '.baco/logs/\n' });
  mkdirSync(join(dir, '.baco', 'logs'), { recursive: true });
  writeFileSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl'), EVENTS.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return dir;
}

test('unionOf: overlapping intervals count once', () => {
  const u = unionOf([{ start: 0, end: 10 }, { start: 5, end: 20 }, { start: 30, end: 40 }]);
  assert.deepEqual(u, [{ start: 0, end: 20 }, { start: 30, end: 40 }]);
});

test('timeline: indicators, overlap counted once, unknown time, review types and fix wave', async () => {
  const dir = await deliveryRepo();
  const r = await call(dir, 'cost', 'timeline', 'ENT-001', '--json');
  assert.equal(r.code, 0, r.stderr);
  const { timeline: tl } = JSON.parse(r.stdout);
  const min = 60000;
  assert.equal(tl.indicators.approvalToLastTask, 70 * min);
  assert.equal(tl.indicators.lastTaskToFinalApproval, 50 * min);
  assert.equal(tl.indicators.regressionAndCi, 15 * min);
  assert.equal(tl.indicators.approvalToMerge, 130 * min);
  assert.equal(tl.span, 130 * min);
  // Tasks overlap (T-001 and T-002 share 10:30 to 10:40): counted once. 65 + 10 + 35 + 5 minutes.
  assert.equal(tl.coveredMs, 115 * min);
  assert.equal(tl.unknownMs, 15 * min);
  const types = tl.items.map((i) => i.type);
  assert.equal(types.filter((x) => x === 'review_task').length, 1, 'the harness-answer and the cost row of one review count once');
  assert.ok(types.includes('review_external') || types.includes('review_conference'));
  assert.deepEqual(types.filter((x) => x.startsWith('review_') && x !== 'review_task'), ['review_external', 'review_conference']);
  assert.equal(types.filter((x) => x === 'fix_wave').length, 1);
  assert.ok(types.includes('merge') && types.includes('ci') && types.includes('battery') && types.includes('approval'));
  assert.equal(tl.items.find((i) => i.type === 'fix_wave').end - tl.items.find((i) => i.type === 'fix_wave').start, 35 * min);
});

test('timeline --write: Markdown in the delivery folder, indicators and consolidated events, no free text, no dashes', async () => {
  const dir = await deliveryRepo();
  const r = await call(dir, 'cost', 'timeline', 'ENT-001', '--write');
  assert.equal(r.code, 0, r.stderr);
  const file = join(dir, ENT, 'linha-do-tempo.md');
  assert.ok(existsSync(file));
  const md = readFileSync(file, 'utf8');
  assert.match(md, /^# Linha do tempo \| ENT-001/);
  assert.match(md, /Aprovação do plano até a última tarefa planejada \| 1 h 10 min/);
  assert.match(md, /Regressão e CI .* \| 15 min/);
  assert.match(md, /Conferência das correções: aprovado, rodada 2/);
  assert.match(md, /## Eventos do motor/);
  assert.match(md, /\| harness-answer \| T-001 \| agent=task-reviewer/);
  assert.ok(!md.includes('nao deve ir ao arquivo'), 'cost notes stay out');
  assert.ok(!/[—–]/.test(md), 'no em or en dash');
  // `--write` before the id still works, like the other cost commands.
  assert.equal((await call(dir, 'cost', 'timeline', '--write', 'ENT-001')).code, 0);
});

test('timeline: with no events and no approval it says so (exit 1) and writes nothing', async () => {
  const dir = await makeRepo({ '.baco/config.yaml': CONFIG, [`${ENT}/plano.md`]: '# Plano\n' });
  const r = await call(dir, 'cost', 'timeline', 'ENT-001', '--write');
  assert.equal(r.code, 1);
  assert.equal(existsSync(join(dir, ENT, 'linha-do-tempo.md')), false);
});

test('timeline: events kept only in the delivery folder (eventos.jsonl) still build it, and the plan approval file is the fallback', async () => {
  const dir = await makeRepo({
    '.baco/config.yaml': CONFIG,
    [`${ENT}/plano.md`]: '# Plano\n',
    [`${ENT}/aprovacao-plano.md`]: '# Aprovação\n\n- **Data:** 2026-03-10 09:00 (UTC)\n',
    [`${ENT}/eventos.jsonl`]: [{ ...ev('09:30', 'harness-answer', 'T-001', { agent: 'x' }) }, ev('10:00', 'harness-answer', 'T-001', {})].map((e) => JSON.stringify(e)).join('\n') + '\n',
  });
  const tl = JSON.parse((await call(dir, 'cost', 'timeline', 'ENT-001', '--json')).stdout).timeline;
  assert.ok(tl.items.some((i) => i.type === 'approval'));
  assert.ok(tl.items.some((i) => i.type === 'task' && i.task === 'T-001'));
});

async function closedDelivery(withEvents = true, folder = true) {
  const dir = await makeRepo({ '.baco/config.yaml': CONFIG, '.gitignore': '.baco/logs/\n' });
  g(dir, 'checkout', '-q', '-b', 'develop');
  g(dir, 'checkout', '-q', '-b', 'baco/ENT-001');
  commit(dir, folder ? { [`${ENT}/plano.md`]: '# Plano\n' } : { 'a.txt': 'ok\n' }, 'ent work');
  g(dir, 'checkout', '-q', 'develop');
  g(dir, 'merge', '-q', '--no-ff', 'baco/ENT-001', '-m', 'merge ENT-001');
  mkdirSync(join(dir, '.baco', 'logs'), { recursive: true });
  if (withEvents) writeFileSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl'), EVENTS.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return dir;
}

// The junction made by a script of the project: no merge-check says it, git does.
const commitAt = (dir, date, ...args) => execFileSync('git', args, { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });

async function scriptMerged(how) {
  const dir = await makeRepo({ '.baco/config.yaml': CONFIG, '.gitignore': '.baco/logs/\n', [`${ENT}/plano.md`]: '# Plano\n' });
  g(dir, 'checkout', '-q', '-b', 'develop');
  g(dir, 'checkout', '-q', '-b', 'baco/ENT-001');
  commit(dir, { 'a.txt': 'ok\n' }, 'ent work');
  g(dir, 'checkout', '-q', 'develop');
  commit(dir, { 'b.txt': 'other\n' }, 'other work');
  if (how === 'squash') {
    g(dir, 'merge', '-q', '--squash', 'baco/ENT-001');
    commitAt(dir, at('12:30'), 'commit', '-q', '-m', 'squash');
  } else if (how !== 'none') {
    commitAt(dir, at('12:30'), 'merge', '-q', '--no-ff', 'baco/ENT-001', '-m', 'merge');
    if (how === 'tag') g(dir, 'tag', 'entrega/ENT-001');
    // Later adjustments of the same branch, merged again: the first junction stays.
    g(dir, 'checkout', '-q', 'baco/ENT-001');
    commit(dir, { 'c.txt': 'fix\n' }, 'adjust');
    g(dir, 'checkout', '-q', 'develop');
    commitAt(dir, at('15:00'), 'merge', '-q', '--no-ff', 'baco/ENT-001', '-m', 'merge again');
  }
  const events = EVENTS.filter((e) => e.kind !== 'merge-check');
  mkdirSync(join(dir, '.baco', 'logs'), { recursive: true });
  writeFileSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return dir;
}
const timelineOf = async (dir) => JSON.parse((await call(dir, 'cost', 'timeline', 'ENT-001', '--json')).stdout).timeline;

test('timeline: without a merge-check the junction comes from git, by the delivery tag or by the branch merge commit', async () => {
  for (const [how, when] of [['tag', '12:30'], ['branch', '15:00']]) {
    const merge = (await timelineOf(await scriptMerged(how))).items.find((i) => i.type === 'merge');
    assert.equal(new Date(merge?.at ?? 0).toISOString(), at(when), how);
    assert.equal(merge.detail.target, 'develop');
  }
});

test('timeline: a squash or an unmerged branch is no proof of a junction', async () => {
  for (const how of ['squash', 'none']) {
    const tl = await timelineOf(await scriptMerged(how));
    assert.equal(tl.items.find((i) => i.type === 'merge'), undefined, how);
    assert.equal(tl.indicators.approvalToMerge, null, how);
  }
});

test('timeline: a gap that ends with a recorded answer of the person is waiting for them, not unknown', async () => {
  const dir = await deliveryRepo();
  writeFileSync(join(dir, '.baco', 'local.env'), 'TZ=America/Sao_Paulo\n');
  const late = ev('16:00', 'harness-answer', 'FIX-002', { agent: 'implementer-standard' });
  writeFileSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl'), [...EVENTS, late].map((e) => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(join(dir, ENT, 'progresso.md'), [
    '# Progresso', '', '## Instruções da pessoa', '',
    '- 2026-03-10 (abertura) | sem hora não conta',
    '- 2026-03-10 08:00 | dentro de uma tarefa (11:00 UTC), não é espera',
    '- `2026-03-10 11:10 | testei, pode seguir`',
    '', '## Decisões', '', '- 2026-03-10 12:00 | não é resposta da pessoa', '',
  ].join('\n'));
  const tl = await timelineOf(dir);
  const min = 60000;
  // Last event before the answer: merge-check at 12:10 UTC; the answer came at 14:10 UTC.
  assert.equal(tl.indicators.waitingPerson, 120 * min);
  assert.equal(tl.span, 360 * min);
  assert.equal(tl.coveredMs, 115 * min);
  assert.equal(tl.unknownMs, (360 - 115 - 120) * min);
  assert.ok(tl.gaps.every((x) => x.end <= Date.parse(at('12:10')) || x.start >= Date.parse(at('14:10'))));
  const md = (await call(dir, 'cost', 'timeline', 'ENT-001', '--write'), readFileSync(join(dir, ENT, 'linha-do-tempo.md'), 'utf8'));
  assert.match(md, /Espera pela pessoa \(até a resposta registrada\) \| 2 h 00 min/);
  // The hour may carry its offset, which then wins over the person's zone.
  for (const line of ['- `2026-03-10 11:10 -03:00 | pode seguir`', '- 2026-03-10 14:10 (+00:00) | pode seguir', '- 2026-03-10 19:40+05:30 | pode seguir']) {
    writeFileSync(join(dir, ENT, 'progresso.md'), `# Progresso\n\n## Instruções da pessoa\n\n${line}\n`);
    assert.equal((await timelineOf(dir)).indicators.waitingPerson, 120 * min, line);
  }
});

test('cleanup-branches --apply writes the timeline and the consolidated events before deleting the events file', async () => {
  const dir = await closedDelivery();
  const dry = await call(dir, 'cleanup-branches');
  assert.match(dry.stdout, /linha do tempo e os eventos consolidados vão para a pasta da entrega/);
  assert.equal(existsSync(join(dir, ENT, 'linha-do-tempo.md')), false, 'a dry run writes nothing');
  const applied = JSON.parse((await call(dir, 'cleanup-branches', '--apply', '--json')).stdout);
  assert.deepEqual(applied.removedLogs, ['.baco/logs/eventos-ENT-001.jsonl']);
  assert.equal(existsSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl')), false);
  assert.ok(existsSync(join(dir, ENT, 'linha-do-tempo.md')));
  assert.ok(existsSync(join(dir, ENT, 'eventos.jsonl')), 'sanitized events consolidated in the delivery folder');
  // What it kept: the approval and the review rounds survive in the timeline after the events are gone.
  assert.match(readFileSync(join(dir, ENT, 'linha-do-tempo.md'), 'utf8'), /Plano aprovado/);
  const after = await call(dir, 'cost', 'timeline', 'ENT-001', '--json');
  assert.equal(after.code, 0, 'still buildable from eventos.jsonl');
});

test('cleanup-branches --apply keeps the events file when the delivery folder is not there to receive the timeline', async () => {
  const dir = await closedDelivery(true, false);
  const text = await call(dir, 'cleanup-branches', '--apply');
  assert.match(text.stdout, /Mantido \.baco\/logs\/eventos-ENT-001\.jsonl/);
  assert.ok(existsSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl')), 'the events are the only record: kept');
});
