// A review is not refused for its form alone: earlier findings have their own section, lines without a
// severity are observations, and everything that looks like a real finding is still refused or counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { git } from '../skills/baco-sdd/scripts/core/lib/git.mjs';
import { parseVerdict, leanOutcome, leftOpen, citesOf, citeText, VerdictError } from '../skills/baco-sdd/scripts/core/lib/verdict.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

const CASE_1 = [
  'Veredito: aprovado', '',
  '## Achados', '',
  'Nenhum achado crítico, importante ou sugestão.', '',
  '- **Carrinho.** `src/a.js:12` soma os itens. Segue a [tabela de preços](https://example.com/doc).',
  '- **Testes novos.** O caso [CT-070] confere a recusa.', '',
].join('\n');
const CASE_2 = [
  'Veredito: aprovado', '',
  '## Achados anteriores', '',
  '- [fechado] Revisão 01, CA-001. `src/a.js:10-14` - O total passou a incluir o frete.',
  '- [aberto] Revisão 02, sugestão. `src/a.js:20` - O nome segue longo.', '',
  '## Achados', '',
  '- [sugestão] [impacto: fora] `src/a.js:30` - Caso raro.', '',
].join('\n');

const MODES = [['full', {}], ['lean', { lean: true }]];
const doc = (verdict, section, ...lines) => [`Veredito: ${verdict}`, `## ${section}`, ...lines, ''].join('\n');
const refused = (md, options, key) => assert.throws(() => parseVerdict(md, options),
  (e) => e instanceof VerdictError && (!key || e.reason.key === `verdict.reason.${key}`), md);

test('positive notes listed under Achados are observations, not malformed findings', () => {
  for (const [, options] of MODES) {
    const v = parseVerdict(CASE_1, options);
    assert.equal(v.verdict, 'aprovado');
    assert.deepEqual(v.findings, []);
    assert.equal(v.observations.length, 2);
    assert.match(v.observations[1], /\[CT-070\]/);
  }
});

test('lines that start with an identifier or a link are observations', () => {
  const v = parseVerdict(doc('aprovado', 'Achados',
    '- [CT-070] confere a recusa.', '- **[CA-235]** coberto.', '- [ADR-012], [RF-EMP-001] respeitados.',
    '- [texto](https://example.com) foi seguido.', '1. o caso usa [alto] no meio.'));
  assert.deepEqual(v.findings, []);
  assert.equal(v.observations.length, 5);
});

test('a finding that is only badly written is still refused', () => {
  const lines = [
    '- src/a.js:1 [crítico] falha', '- O caso [CA-001] quebra [importante] aqui', '- crítico: falha', '- **Crítico** falha',
    '- [alto] src/a.js:1 - falha', '- [bloqueante] falha', '- src/a.js:1 [bloqueante] falha', '- [x] falha',
    '- [impacto: risco] src/a.js:1 - falha', '- src/a.js:1 [impacto: risco] falha', '- [cita: CA-001] falha',
    '- [CA-001] [crítico] falha', '- [CA-001] crítico: falha', '- [CA-001] [impacto: risco] falha',
    '- [texto](https://example.com) [crítico] falha', '- [crítico]',
  ];
  for (const [, options] of MODES) {
    for (const line of lines) refused(doc('aprovado', 'Achados', line), options, 'malformed_finding');
  }
});

test('earlier findings have their own section, with or without brackets or bold', () => {
  for (const [, options] of MODES) {
    const v = parseVerdict(CASE_2, options);
    assert.deepEqual(v.findings.map((f) => f.severity), ['sugestão']);
    assert.deepEqual(v.previous.map((p) => [p.resolved, p.severity, p.location]),
      [[true, null, 'src/a.js:10-14'], [false, 'sugestão', 'src/a.js:20']]);
    assert.equal(v.observations, undefined);
  }
  const v = parseVerdict(doc('aprovado', 'Achados da revisão anterior',
    '- fechado: `src/a.js` - ok', '- **Fechado** FIX-01 sem sobra', '- INT-02 (importante): resolvido',
    '- [corrigido] T-003 src/b.js:2 - ok', '- Revisão 01 sem estado'));
  assert.deepEqual(v.previous.map((p) => [p.id, p.resolved]),
    [[null, true], ['FIX-01', true], ['INT-02', true], ['T-003', true], [null, null]]);
  assert.equal(v.previous[2].severity, 'importante');
  assert.equal(v.observations.length, 1);
  const open = parseVerdict(doc('ajustes', 'Achados anteriores (revisão 02)',
    '- [aberto] a', '- não resolvido: b', '- [não fechado] c', '- **Reaberto** d', '- parcialmente fechado: e',
    '- [fechado parcialmente] f'));
  assert.deepEqual(open.previous.map((p) => p.resolved), [false, false, false, false, false, false]);
});

