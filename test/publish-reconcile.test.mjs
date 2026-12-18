import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { git, revParse } from '../skills/baco-sdd/scripts/lib/git.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

const ENT = 'docs/entregas/ENT-001-teste';
const read = (root, rel) => readFileSync(join(root, rel), 'utf8');
const write = (root, rel, body) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };

async function cli(root, ...args) {
  let out = '', err = '';
  const code = await main([...args, '--cwd', root, '--json'], {
    stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, data: out ? JSON.parse(out) : {}, err };
}

const SPEC = [
  '# Spec Demo', '',
  '| Campo | Valor |', '|---|---|',
  '| Código | DEM |', '| Versão | 1.0 |', '| Status | Aprovada |', '',
  '## Histórico', '', '| Versão | Data | Alteração |', '|---|---|---|', '| 1.0 | 2026-01-01 | inicial |', '',
  '## Requisitos', '', '- **RF-001 | Criar:** cria item.', '',
  '## Critérios de aceite', '', '- **CA-001 | Cria:** item aparece salvo.',
  '- **CA-002 | Lista:** item aparece na lista.', '',
].join('\n');

const CATALOG = [
  '# Catálogo de specs', '',
  '| Código | Spec | Versão | Situação documental | Implementação | Versão implementada | Validação | Versão validada |',
  '|---|---|---|---|---|---|---|---|',
  '| DEM | [Demo](spec-demo.md) | 1.0 | Aprovada | não iniciada | — | pendente | — |', '',
].join('\n');

const PLAN = (base) => [
  '# Plano | ENT-001 Demo inicial', '',
  '**Specs:** docs/specs/spec-demo.md@1.0',
  `**Base:** ${base}`, '',
  '## Tarefas', '',
  '| Tarefa | CAs | Resultado esperado | Arquivos prováveis | Classe | Nível/esforço | Harness e modelo | Parte | Faixa | Dependências |',
  '|---|---|---|---|---|---|---|---|---|---|',
  '| `T-001` | `CA-001` | Cria item no servidor | `src/a.js` | `padrão` | `medio/medio` | `antigravity-claude: sonnet, medium` | `back-end` | `A` | nenhuma |',
  '| `T-002` | `CA-002` | Lista itens na tela | `src/b.js` | `mecânica` | `leve/baixo` | `antigravity: hydrogen, low` | `front-end` | `B` | `T-001` |', '',
  '## Detalhes das tarefas', '',
  '### `T-001`', '',
  '- **Critério de pronto:** teste de criação passa.',
  '- **Testes da tarefa:** `tests/a.test.js`', '',
].join('\n');

test('publish-tasks refuses unapproved plan, previews without --apply, writes idempotently with --apply', async (t) => {
  const root = await makeRepo({
    '.gitignore': '.baco/logs/\n',
    '.baco/config.yaml': 'tracker: [files]\n',
    'docs/specs/spec-demo.md': SPEC,
    'docs/catalogo-de-specs.md': CATALOG,
  }, t);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  const base = revParse('HEAD', root);
  commit(root, { [`${ENT}/plano.md`]: PLAN(base), [`${ENT}/progresso.md`]: '# Progresso | ENT-001\n' }, 'plan');

  // Unapproved plan is refused when gates.plan is on.
  const denied = await cli(root, 'publish-tasks', 'ENT-001');
  assert.equal(denied.code, 4);

  // Approve plan, then preview.
  write(root, `${ENT}/aprovacao-plano.md`, '# Aprovação\n');
  const preview = await cli(root, 'publish-tasks', 'ENT-001');
  assert.equal(preview.code, 0, preview.err);
  assert.equal(preview.data.applied, false);
  assert.deepEqual(preview.data.created, ['T-001', 'T-002']);
  assert.equal(existsSync(join(root, ENT, 'tarefas/T-001.md')), false);

  // Apply creates both files with template fields and details.
  const applied = await cli(root, 'publish-tasks', 'ENT-001', '--apply', '--no-github');
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.data.applied, true);
  assert.deepEqual(applied.data.created, ['T-001', 'T-002']);
  const t1 = read(root, `${ENT}/tarefas/T-001.md`);
  assert.match(t1, /\| CAs \| `CA-001` \|/);
  assert.match(t1, /\| Parte \| `back-end` \|/);
  assert.match(t1, /teste de criação passa/);
  assert.match(read(root, `${ENT}/tarefas/T-002.md`), /\| Dependências \| `T-001` \|/);

  // Re-running preserves human edits (idempotent).
  write(root, `${ENT}/tarefas/T-001.md`, t1 + '\nNota manual\n');
  const again = await cli(root, 'publish-tasks', 'ENT-001', '--apply', '--no-github');
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(again.data.created, []);
  assert.deepEqual(again.data.existing, ['T-001', 'T-002']);
  assert.match(read(root, `${ENT}/tarefas/T-001.md`), /Nota manual/);
});

