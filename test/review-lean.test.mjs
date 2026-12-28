// Mode enxuto (`review.mode: enxuto`): an `importante` is a fix only when it cites a criterion of the
// delivery or an `always` focus item; after the fix wave a scoped conferência checks each finding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { parseVerdict, VerdictError, findingProblem, readReviewMarker, reviewMarker } from '../skills/baco-sdd/scripts/core/lib/verdict.mjs';
import { t as msg } from '../skills/baco-sdd/scripts/core/lib/messages.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
const cleanup = (t, ...dirs) => t.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const read = (p) => readFileSync(p, 'utf8');
const footer = (md) => JSON.parse(/<!-- baco:parsed (.*) -->\s*$/.exec(md)[1]);
const ENT = 'docs/entregas/ENT-001-a';
const SCOPE = '## O que foi conferido\nLi as mudanças e os critérios da spec.\n';
const spec = `# Spec X\n\n| Campo | Valor |\n|---|---|\n| Código | XX |\n| Versão | 1.0 |\n\n## Histórico\n\n| Versão | Data | Alteração |\n|---|---|---|\n| 1.0 | 2026-01-01 | x |\n\n## Requisitos\n\n- **RF-001 | Criar:** criar coisa.\n\n## Critérios de aceite\n\n- **CA-001 | Cria:** a coisa é criada.\n- **CA-002 | Lista:** a coisa aparece na lista.\n- **CA-003 | Exporta:** a coisa é exportada.\n`;
const plan = (base) => `# Plano\n\n**Specs:** docs/specs/spec-x.md@1.0\n**Base:** ${base}\n**Fora desta entrega:** CA-003\n`;
const LEAN = 'review:\n  mode: enxuto\n  focus:\n    always: [permissão no servidor, dados de outro cliente]\n';

async function leanRepo(t, config = LEAN) {
  const dir = await makeRepo({ 'docs/specs/spec-x.md': spec, '.gitignore': '.baco/logs/\n', '.baco/config.yaml': config });
  cleanup(t, dir);
  const base = commit(dir, { [`${ENT}/plano.md`]: plan('BASE') }, 'plan');
  commit(dir, { [`${ENT}/plano.md`]: plan(base), 'src/a.js': 'a\n' }, 'work');
  return dir;
}
async function prRound(dir, extra = []) {
  const c = capture();
  const code = await main(['build-handoff', 'ENT-001', '--mode', 'pr', '--json', '--cwd', dir, ...extra], c.io);
  if (code !== 0) return { code, out: c.out };
  commit(dir, {}, 'handoff');
  return { code, ...JSON.parse(c.out.stdout) };
}
// With --json; a refused answer writes nothing, so it is run again without --json for its message.
async function importPr(dir) {
  const c = capture();
  const code = await main(['import-pr-verdict', 'ENT-001', '--json', '--cwd', dir], c.io);
  if (code === 0 || code === 3) return { code, data: JSON.parse(c.out.stdout), out: c.out };
  const text = capture();
  await main(['import-pr-verdict', 'ENT-001', '--cwd', dir], text.io);
  return { code, data: null, out: text.out };
}

test('parseVerdict reads the citation marker before or after the impact; it is absent when not written', () => {
  const v = parseVerdict([
    'VEREDITO: ajustes',
    '## Achados',
    '- [importante] [impacto: promessa] [cita: CA-001] src/a.ts:3 - a coisa não é criada',
    '- [importante] [cita: foco: Permissão no servidor] [impacto: risco] src/b.ts:9 - qualquer um apaga',
    '- [importante] [impacto: prova] [cita: algo] src/c.ts:1 - teste frágil',
    '- [crítico] src/d.ts:2 - grava dado errado',
  ].join('\n'), { lean: true });
  assert.deepEqual(v.findings[0].cite, { criterion: 'CA-001' });
  assert.equal(v.findings[0].impact, 'promessa');
  assert.deepEqual(v.findings[1].cite, { focus: 'Permissão no servidor' });
  assert.equal(v.findings[1].impact, 'risco');
  assert.deepEqual(v.findings[2].cite, { invalid: 'algo' });
  assert.equal('cite' in v.findings[3], false);
  // In mode enxuto, ajustes with no mandatory-looking finding is decided at import, not refused here.
  assert.equal(parseVerdict('VEREDITO: ajustes\n## Achados\n- [importante] [impacto: fora] a.ts:1 - x\n', { lean: true }).verdict, 'ajustes');
  assert.throws(() => parseVerdict('VEREDITO: aprovado\n## Achados\n- [crítico] a.ts:1 - x\n', { lean: true }), VerdictError);
});