test('an open earlier finding is a reason for ajustes; an approval over an open crítico or importante is refused', () => {
  for (const [, options] of MODES) {
    assert.equal(parseVerdict(doc('ajustes', 'Achados anteriores', '- [aberto] FIX-01 src/a.js:1 - falta'), options).verdict, 'ajustes');
    refused(doc('ajustes', 'Achados anteriores', '- [fechado] FIX-01 ok'), options, 'no_findings');
    for (const line of ['- [aberto] revisão 01, crítico: falta', '- **Aberto** [importante] src/a.js:1 - falta',
      '- [aberto] [importante] [impacto: risco] src/a.js:1 - falta', '- [aberto] bloqueante, src/a.js']) {
      refused(doc('aprovado', 'Achados anteriores', line), options, 'contradictory');
      refused(doc('aprovado', 'Achados', line.replace('**Aberto**', '[aberto]').replace(/\[aberto\] (.*)/, '[aberto] $1')), options);
    }
    assert.equal(parseVerdict(doc('aprovado', 'Achados anteriores',
      '- [aberto] [importante] [impacto: fora] src/a.js:1 - pode esperar'), options).verdict, 'aprovado');
  }
});

test('a new finding written in the earlier findings section still counts', () => {
  for (const [, options] of MODES) {
    refused(doc('aprovado', 'Achados anteriores', '- [crítico] src/a.js:1 - novo'), options, 'contradictory');
    refused(doc('aprovado', 'Achados anteriores', '[crítico] src/a.js:1 - novo'), options, 'contradictory');
    refused(doc('aprovado', 'Achados anteriores', '- [crítico]'), options, 'malformed_finding');
    const v = parseVerdict(doc('ajustes', 'Achados anteriores', '- [crítico] src/a.js:1 - novo'), options);
    assert.equal(v.findings.length, 1);
    assert.equal(v.previous, undefined);
  }
});

test('a finding without its form is refused wherever it is written', () => {
  for (const [, options] of MODES) {
    for (const line of ['- [aberto] [impacto: risco] src/a.js:1 - falha', '- src/a.js:1 [Crítico - segurança] falha',
      '- src/a.js:1 [severidade: crítico] falha']) {
      refused(doc('aprovado', 'Achados', line), options, 'malformed_finding');
    }
    for (const line of ['- crítico: falha nova', '- **Importante** falha nova', '- [bloqueante] falha nova']) {
      refused(doc('aprovado', 'Achados anteriores', line), options, 'malformed_finding');
    }
  }
});

test('the conferência accepts fechado and aberto and ignores plain observations', () => {
  const v = parseVerdict(doc('ajustes', 'Conferência',
    '- [fechado] FIX-01 src/a.js:1 - ok', '- [aberto] INT-02 - falta', '- A ordem foi preservada [matriz](https://example.com).',
    '1. A tabela ganhou a linha 5 (`T-006`), sem outra mudança.'), { lean: true });
  assert.deepEqual(v.checks.map((c) => [c.id, c.resolved]), [['FIX-01', true], ['INT-02', false]]);
  assert.equal(v.observations.length, 2);
  // A finding under check that only an observation mentions has no answer.
  assert.throws(() => leanOutcome(parseVerdict(doc('ajustes', 'Conferência', '- [aberto] INT-02 - falta', '- A rota do FIX-01 mudou.'), { lean: true }),
    { criteria: new Set(), focus: [], conference: [{ id: 'FIX-01', severity: 'crítico' }, { id: 'INT-02', severity: 'crítico' }] }),
  (e) => e.reason.key === 'verdict.reason.check_missing');
  for (const line of ['- FIX-01: resolvido', '- [fechado] sem código', '- resolvido, sem código', '- [ok] tudo certo',
    '- [crítico] quebra nova', '- crítico: quebra nova', '- src/a.js:1 [crítico] quebra', '- [resolvido] FIX-01']) {
    refused(doc('aprovado', 'Conferência', line), { lean: true }, 'malformed_check');
  }
});