test('reconcile-close previews and applies catalog update, override, validation, timeline and session audit', async (t) => {
  const root = await makeRepo({
    '.gitignore': '.baco/logs/\n',
    '.baco/config.yaml': 'tracker: [files]\n',
    'docs/specs/spec-demo.md': SPEC,
    'docs/catalogo-de-specs.md': CATALOG,
  }, t);
  const base = revParse('HEAD', root);
  commit(root, {
    [`${ENT}/plano.md`]: PLAN(base),
    [`${ENT}/progresso.md`]: '# Progresso | ENT-001\n',
    [`${ENT}/revisao/trace-spec-demo.json`]: JSON.stringify({
      cas: [{ ca: 'CA-001', status: 'proven' }, { ca: 'CA-002', status: 'proven' }],
    }),
    [`${ENT}/revisao/veredito-01.md`]: 'VEREDITO: aprovado\n\n<!-- baco:parsed {"verdict":"aprovado"} -->\n',
  }, 'deliver');
  const deliveredSha = revParse('HEAD', root);
  git(['tag', 'entrega/ENT-001', deliveredSha], root);

  const preview = await cli(root, 'reconcile-close', 'ENT-001');
  assert.equal(preview.code, 0, preview.err);
  assert.equal(preview.data.applied, false);
  assert.equal(preview.data.specs[0].code, 'DEM');
  assert.equal(preview.data.specs[0].impl, 'implementada');
  assert.equal(preview.data.specs[0].val, 'validada');

  // Apply with explicit homologation override (e.g. não conforme).
  const applied = await cli(root, 'reconcile-close', 'ENT-001', '--spec', 'DEM=em implementação:não conforme', '--apply');
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.data.applied, true);
  assert.equal(applied.data.audit.total, 0);
  const cat = read(root, 'docs/catalogo-de-specs.md');
  assert.match(cat, new RegExp(`1\\.0 @ ${deliveredSha.slice(0, 7)} \\(ENT-001\\)`));
  assert.match(cat, /\| em implementação \|/);
  assert.match(cat, /\| não conforme \|/);
});

test('fix-wave --apply creates real GitHub issue for product fix group and excludes test-only group from board drafts', async (t) => {
  const root = await makeRepo({
    '.gitignore': '.baco/logs/\n.worktrees/\n',
    '.baco/config.yaml': 'tracker: [files, github]\ngithub:\n  project:\n    owner: acme\n    number: 7\n',
    'docs/specs/spec-demo.md': SPEC,
    'docs/catalogo-de-specs.md': CATALOG,
  }, t);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  const base = revParse('HEAD', root);
  const prog = [
    '# Progresso | ENT-001 `demo`', '',
    '- **Issue mãe:** https://github.com/acme/demo/issues/10', '',
    '## Retomada', '', '- **Situação:** `rodando`', '',
    '### Tarefas em andamento', '',
    '| Tarefa | Ramo | Pasta de trabalho | Relatório | Último commit | Etapa | Revisões |',
    '|---|---|---|---|---|---|---|',
    '| `INT-01` | `baco/ENT-001-INT-01` | `.worktrees/ENT-001-INT-01` | `r.md` | `abc` | construção | 0 |',
    '| `INT-02` | `baco/ENT-001-INT-02` | `.worktrees/ENT-001-INT-02` | `r.md` | `abc` | construção | 0 |', '',
  ].join('\n');
  const finalReport = [
    'Veredito: ajustes',
    '## Achados',
    '- [crítico] [cita: CA-001] src/service.js:12 - regra de validação faltando',
    '- [crítico] [cita: CA-002] tests/service.test.js:40 - cobertura de borda faltando', '',
  ].join('\n');
  commit(root, {
    [`${ENT}/plano.md`]: PLAN(base),
    [`${ENT}/progresso.md`]: prog,
    [`${ENT}/revisao/revisao-final-01.md`]: finalReport,
  }, 'setup wave');

  const fakeGh = join(root, '.baco/logs/fake-gh.mjs');
  mkdirSync(dirname(fakeGh), { recursive: true });
  writeFileSync(fakeGh, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'issue' && args[1] === 'create') {
  process.stdout.write('https://github.com/acme/demo/issues/42\\n');
  process.exit(0);
}
if (args[0] === 'api' && args[1]?.includes('/issues/42')) {
  process.stdout.write('4200\\n');
  process.exit(0);
}
process.exit(0);
`);
  chmodSync(fakeGh, 0o755);
  const prevGh = process.env.BACO_GH;
  process.env.BACO_GH = fakeGh;
  t.after(() => { if (prevGh === undefined) delete process.env.BACO_GH; else process.env.BACO_GH = prevGh; });

  const wave = await cli(root, 'fix-wave', 'ENT-001', '--final', `${ENT}/revisao/revisao-final-01.md`, '--apply');
  assert.equal(wave.code, 0, wave.err);
  assert.equal(wave.data.issues.length, 1);
  assert.equal(wave.data.issues[0].url, 'https://github.com/acme/demo/issues/42');
  assert.match(read(root, `${ENT}/tarefas/INT-01.md`), /\| Issue \| https:\/\/github\.com\/acme\/demo\/issues\/42 \|/);
  assert.match(read(root, `${ENT}/tarefas/INT-02.md`), /\| Quadro \| fora \(só teste\) \|/);

  // Board sees INT-01 as a real issue (not a draft) and ignores INT-02 (no draft noise).
  const board = await cli(root, 'board', 'ENT-001');
  assert.equal(board.code, 0, board.err);
  assert.equal(board.data.items.some(it => it.kind === 'draft'), false);
  assert.equal(board.data.items.some(it => it.kind === 'task' && it.task === 'INT-01' && it.url === 'https://github.com/acme/demo/issues/42'), true);
});