test('findingProblem: a criterion of the delivery or an always item is valid; the rest says why not', () => {
  const ctx = { criteria: new Set(['CA-001', 'CA-002']), focus: ['permissão no servidor', 'dados de outro cliente'] };
  const problem = (cite) => findingProblem({ cite }, ctx);
  assert.equal(problem({ criterion: 'CA-001' }), null);
  assert.equal(problem({ focus: '  Permissao  no Servidor ' }), null);
  assert.equal(problem(undefined), 'missing');
  assert.equal(problem({ criterion: 'CA-009' }), 'unknown_criterion');
  assert.equal(problem({ focus: 'login' }), 'unknown_focus');
  assert.equal(problem({ invalid: 'algo' }), 'malformed');
});

test('the review marker of a handoff lives on its second line only', () => {
  assert.equal(reviewMarker(), '<!-- baco:review enxuto -->');
  assert.equal(reviewMarker({ conference: true, checks: ['FIX-01', 'INT-02'] }), '<!-- baco:review enxuto conferencia FIX-01 INT-02 -->');
  assert.deepEqual(readReviewMarker(`<!-- baco:head abc1234 -->\n${reviewMarker()}\n# x\n`), { lean: true, conference: false, checks: [] });
  assert.deepEqual(readReviewMarker(`<!-- baco:head abc1234 -->\n${reviewMarker({ conference: true, checks: ['FIX-01'] })}\n`), { lean: true, conference: true, checks: ['FIX-01'] });
  assert.equal(readReviewMarker(`<!-- baco:head abc1234 -->\n# x\n${reviewMarker()}\n`), null);
  assert.equal(readReviewMarker(null), null);
});