test('a conferência line takes the state before or after the finding, and any open one wins', () => {
  const check = (line) => parseVerdict(doc('ajustes', 'Conferência', line, '- [aberto] INT-09 - falta'), { lean: true }).checks[0];
  for (const line of ['- [resolvido] FIX-01 src/a.js:10 - valida o dono', '- resolvido FIX-01 src/a.js:10 - valida o dono',
    '- FIX-01 src/a.js:10 - resolvido: valida o dono', '- **FIX-01** (resolvido) `src/a.js:10` — valida o dono',
    '- FIX-01: resolvido. src/a.js:10 - valida o dono', '- **Resolvido:** fix-01 src/a.js:10 - valida o dono']) {
    const { id, resolved, location, text } = check(line);
    assert.deepEqual([id, resolved, location, text], ['FIX-01', true, 'src/a.js:10', 'valida o dono'], line);
  }
  for (const line of ['- [fechado] FIX-01 a.js:10 - fechado na tela, aberto no servidor', '- FIX-01 a.js:10 - não resolvido: falta o dono',
    '- ainda aberto FIX-01 a.js:10 - falta', '- [resolvido] FIX-01 a.js:10 - resolvido parcialmente', '- FIX-01 a.js:10 - aberto',
    '- [fechado] FIX-01 a.js:10 - fechado na tela, mas ainda aberto no servidor', '- [fechado] FIX-01 a.js:10 - fechado na tela mas não resolvido no servidor',
    '- FIX-01 a.js:10 - fechado na tela, porém continua aberto', '- [resolvido] FIX-01 a.js:10 - parcialmente corrigido', '- [resolvido] FIX-01 a.js:10 - pendente de teste',
    '- [resolvido] FIX-01 a.js:10 - pendente o teste do servidor', '- [resolvido] FIX-01 a.js:10 - itens 1 e 2: pendentes no servidor',
    '- FIX-01 a.js:10 - corrigido no cadastro, pendentes as verificações de permissão na edição e na exclusão',
    '- [resolvido] FIX-01 a.js:10 - corrigido no cadastro, pendentes testes de permissão', '- [resolvido] FIX-01 a.js:10 - corrigido na tela, mas pendentes os testes',
    '- FIX-01 a.js:10 - resolvido na tela, aberto o problema no servidor', '- FIX-01 a.js:10 - resolvido na tela, abertas duas falhas no servidor']) {
    assert.equal(check(line).resolved, false, line);
  }
  // An open and a closed word together name two groups of things, not the state of the finding.
  for (const [line, text] of [['- [resolvido] FIX-01 a.js:10 - Pendentes e concluídos agora aparecem em abas separadas.', 'Pendentes e concluídos agora aparecem em abas separadas.'],
    ['- [resolvido] FIX-01 a.js:10 - Fechados e abertos agora aparecem em abas separadas', 'Fechados e abertos agora aparecem em abas separadas'],
    ['- FIX-01 a.js:10 - Pendentes e concluídos em abas separadas: resolvido', 'Pendentes e concluídos em abas separadas: resolvido'],
    ['- FIX-01 - Pendentes e concluídos agora aparecem em abas separadas: resolvido', 'Pendentes e concluídos agora aparecem em abas separadas: resolvido']]) {
    const { resolved, text: said } = check(line);
    assert.deepEqual([resolved, said], [true, text], line);
  }
  // With no state in the line, the finding is still open.
  for (const line of ['- FIX-01 a.js:10 - pendentes e concluídos na mesma aba', '- FIX-01 a.js:10 - fechados e abertos na mesma aba',
    '- FIX-01 - Concluídos e pendentes continuam na mesma aba', '- FIX-01 a.js:10 - corrigidos e pendentes de teste os dois casos']) {
    assert.equal(check(line).resolved, false, line);
  }
  assert.equal(check('- [fechado] FIX-01 a.js:10 - fechado na tela, aberto no servidor').text, 'fechado na tela, aberto no servidor');
  assert.equal(check('- FIX-01 a.js:10 - não resolvido: falta o dono').text, 'falta o dono');
  // Two findings in one line, something else before the identifier, or no evidence: not read by guess.
  for (const line of ['- [resolvido] FIX-01, FIX-02 a.js:10 - ok', '- [resolvido] FIX-01/FIX-02 a.js:10 - ok', '- FIX-01 e FIX-02: resolvido, ok',
    '- [crítico] FIX-01 a.js:10 - aberto: falta', '- FIX-01 a.js:10 - valida o dono', '- FIX-01 resolvido', '- resolvido FIX-01']) {
    refused(doc('ajustes', 'Conferência', line), { lean: true }, 'malformed_check');
  }
});

test('an approval over an open conferência item is refused, or said, as for an earlier finding', () => {
  const lists = { criteria: new Set(), focus: [] };
  const read = (line, options) => {
    const parsed = parseVerdict(doc('aprovado', 'Conferência', line), options);
    return options.lean ? { ...leanOutcome(parsed, lists), left: leftOpen(parsed) } : { left: leftOpen(parsed) };
  };
  for (const [, options] of MODES) {
    for (const line of ['- [aberto] FIX-01 a.js:10 - crítico, ainda permite acesso indevido', '- [aberto] FIX-01 a.js:10 - importante: falta o dono',
      '- [aberto] FIX-01 a.js:10 - crítico, fora da promessa']) {
      assert.throws(() => read(line, options), (e) => e.reason?.key === 'verdict.reason.contradictory', line);
    }
    assert.deepEqual(read('- [aberto] FIX-01 a.js:10 - falta o dono', options).left.map((p) => p.id), ['FIX-01']);
    for (const line of ['- [aberto] FIX-01 a.js:10 - sugestão de nome', '- [aberto] FIX-01 a.js:10 - importante, fora da promessa', '- [resolvido] FIX-01 a.js:10 - crítico corrigido']) {
      assert.deepEqual(read(line, options).left, [], line);
    }
  }
  assert.deepEqual(read('- [aberto] FIX-01 a.js:10 - falta o dono', { lean: true }).open.map((p) => p.id), ['FIX-01']);
  // In a conferência the finding's own severity decides, whatever the reviewer's word: never refused here.
  const conference = [{ id: 'FIX-01', severity: 'crítico' }];
  const { fixes, open } = leanOutcome(parseVerdict(doc('aprovado', 'Conferência', '- [aberto] FIX-01 a.js:10 - crítico, fora da promessa'), { lean: true }), { ...lists, conference });
  assert.equal(open, undefined);
  assert.deepEqual([fixes.length, fixes[0].check.severity, fixes[0].check.impact], [1, 'crítico', undefined]);
});

test('an earlier finding with no state follows the rules of Achados for labels', () => {
  for (const [, options] of MODES) {
    for (const line of ['- [alto] src/a.js:1 - permite acesso indevido', '- src/a.js:1 [crítico] permite acesso indevido',
      '- src/a.js:1 [impacto: risco] permite acesso indevido', '- [x] permite acesso indevido']) {
      refused(doc('aprovado', 'Achados anteriores', line), options, 'malformed_finding');
    }
    // With a state, or with no label at all, the form is not a reason to refuse.
    assert.equal(parseVerdict(doc('aprovado', 'Achados anteriores', '- [alto] src/a.js:1 - fechado: valida o dono', '- [CA-001] a.js:2 conferido', '- A ordem foi mantida.'), options).previous.length, 3);
  }
});

test('a PR conference without the Conferência section reads the earlier findings that carry the expected IDs', () => {
  const context = { criteria: new Set(), focus: [], conference: [{ id: 'FIX-01', severity: 'crítico' }, { id: 'FIX-02', severity: 'importante' }] };
  const run = (...lines) => leanOutcome(parseVerdict(doc('ajustes', 'Achados anteriores', ...lines), { lean: true }), context);
  const out = run('- [aberto] FIX-01 src/a.js:1 - falta', '- [fechado] FIX-02 ok', '- [aberto] revisão 01, sem código');
  assert.deepEqual(out.fixes.map((x) => x.check.id), ['FIX-01']);
  for (const lines of [['- [aberto] FIX-01 falta'], ['- [aberto] FIX-01 falta', '- FIX-02 sem estado']]) {
    assert.throws(() => run(...lines), (e) => e.reason.key === 'verdict.reason.check_missing');
  }
  // With the section present, it alone answers the findings under check.
  assert.throws(() => leanOutcome(parseVerdict('Veredito: ajustes\n## Conferência\n- [aberto] FIX-01 falta\n## Achados anteriores\n- [fechado] FIX-02 ok\n',
    { lean: true }), context), (e) => e.reason.key === 'verdict.reason.check_missing');
});

const earlier = (verdict, ...lines) => doc(verdict, 'Achados anteriores', ...lines);
const states = (md, options) => parseVerdict(md, options).previous.map((p) => p.resolved);

test('the state of an earlier finding may come after a separator, anywhere in the line', () => {
  const closed = [
    '- [importante] src/app.js:99 — fechado: o valor passou a vir da configuração.',
    '- [crítico] `src/frete.js:10-12` (formato do código postal) — fechado: aceita os dois formatos.',
    '- [importante] src/estoque.js:20 — contagem em dobro no teste: fechado, porque o relógio é simulado.',
    '- [importante, revisão 01] imagem do produto removida: fechado. O arquivo voltou.',
    '- Crítico em `src/pedido.js:30-35` (total errado no carrinho): fechado. A soma usa o preço certo.',
    '- Importante em `src/pedido.js:50` (cupom ignorado): fechado.',
    '- 1. fechado. O teste confere a ordem.',
    '- Carrinho vazio: fechado — o teste confere o alerta.',
    '- Alertas: fechados.',
    '- Caso do prazo: resolvido para o caso apontado.',
    '- [importante] menu aberto cobre o botão: fechado.',
    '- [importante] [tests/a.test.js:225](file:///tmp/a.test.js#L225) - fechado: a chave mudou.',
  ];
  for (const [, options] of MODES) {
    for (const md of [earlier('aprovado', ...closed), `Veredito: aprovado\n\nAchados anteriores:\n\n${closed.join('\n')}\n`]) {
      const v = parseVerdict(md, options);
      assert.deepEqual(v.findings, []);
      assert.deepEqual(v.previous.map((p) => p.resolved), closed.map(() => true));
      assert.equal(v.observations, undefined);
    }
    assert.deepEqual(states(earlier('ajustes', '- Cálculo do frete grátis: não resolvido por completo. Falta o caso X.'), options), [false]);
    // A closed one followed by an open state: for a crítico or an importante, it is open.
    for (const line of ['- [crítico] `a.js:1` — fechado: a leitura; aberto: a gravação.',
      '- [importante] a.js:1 - fechado na tela, mas no servidor: não resolvido.', '- Crítico no envio: fechado (aberto no reenvio).',
      '- [importante] a.js:1: fechado, parcialmente.', '- [crítico] a.js:1 — aberto (fora da promessa).']) {
      refused(earlier('aprovado', line), options, 'contradictory');
    }
    // No state at all: still a new finding written in the wrong place.
    refused(earlier('aprovado', '- [crítico] a.js:1 - o menu aberto cobre o botão'), options, 'contradictory');
    refused(earlier('aprovado', '- [importante, revisão 01] sem estado'), options, 'malformed_finding');
    refused(earlier('aprovado', '- Crítico em a.js:1 sem estado'), options, 'malformed_finding');
  }
});