test('enxuto, full round: crítico and cited importante become fixes; the rest stays on record; the request asks for citations', async (t) => {
  const dir = await leanRepo(t);
  const r1 = await prRound(dir);
  assert.equal(r1.code, 0);
  assert.match(read(join(dir, ENT, 'revisao/handoff-01.md')).split('\n')[1], /^<!-- baco:review enxuto -->$/);
  const request = read(r1.request);
  assert.match(request, /\[cita: CA-/);
  assert.match(request, /permissão no servidor/);
  writeFileSync(r1.answer, [
    'VEREDITO: ajustes',
    SCOPE.trim(),
    '## Achados',
    '- [crítico] [impacto: risco] src/a.js:1 - devolve dado de outra conta',
    '- [importante] [impacto: promessa] [cita: CA-002] src/a.js:2 - a coisa não aparece na lista',
    '- [importante] [impacto: risco] [cita: foco: dados de outro cliente] [cita: CA-001, CA-002] src/a.js:3 - o filtro por cliente some numa busca vazia',
    '- [importante] [impacto: prova] src/a.js:4 - o teste só confere o mock',
    '- [importante] [impacto: promessa] [cita: CA-003] src/a.js:5 - não exporta',
    '- [importante] [impacto: fluxo] [cita: foco: login] src/a.js:6 - a sessão expira cedo',
    '- [sugestão] - nome melhor',
    '',
  ].join('\n'));
  const r = await importPr(dir);
  assert.equal(r.code, 0, r.out.stdout + r.out.stderr);
  assert.deepEqual(r.data.fixes, ['FIX-01.md', 'FIX-02.md', 'FIX-03.md']);
  assert.equal(r.data.verdict, 'ajustes');
  assert.equal(r.data.mode, 'enxuto');
  assert.deepEqual(r.data.pending.map((p) => [p.finding, p.reason]), [[4, 'missing'], [5, 'unknown_criterion'], [6, 'unknown_focus'], [7, 'sugestao']]);
  assert.match(read(join(dir, ENT, 'tarefas/FIX-02.md')), /- \*\*Cita:\*\* CA-002\n/);
  assert.match(read(join(dir, ENT, 'tarefas/FIX-02.md')), /\| CAs \| `CA-002` \|/);
  assert.match(read(join(dir, ENT, 'tarefas/FIX-03.md')), /- \*\*Cita:\*\* foco: dados de outro cliente; CA-001; CA-002\n/);
  assert.match(read(join(dir, ENT, 'tarefas/FIX-03.md')), /\| CAs \| `CA-001, CA-002` \|/);
  const f = footer(read(join(dir, ENT, 'revisao/veredito-01.md')));
  assert.equal(f.mode, 'enxuto');
  assert.equal(f.pending.length, 4);
  // Round 1 of 2: its fixes are cycle 1; round 3 is the one that asks for a decision.
  assert.equal(msg('pt-BR', 'verdict.cycles', { round: 1, max: 2, decision: 3 }),
    'Rodada 1 da revisão externa, limite 2: as correções desta rodada são o ciclo 1 de 2. Se a rodada 3 ainda não aprovar, eu paro e peço a decisão da pessoa.');
  assert.match(msg('en', 'verdict.cycles', { round: 1, max: 2, decision: 3 }), /cycle 1 of 2.*round 3/s);
});

test('the import says which round asks for a decision (both modes, the rule unchanged)', async (t) => {
  const dir = await leanRepo(t, 'review:\n  mode: completo\n  external_rounds_max: 1\n');
  const r1 = await prRound(dir);
  writeFileSync(r1.answer, `VEREDITO: ajustes\n${SCOPE}## Achados\n- [crítico] [impacto: risco] src/a.js:1 - devolve dado de outra conta\n`);
  const first = capture();
  assert.equal(await main(['import-pr-verdict', 'ENT-001', '--cwd', dir], first.io), 0);
  assert.match(first.out.stdout, /ciclo 1 de 1\. Se a rodada 2 ainda não aprovar/);
  commit(dir, { 'src/a.js': 'fix\n' }, 'fix');
  const r2 = await prRound(dir);
  writeFileSync(r2.answer, `VEREDITO: ajustes\n${SCOPE}## Achados\n- [crítico] [impacto: risco] src/a.js:1 - ainda devolve\n`);
  const second = capture();
  assert.equal(await main(['import-pr-verdict', 'ENT-001', '--cwd', dir], second.io), 3);
  assert.match(second.out.stderr, /A rodada 2 da revisão externa passou do limite de 1 rodadas com correção/);
});

test('enxuto, agent answer with ajustes but nothing mandatory is recorded as aprovado, with the reviewer\'s word kept', async (t) => {
  const dir = await leanRepo(t);
  const r1 = await prRound(dir);
  writeFileSync(r1.answer, `VEREDITO: ajustes\n${SCOPE}## Achados\n- [importante] [impacto: prova] src/a.js:4 - o teste só confere o mock\n`);
  const r = await importPr(dir);
  assert.equal(r.code, 0, r.out.stdout + r.out.stderr);
  assert.equal(r.data.verdict, 'aprovado');
  assert.equal(r.data.reviewerVerdict, 'ajustes');
  assert.deepEqual(r.data.fixes, []);
  const md = read(join(dir, ENT, 'revisao/veredito-01.md'));
  assert.match(md, /^VEREDITO: ajustes/);
  assert.equal(footer(md).verdict, 'aprovado');
  assert.equal(footer(md).reviewerVerdict, 'ajustes');
  // An aprovado with a cited importante becomes ajustes: the rule decides, both ways.
  commit(dir, { 'src/b.js': 'b\n' }, 'more');
  const r2 = await prRound(dir);
  writeFileSync(r2.answer, `VEREDITO: aprovado\n${SCOPE}## Conferência\n## Achados\n- [importante] [impacto: promessa] [cita: CA-001] src/b.js:1 - quebrou a criação\n`);
  const again = await importPr(dir);
  assert.equal(again.code, 0, again.out.stdout + again.out.stderr);
  // A conferência: a new importante there is a residual for the conductor, never a second wave.
  assert.equal(again.data.verdict, 'aprovado');
  assert.deepEqual(again.data.fixes, []);
  assert.equal(again.data.residuals.length, 1);
});

test('enxuto, a person verdict keeps its word: ajustes with nothing mandatory is refused to be asked again', async (t) => {
  const dir = await leanRepo(t);
  await prRound(dir);
  const c = capture();
  const answer = join(dir, 'resposta-pessoa.md');
  writeFileSync(answer, 'VEREDITO: ajustes\n## Achados\n- [importante] src/a.js:4 - o texto do botão está confuso\n');
  assert.equal(await main(['import-verdict', 'ENT-001', answer, '--cwd', dir], c.io), 1);
  assert.match(c.out.stdout, /opcionais|optional/);
  assert.ok(!existsSync(join(dir, ENT, 'revisao/veredito-01.md')));
  writeFileSync(answer, 'VEREDITO: ajustes\n## Achados\n- [importante] [cita: CA-001] src/a.js:4 - a coisa não é criada\n');
  const ok = capture();
  assert.equal(await main(['import-verdict', 'ENT-001', answer, '--json', '--cwd', dir], ok.io), 0, ok.out.stdout);
  assert.deepEqual(JSON.parse(ok.out.stdout).fixes, ['FIX-01.md']);
});

test('enxuto conferência: the request lists the findings to check; each one needs an answer; residuals do not open a second wave', async (t) => {
  const dir = await leanRepo(t);
  const r1 = await prRound(dir);
  writeFileSync(r1.answer, [
    'VEREDITO: ajustes', SCOPE.trim(), '## Achados',
    '- [crítico] [impacto: risco] src/a.js:1 - devolve dado de outra conta',
    '- [importante] [impacto: promessa] [cita: CA-002] src/a.js:2 - a coisa não aparece na lista',
    '',
  ].join('\n'));
  assert.equal((await importPr(dir)).code, 0);
  // The internal final review's own fix, written by the conductor with the same header lines.
  commit(dir, {
    [`${ENT}/tarefas/INT-01.md`]: '# INT-01 | botão some\n- **Origem:** revisão final 01, achado 2\n- **Gravidade:** importante\n- **Local:** src/a.js:9\n- **Descrição:** o botão some na tela vazia\n',
    'src/a.js': 'fixed\n',
  }, 'fix wave');
  // A check that does not exist, or a task without a severity, is refused before anything is written.
  assert.equal((await prRound(dir, ['--check', 'INT-07'])).code, 64);
  commit(dir, { [`${ENT}/tarefas/INT-02.md`]: '# INT-02 | x\n' }, 'bad int');
  assert.equal((await prRound(dir, ['--check', 'INT-02'])).code, 64);
  const r2 = await prRound(dir, ['--check', 'INT-01']);
  assert.equal(r2.code, 0, JSON.stringify(r2));
  assert.match(read(join(dir, ENT, 'revisao/handoff-02.md')).split('\n')[1], /^<!-- baco:review enxuto conferencia FIX-01 FIX-02 INT-01 -->$/);
  const request = read(r2.request);
  for (const re of [/FIX-01 \(crítico\)/, /FIX-02 \(importante\)/, /INT-01 \(importante\)/, /\[não resolvido\]/, /## Fora do escopo/]) assert.match(request, re);
  // Missing the answer for INT-01: the format is refused and nothing is written.
  const partial = [
    'VEREDITO: aprovado', SCOPE.trim(), '## Conferência',
    '- [resolvido] FIX-01 src/a.js:1 - o filtro por conta está no servidor e o teste novo prova',
    '- [resolvido] FIX-02 src/a.js:2 - a lista mostra o item novo',
    '## Achados',
    '## Fora do escopo',
    '- o nome da função poderia ser mais claro',
    '',
  ].join('\n');
  writeFileSync(r2.answer, partial);
  const bad = await importPr(dir);
  assert.equal(bad.code, 1);
  assert.match(bad.out.stdout, /INT-01/);
  assert.ok(!existsSync(join(dir, ENT, 'revisao/veredito-02.md')));
  // An unresolved uncited importante (INT-01) becomes a residual and does not open a second wave.
  writeFileSync(r2.answer, partial.replace('VEREDITO: aprovado', 'VEREDITO: ajustes').replace('## Achados', '- [não resolvido] INT-01 src/a.js:9 - o botão ainda oscila\n## Achados'));
  const r = await importPr(dir);
  assert.equal(r.code, 0, r.out.stdout + r.out.stderr);
  assert.equal(r.data.verdict, 'aprovado');
  assert.equal(r.data.reviewerVerdict, 'ajustes');
  assert.deepEqual(r.data.fixes, []);
  assert.deepEqual(r.data.residuals.map((x) => x.ref), ['INT-01']);
  assert.deepEqual(r.data.outOfScope, ['o nome da função poderia ser mais claro']);
});

test('enxuto conferência: an unresolved importante citing a delivery CA or always-focus item never auto-approves', async (t) => {
  const dir = await leanRepo(t);
  const r1 = await prRound(dir);
  writeFileSync(r1.answer, [
    'VEREDITO: ajustes', SCOPE.trim(), '## Achados',
    '- [importante] [impacto: promessa] [cita: CA-009] [cita: CA-002] src/a.js:2 - a coisa não aparece na lista',
    '',
  ].join('\n'));
  assert.equal((await importPr(dir)).code, 0);
  commit(dir, { 'src/a.js': 'try 1\n' }, 'fix 1');
  const r2 = await prRound(dir);
  writeFileSync(r2.answer, `VEREDITO: ajustes\n${SCOPE}## Conferência\n- [não resolvido] FIX-01 src/a.js:2 - continua sem provar CA-002\n## Achados\n`);
  const second = await importPr(dir);
  assert.equal(second.code, 0, second.out.stdout + second.out.stderr);
  assert.equal(second.data.verdict, 'ajustes');
  assert.deepEqual(second.data.fixes, ['FIX-02.md']);
  assert.deepEqual(second.data.residuals, []);
  const fix2 = read(join(dir, ENT, 'tarefas/FIX-02.md'));
  assert.match(fix2, /- \*\*Gravidade:\*\* importante\n/);
  assert.match(fix2, /- \*\*Cita:\*\* CA-009; CA-002\n/);
  assert.match(fix2, /^# FIX-02 \| a coisa não aparece na lista\n- \*\*Origem:\*\* veredito-02, conferência de FIX-01\n/);
  assert.match(fix2, /- \*\*Local:\*\* src\/a\.js:2\n- \*\*Descrição:\*\* a coisa não aparece na lista \(na conferência: continua sem provar CA-002\)\n/);
});

test('monotonic finding IDs: FIX numbering never reuses numbers seen in relatorios/, revisao/ or git commits', async (t) => {
  const dir = await leanRepo(t);
  commit(dir, { [`${ENT}/relatorios/FIX-01.md`]: '# FIX-01\n', [`${ENT}/revisao/FIX-02-revisao-01.md`]: 'Veredito: aprovado\n' }, 'earlier fixes');
  const r1 = await prRound(dir);
  writeFileSync(r1.answer, `VEREDITO: ajustes\n${SCOPE}## Achados\n- [crítico] [impacto: risco] src/a.js:1 - falha grave\n`);
  const r = await importPr(dir);
  assert.equal(r.code, 0, r.out.stdout + r.out.stderr);
  assert.deepEqual(r.data.fixes, ['FIX-03.md']);
});

test('enxuto conferência: an open crítico opens a second wave; still open past the limit asks the person (exit 3)', async (t) => {
  const dir = await leanRepo(t);
  const r1 = await prRound(dir);
  writeFileSync(r1.answer, `VEREDITO: ajustes\n${SCOPE}## Achados\n- [crítico] [impacto: risco] src/a.js:1 - devolve dado de outra conta\n`);
  assert.equal((await importPr(dir)).code, 0);
  commit(dir, { 'src/a.js': 'try 1\n' }, 'fix 1');
  const r2 = await prRound(dir);
  writeFileSync(r2.answer, `VEREDITO: ajustes\n${SCOPE}## Conferência\n- [não resolvido] FIX-01 src/a.js:1 - ainda devolve a outra conta\n## Achados\n`);
  const second = await importPr(dir);
  assert.equal(second.code, 0, second.out.stdout + second.out.stderr);
  assert.equal(second.data.verdict, 'ajustes');
  assert.deepEqual(second.data.fixes, ['FIX-02.md']);
  const fix2 = read(join(dir, ENT, 'tarefas/FIX-02.md'));
  assert.match(fix2, /- \*\*Origem:\*\* veredito-02, conferência de FIX-01\n- \*\*Gravidade:\*\* crítico\n/);
  assert.match(fix2, /\| Classe \| `arriscada` \|/);
  commit(dir, { 'src/a.js': 'try 2\n' }, 'fix 2');
  const r3 = await prRound(dir);
  assert.match(read(join(dir, ENT, 'revisao/handoff-03.md')).split('\n')[1], /conferencia FIX-02 -->$/);
  writeFileSync(r3.answer, `VEREDITO: ajustes\n${SCOPE}## Conferência\n- [não resolvido] FIX-02 src/a.js:1 - continua\n## Achados\n`);
  const third = await importPr(dir);
  assert.equal(third.code, 3);
  assert.equal(third.data.round, 3);
  assert.equal(third.data.verdict, 'ajustes');
  assert.deepEqual(third.data.fixes, ['FIX-03.md']);
});

test('completo: --check is refused and the handoff carries no review marker', async (t) => {
  const dir = await leanRepo(t, 'review:\n  mode: completo\n');
  const r1 = await prRound(dir);
  assert.equal(r1.code, 0);
  assert.doesNotMatch(read(join(dir, ENT, 'revisao/handoff-01.md')), /baco:review/);
  writeFileSync(r1.answer, `VEREDITO: ajustes\n${SCOPE}## Achados\n- [importante] [impacto: prova] src/a.js:4 - o teste só confere o mock\n`);
  const r = await importPr(dir);
  assert.deepEqual(r.data, { verdict: 'ajustes', round: 1, fixes: ['FIX-01.md'], answer: '.baco/logs/revisao-pr/ENT-001-r01/resposta.md' });
  commit(dir, { 'src/a.js': 'x\n' }, 'fix');
  assert.equal((await prRound(dir, ['--check', 'FIX-01'])).code, 64);
});

test('the decision round is named exactly in both languages', () => {
  assert.match(msg('pt-BR', 'verdict.rounds_exceeded', { round: 4, max: 3 }), /rodada 4 .*limite de 3 rodadas/);
  assert.match(msg('en', 'verdict.rounds_exceeded', { round: 4, max: 3 }), /Round 4 .*limit of 3 rounds/);
});