test('outside the promise said in words counts as impacto fora on an earlier importante', () => {
  for (const [, options] of MODES) {
    for (const line of ['- [importante] src/cupom.js:40 — aberto (fora da promessa). Fica para depois.',
      '- [importante] a.js:1 - aberto, fora da rodada.', '- [importante] a.js:1 - aberto; fora do escopo desta correção.',
      '- [importante] a.js:1 - aberto. Promessa: fora.']) {
      assert.equal(parseVerdict(earlier('aprovado', line), options).previous[0].impact, 'fora', line);
    }
    refused(earlier('aprovado', '- [importante] a.js:1 — aberto: a rota aceita pedidos fora da promessa de prazo'), options, 'contradictory');
    refused(earlier('aprovado', '- [crítico] a.js:1 — aberto (fora da promessa).'), options, 'contradictory');
  }
});

test('a loose label closes the section, and labelled lines after it still count', () => {
  const tail = ['Testes rodados:', '- `npm test`: saída 0.', 'CAs verificados:', '- CA-001: prova em a.test.js', 'Não verificado: nada.',
    '- coisa solta', 'Julgamento sobre o título (`a.js:240`):', '- Escopo: já existia.', 'Conferência da correção 2 (`git diff a..b`):',
    '- Só o teste mudou.', 'Contagem por severidade', '- crítico: 0'];
  for (const [, options] of MODES) {
    for (const head of ['## Achados\n', '## Achados anteriores\n', 'Achados anteriores:\n', '## Conferência\n', 'Achados: nenhum\n']) {
      const v = parseVerdict(`Veredito: aprovado\n${head}${tail.join('\n')}\n`, options);
      assert.deepEqual([v.findings, v.observations, v.previous, v.checks ?? []], [[], undefined, undefined, []], head);
      refused(`Veredito: aprovado\n${head}Correção 1:\n- [crítico] a.js:1 - falha\n`, options,
        head.startsWith('## Conf') ? 'malformed_check' : 'contradictory');
    }
    for (const line of ['- src/a.js:1 [crítico] falha', '- crítico: falha', '- [alto] falha']) {
      refused(`Veredito: aprovado\n## Achados\nOutra parte:\n${line}\n`, options, 'malformed_finding');
    }
    refused('Veredito: aprovado\n## Achados\nCorreção 1:\n- [aberto] crítico em a.js:1\n', options, 'contradictory');
    refused('Veredito: aprovado\n## Achados anteriores\nCorreção 1:\n- Envio duplicado (crítico): não resolvido\n', options, 'contradictory');
    refused('Veredito: aprovado\n## Conferência\nCorreção 1:\n- FIX-01: não resolvido\n', options, 'malformed_check');
    // `Achados:` and `Achados anteriores:` open their section, whatever follows the colon.
    const v = parseVerdict('Veredito: aprovado\nAchados anteriores: seguem.\n- [fechado] a\nAchados: 1\n- [sugestão] a.js:1 - x\n', options);
    assert.equal(v.previous.length, 1);
    assert.equal(v.findings.length, 1);
    refused('Veredito: aprovado\n## Achados anteriores\nAchados: [crítico] a.js:1 - x\n', options, 'malformed_finding');
  }
});

test('lines that only count findings, or say there is none, are not findings', () => {
  const lines = ['- crítico: 0', '- Crítico: 0.', '- importantes: nenhum', '0 críticos, 0 importantes, 0 sugestões',
    '- 0 críticos, 0 importantes e 0 sugestões.', '- **crítico:** 0, **importante:** 0', '- nenhum', '- Nenhum achado novo.'];
  for (const [, options] of MODES) {
    for (const section of ['Achados', 'Achados anteriores']) {
      const v = parseVerdict(doc('aprovado', section, ...lines), options);
      assert.deepEqual([v.findings, v.previous, v.observations], [[], undefined, undefined]);
    }
    refused(doc('aprovado', 'Achados', '- crítico: 1'), options, 'malformed_finding');
    refused(doc('aprovado', 'Achados', '- crítico: nenhum teste cobre a rota'), options, 'malformed_finding');
  }
});

test('a count of sugestões followed by its description is a sugestão', () => {
  for (const [, options] of MODES) {
    const v = parseVerdict(doc('aprovado', 'Achados', '- Crítico: 0.', '- Importante: 0.', '- Sugestão: 1. O nome do cupom pode ser mais curto.'), options);
    assert.deepEqual(v.findings, [{ severity: 'sugestão', location: null, text: 'O nome do cupom pode ser mais curto.' }]);
    for (const line of ['- Importante: 1. A rota não confere o dono.', '- Crítico: 1. Falha.', '- Sugestão: trocar o nome']) {
      refused(doc('aprovado', 'Achados', line), options, 'malformed_finding');
    }
  }
});

test('an unknown impact name keeps the finding, with no impact and a note of the label', () => {
  const body = doc('ajustes', 'Achados', '- [importante] [impacto: prazo] [cita: CA-001] a.md:4 - falta a data');
  for (const options of [{}, { requireImpact: true }, { lean: true }]) {
    assert.deepEqual(parseVerdict(body, options).findings, [{ severity: 'importante', unknownImpact: 'prazo',
      cite: { criterion: 'CA-001' }, location: 'a.md:4', text: 'falta a data' }]);
    refused(doc('aprovado', 'Achados', '- [importante] [impacto: prazo] a.md:4 - x'), { requireImpact: options.requireImpact }, 'contradictory');
    assert.equal(parseVerdict(doc('aprovado', 'Achados', '- [sugestão] [impacto: outro] a.js:5 - y'), options).findings[0].impact, 'fora');
  }
  refused(doc('ajustes', 'Achados', '- [alto] [impacto: risco] a.js:1 - x'), {}, 'malformed_finding');
});

test('a finding may cite a criterion and an item to always look at, in one marker or in several', () => {
  const lists = { criteria: new Set(['CA-001', 'CA-002']), focus: ['valores em dinheiro', 'login, sessão e senha'] };
  const answer = (marks) => parseVerdict(doc('ajustes', 'Achados', `- [importante] ${marks} src/a.js:3 - soma errada`), { lean: true });
  const both = [{ criterion: 'CA-001' }, { focus: 'valores em dinheiro' }];
  for (const marks of ['[impacto: promessa] [cita: CA-001] [cita: foco: valores em dinheiro]', '[cita: CA-001] [impacto: promessa] [cita: foco: valores em dinheiro]',
    '[impacto: promessa] [cita: CA-001; foco: valores em dinheiro]', '[impacto: promessa] [cita: CA-001, foco: valores em dinheiro]']) {
    const [finding] = answer(marks).findings;
    assert.deepEqual([citesOf(finding), finding.cite, finding.impact, finding.location, finding.text], [both, both[0], 'promessa', 'src/a.js:3', 'soma errada'], marks);
    // Written in the task of the finding and read back from there, nothing is lost.
    assert.equal(citeText(finding), 'CA-001; foco: valores em dinheiro');
    assert.deepEqual(citesOf({ cite: citeText(finding) }), both);
  }
  for (const marks of ['[cita: CA-001, CA-002]', '[cita: CA-001 e CA-002]', '[cita: CA-001/CA-002]', '[cita: CA-001] [cita: CA-002]']) {
    assert.deepEqual(citesOf(answer(marks).findings[0]), [{ criterion: 'CA-001' }, { criterion: 'CA-002' }], marks);
  }
  // A comma inside the item belongs to it.
  assert.deepEqual(citesOf(answer('[cita: foco: login, sessão e senha]').findings[0]), [{ focus: 'login, sessão e senha' }]);
  assert.deepEqual(citesOf({ cite: 'foco: login, e-mail e senha' }), [{ focus: 'login, e-mail e senha' }]);
  // The line of a task written by hand, with code marks and an ID that is not a criterion.
  assert.deepEqual(citesOf({ cite: 'foco: valores em dinheiro`, `CA-012`, `INT-03' }), [{ focus: 'valores em dinheiro' }, { criterion: 'CA-012' }, { invalid: 'INT-03' }]);
  // One valid citation is enough for a fix; with none, the finding stays on record with the reason of the first.
  assert.equal(leanOutcome(answer('[cita: CA-009] [cita: foco: valores em dinheiro]'), lists).fixes.length, 1);
  assert.equal(leanOutcome(answer('[cita: CA-001, CA-009]'), lists).fixes.length, 1);
  const none = leanOutcome(answer('[cita: CA-009] [cita: foco: outro]'), lists);
  assert.deepEqual([none.fixes, none.pending.map((p) => p.reason)], [[], ['unknown_criterion']]);
  // In a conferência, the text of the `Cita` line of the task under check says it the same way.
  const check = (cite) => leanOutcome(parseVerdict(doc('ajustes', 'Conferência', '- [não resolvido] FIX-01 src/a.js:3 - segue errado'), { lean: true }),
    { ...lists, conference: [{ id: 'FIX-01', severity: 'importante', cite }] });
  assert.deepEqual(citesOf(check('CA-009; foco: valores em dinheiro').fixes[0].check), [{ criterion: 'CA-009' }, { focus: 'valores em dinheiro' }]);
  assert.deepEqual([check('CA-009').fixes, check('CA-009').residuals.length], [[], 1]);
});

test('"Fora do escopo" with nothing in it records nothing', () => {
  const out = (line) => parseVerdict(`Veredito: aprovado\n## Achados\nNenhum.\n## Fora do escopo\n${line}\n`, { lean: true }).outOfScope;
  for (const line of ['- Nada.', '- nada', '- **Nenhum.**', '- Nenhum achado adicional.', '- Nada a registrar.', '- Nenhuma observação.']) assert.deepEqual(out(line), [], line);
  for (const line of ['- Nada confere o fuso em src/b.js:4.', '- Nenhum teste cobre a exportação.']) assert.equal(out(line).length, 1, line);
  assert.equal(parseVerdict(doc('aprovado', 'Achados', '- Nada.')).observations, undefined);
});

test('import-verdict warns about an unknown impact name', async (t) => {
  const root = await project(t, 'completo');
  write(root, '.baco/logs/r.md', doc('ajustes', 'Achados', '- [importante] [impacto: prazo] a.js:1 - x'));
  const r = await cli(root, 'import-verdict', 'ENT-001', '.baco/logs/r.md');
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /impacto "prazo"/);
  assert.match(r.out, /FIX-01/);
});

const dir = 'docs/entregas/ENT-001-x';
const report = `${dir}/revisao/T-001-revisao-01.md`;
const write = (root, file, body) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), body); };
async function cli(root, ...args) {
  let out = '', err = '';
  const code = await main([...args, '--cwd', root], {
    stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, out, err };
}
async function project(t, mode) {
  const root = await makeRepo({ '.gitignore': '.worktrees/\n.baco/logs/\n.baco/junit/\n', '.baco/config.yaml': `review:\n  mode: ${mode}\n`, 'a.js': 'initial' }, t);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  commit(root, { [`${dir}/plano.md`]: '**Specs:** docs/specs/spec-a.md@1\n', 'docs/specs/spec-a.md': '- **CA-001 | A:** a\n' }, 'plan');
  return root;
}
async function close(t, mode, body) {
  const root = await project(t, mode);
  const wt = join(root, '.worktrees', 'task');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', wt], root);
  commit(wt, { 'a.js': 'task' }, 'code');
  write(wt, report, body);
  const time = Number(git(['log', '-1', '--format=%ct'], wt)) + 1;
  utimesSync(join(wt, report), time, time);
  return cli(root, 'task-close', 'T-001', '--ent', 'ENT-001');
}

test('task-close accepts both forms that were refused', async (t) => {
  for (const mode of ['completo', 'enxuto']) {
    for (const body of [CASE_1, CASE_2]) {
      const r = await close(t, mode, body);
      assert.equal(r.code, 0, `${mode}: ${r.out}${r.err}`);
    }
  }
});

test('task-close still refuses an approval over an open crítico', async (t) => {
  for (const mode of ['completo', 'enxuto']) {
    for (const body of [doc('aprovado', 'Achados anteriores', '- [aberto] crítico, `src/a.js:1` - falta'),
      doc('aprovado', 'Conferência', '- [aberto] FIX-01 src/a.js:1 - crítico, falta')]) {
      const r = await close(t, mode, body);
      assert.equal(r.code, 4, `${mode}: ${r.out}${r.err}`);
    }
  }
});

test('task-close says in its data how many lines of each report were observations', async (t) => {
  const root = await project(t, 'enxuto');
  write(root, '.baco/config.yaml', 'review:\n  mode: enxuto\ntests:\n  unit:\n    command: "false"\n    junit: .baco/junit/unit.xml\n    default: true\n');
  commit(root, {}, 'tests');
  const wt = join(root, '.worktrees', 'task');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', wt], root);
  commit(wt, { 'a.js': 'task' }, 'code');
  write(wt, report, `${CASE_1}\n## Conferência\n- [aberto] FIX-01 src/a.js:9 - ficou para depois\n`);
  const time = Number(git(['log', '-1', '--format=%ct'], wt)) + 1;
  utimesSync(join(wt, report), time, time);
  const r = await cli(root, 'task-close', 'T-001', '--ent', 'ENT-001', '--json');
  const data = JSON.parse(r.out);
  assert.equal(r.code, 9, r.out + r.err); // the tests after the junction failed
  assert.equal(data.observations, 2);
  assert.equal(data.open.length, 1);
});

test('task-close says what an accepted approval leaves open', async (t) => {
  for (const mode of ['completo', 'enxuto']) {
    // No severity given: the approval stands, and the conductor hears about it.
    const open = await close(t, mode, doc('aprovado', 'Achados anteriores', '- [fechado] achado 1: `src/a.js:1` - corrigido', '- [aberto] achado 2: `src/a.js:9` - ficou para depois'));
    assert.equal(open.code, 0, `${mode}: ${open.out}${open.err}`);
    assert.match(open.out, /T-001 deixa um achado anterior aberto: .*ficou para depois/);
    assert.doesNotMatch(open.out, /corrigido/);
    const notes = await close(t, mode, CASE_1);
    assert.match(notes.out, /T-001-revisao-01\.md.*2 linha\(s\) sem gravidade/);
    assert.doesNotMatch(notes.out, /deixa um achado/);
    // Repeated among the findings of the same answer, or a sugestão: nothing more to say.
    const said = await close(t, mode, `${doc('aprovado', 'Achados anteriores', '- [aberto] achado 2: `src/a.js:9` - nome longo', '- [aberto] sugestão, `src/a.js:20` - outro')}\n## Achados\n- [sugestão] [impacto: fora] \`src/a.js:9\` - nome longo\n`);
    assert.equal(said.code, 0, said.out + said.err);
    assert.doesNotMatch(said.out, /deixa um achado|sem gravidade/);
  }
});

test('import-verdict does not say that an open earlier finding got no task when it came back as a finding', async (t) => {
  const root = await project(t, 'completo');
  write(root, '.baco/logs/r.md', `${doc('ajustes', 'Achados anteriores', '- [aberto] FIX-01 `a.js:1` - falta')}\n## Achados\n- [crítico] [impacto: promessa] \`a.js:1\` - falta\n`);
  const r = await cli(root, 'import-verdict', 'ENT-001', '.baco/logs/r.md');
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /FIX-01\.md/);
  assert.doesNotMatch(r.out, /segue aberto/);
});

test('import-verdict warns about observations and about earlier findings still open', async (t) => {
  for (const mode of ['completo', 'enxuto']) {
    const root = await project(t, mode);
    write(root, '.baco/logs/r.md', CASE_1);
    const r = await cli(root, 'import-verdict', 'ENT-001', '.baco/logs/r.md', '--json');
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).observations.length, 2);
    const text = await cli(root, 'import-verdict', 'ENT-001', '.baco/logs/r.md');
    assert.match(text.out, /2 linha\(s\) sem gravidade/);
    write(root, '.baco/logs/o.md', doc('ajustes', 'Achados anteriores', '- [aberto] FIX-01 `src/a.js:1` - falta'));
    const open = await cli(root, 'import-verdict', 'ENT-001', '.baco/logs/o.md');
    // Third round: past the limit of mode enxuto it asks the person (exit 3).
    assert.equal(open.code, mode === 'enxuto' ? 3 : 0, open.out + open.err);
    assert.match(open.out + open.err, /segue aberto.*FIX-01/);
    assert.equal(JSON.parse(/<!-- baco:parsed (.*) -->/.exec(readFileSync(join(root, dir, 'revisao', 'veredito-03.md'), 'utf8'))[1]).verdict, 'ajustes');
  }
});

test('an agent reviewer in mode enxuto is never recorded as approved over an earlier finding still open', async (t) => {
  const root = await project(t, 'enxuto');
  const base = git(['rev-parse', 'HEAD'], root);
  commit(root, { [`${dir}/plano.md`]: `**Specs:** docs/specs/spec-a.md@1\n**Base:** ${base}\n` }, 'base');
  const h = await cli(root, 'build-handoff', 'ENT-001', '--mode', 'pr', '--json');
  assert.equal(h.code, 0, h.out + h.err);
  commit(root, {}, 'handoff');
  writeFileSync(JSON.parse(h.out).answer, `${doc('ajustes', 'Achados anteriores', '- [aberto] revisão 01, `src/a.js:1` - falta')}## O que foi conferido\nA\n`);
  const r = await cli(root, 'import-pr-verdict', 'ENT-001', '--json');
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(JSON.parse(r.out).verdict, 'ajustes');
});

test('fix-wave reports an earlier finding left open by the final review', async (t) => {
  const root = await project(t, 'enxuto');
  write(root, `${dir}/revisao/revisao-final-01.md`, doc('ajustes', 'Achados anteriores', '- [aberto] crítico `src/a.js:1` - falta'));
  const r = await cli(root, 'fix-wave', 'ENT-001', '--final', `${dir}/revisao/revisao-final-01.md`, '--json');
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(JSON.parse(r.out).pending.map((p) => p.reason), ['previous_open']);
});

test('fix-wave refuses a final review that approves over an open conferência item, saying why', async (t) => {
  const root = await project(t, 'enxuto');
  write(root, `${dir}/revisao/revisao-final-01.md`, doc('aprovado', 'Conferência', '- [aberto] FIX-01 a.js:10 - crítico, ainda permite acesso indevido'));
  const r = await cli(root, 'fix-wave', 'ENT-001', '--final', `${dir}/revisao/revisao-final-01.md`, '--json');
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(JSON.parse(r.out).error.key, 'verdict.invalid');
});
