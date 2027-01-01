import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { parentIssue, taskIssues } from '../skills/baco-sdd/scripts/extensions/board/commands/board.mjs';
import { git, revParse } from '../skills/baco-sdd/scripts/core/lib/git.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';
import { fakeGh } from './helpers/fake-gh.mjs';

const BACO = fileURLToPath(new URL('../skills/baco-sdd/scripts/baco.mjs', import.meta.url));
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
  assert.doesNotMatch(cat, /1\.0 @ /, 'a partial implementation cannot advance the delivered version');
  assert.match(cat, /\| em implementação \|/);
  assert.match(cat, /\| não conforme \|/);
});

test('publish-tasks finds or creates each issue through the shared module, with whole-word titles', async (t) => {
  const long = 'Cria o item no servidor e devolve a lista completa para a tela principal da **aplicação**';
  const root = await makeRepo({
    '.gitignore': '.baco/logs/\n',
    '.baco/config.yaml': 'tracker: [files, github]\ngates:\n  plan: false\n',
    [`${ENT}/plano.md`]: PLAN('abc').replace('Cria item no servidor', long),
    [`${ENT}/progresso.md`]: '# Progresso | ENT-001\n',
  }, t);
  const url = (n) => `https://github.com/acme/app/issues/${n}`;
  const fake = fakeGh(t, { issues: [
    { url: url(1), title: 'ENT-001 | Demo inicial', body: '' },
    { url: url(3), title: 'Título mudado à mão', body: `<!-- baco-board: ${url(1)}/ENT-001/T-002 -->` },
  ] });
  const prevGh = process.env.BACO_GH;
  process.env.BACO_GH = fake.bin;
  t.after(() => { if (prevGh === undefined) delete process.env.BACO_GH; else process.env.BACO_GH = prevGh; });

  fake.set({ fail: { 'issue list': 1 } });
  const down = await cli(root, 'publish-tasks', 'ENT-001', '--apply');
  assert.equal(down.code, 0, down.err);
  assert.equal(fake.state().issues.length, 2, 'without the list nothing is created');
  const done = await cli(root, 'publish-tasks', 'ENT-001', '--apply');
  assert.equal(done.code, 0, done.err);
  assert.equal(done.data.parentIssue, url(1));
  assert.deepEqual(done.data.issues.map((i) => [i.task, i.reused]), [['T-001', false], ['T-002', true]]);
  const made = fake.state().issues.at(-1);
  assert.equal(made.title, 'ENT-001 T-001 | Cria o item no servidor e devolve a lista completa para a tela');
  assert.ok(made.body.includes(`<!-- baco-board: ${url(1)}/ENT-001/T-001 -->`));
  assert.match(read(root, `${ENT}/tarefas/T-001.md`), new RegExp(`\\| Issue \\| ${made.url} \\|`));
  assert.match(read(root, `${ENT}/tarefas/T-002.md`), /\| Issue \| https:\/\/github\.com\/acme\/app\/issues\/3 \|/);
  assert.equal(fake.state().subIssues.length, 2, 'the reused one is linked too');
  assert.equal(fake.calls().some((c) => c.includes('--search')), false);
  const total = fake.state().issues.length;
  assert.equal((await cli(root, 'publish-tasks', 'ENT-001', '--apply')).code, 0);
  assert.equal(fake.state().issues.length, total);
});

const issue = (n) => `https://github.com/acme/app/issues/${n}`;
const useGh = (t, fake) => {
  const prev = process.env.BACO_GH;
  process.env.BACO_GH = fake.bin;
  t.after(() => { if (prev === undefined) delete process.env.BACO_GH; else process.env.BACO_GH = prev; });
};
const publishable = (t, { plan = PLAN('abc'), prog = '# Progresso | ENT-001\n', extra = {} } = {}) => makeRepo({
  '.gitignore': '.baco/logs/\n',
  '.baco/config.yaml': 'tracker: [files, github]\ngates:\n  plan: false\n',
  [`${ENT}/plano.md`]: plan, [`${ENT}/progresso.md`]: prog, ...extra,
}, t);

test('publish-tasks writes the parent issue over the placeholder of the template, and keeps one already there', async (t) => {
  const template = readFileSync(new URL('../skills/baco-sdd/templates/pt-BR/progresso.md', import.meta.url), 'utf8');
  const fake = fakeGh(t);
  useGh(t, fake);
  const root = await publishable(t, { prog: template });
  const done = await cli(root, 'publish-tasks', 'ENT-001', '--apply');
  assert.equal(done.code, 0, done.err);
  const lines = () => read(root, `${ENT}/progresso.md`).split('\n').filter((l) => /^- \*\*Issue mãe:\*\*/.test(l));
  assert.deepEqual(lines(), [`- **Issue mãe:** ${done.data.parentIssue}`]);
  // The board reads the same line, so the corrections of this delivery will get their issues.
  assert.equal(parentIssue(read(root, `${ENT}/progresso.md`)), done.data.parentIssue);
  // A parent written by hand, in backticks, is the parent: no second one is created.
  write(root, `${ENT}/progresso.md`, `# Progresso\n\n- **Issue mãe:** \`${issue(1)}\`\n`);
  const total = fake.state().issues.length;
  const again = await cli(root, 'publish-tasks', 'ENT-001', '--apply');
  assert.equal(again.data.parentIssue, issue(1));
  assert.deepEqual(lines(), [`- **Issue mãe:** \`${issue(1)}\``]);
  assert.equal(fake.state().issues.length, total);
});

test('publish-tasks links to the parent an issue that already existed: reused, or left without the link by a cut run', async (t) => {
  const fake = fakeGh(t, { issues: [{ url: issue(1), title: 'ENT-001 | Demo inicial', body: '' }] });
  useGh(t, fake);
  const source = PLAN('abc').replace('- **Testes da tarefa:** `tests/a.test.js`', `- **Testes da tarefa:** \`tests/a.test.js\`\n- **Issue de origem:** ${issue(50)}`);
  const root = await publishable(t, { plan: source });
  fake.set({ fail: { api: -1 } }); // the run is cut before the links
  assert.equal((await cli(root, 'publish-tasks', 'ENT-001', '--apply')).code, 0);
  assert.deepEqual(fake.state().subIssues, []);
  fake.set({ fail: {} });
  const next = await cli(root, 'publish-tasks', 'ENT-001', '--apply');
  assert.deepEqual(next.data.issues.map((i) => i.reused), [true, true]);
  assert.deepEqual(fake.state().subIssues, next.data.issues.map((i) => Number(i.url.split('/').pop())));
  assert.equal(next.data.issues[0].url, issue(50));
});

test('publish-tasks: a task born from several issues keeps the first as its own and records the others', async (t) => {
  const fake = fakeGh(t, { issues: [{ url: issue(1), title: 'ENT-001 | Demo inicial', body: '' }] });
  useGh(t, fake);
  const lines = `- **Issue de origem:** ${issue(50)}\n- **Issue de origem:** \`${issue(51)}\`, ${issue(52)}`;
  const root = await publishable(t, { plan: PLAN('abc').replace('- **Testes da tarefa:** `tests/a.test.js`', `- **Testes da tarefa:** \`tests/a.test.js\`\n${lines}`) });
  const done = await cli(root, 'publish-tasks', 'ENT-001', '--apply');
  assert.equal(done.code, 0, done.err);
  const all = [50, 51, 52].map(issue);
  assert.deepEqual(taskIssues(read(root, `${ENT}/tarefas/T-001.md`)), all);
  assert.deepEqual([50, 51, 52].filter((n) => fake.state().subIssues.includes(n)), [50, 51, 52]);
  assert.equal(fake.state().issues.filter((i) => i.title.startsWith('ENT-001 T-001')).length, 0);
  const file = read(root, `${ENT}/tarefas/T-001.md`);
  assert.equal((await cli(root, 'publish-tasks', 'ENT-001', '--apply')).code, 0);
  assert.equal(read(root, `${ENT}/tarefas/T-001.md`), file, 'a second run changes nothing');
  // A related issue written as `#51` stays when the missing one is added.
  write(root, `${ENT}/tarefas/T-001.md`, file.replace(/^\| Issues relacionadas .*$/m, '| Issues relacionadas | #51 |'));
  assert.equal((await cli(root, 'publish-tasks', 'ENT-001', '--apply')).code, 0);
  assert.deepEqual(taskIssues(read(root, `${ENT}/tarefas/T-001.md`)), all);
});

test('publish-tasks: two runs at the same time create one issue per task and one parent', async (t) => {
  const fake = fakeGh(t);
  const root = await publishable(t);
  const step = () => new Promise((done) => {
    const child = spawn(process.execPath, [BACO, 'publish-tasks', 'ENT-001', '--apply', '--cwd', root], { env: { ...process.env, BACO_GH: fake.bin }, stdio: 'ignore' });
    child.on('close', done);
  });
  assert.equal((await cli(root, 'publish-tasks', 'ENT-001', '--apply', '--no-github')).code, 0); // the files exist
  assert.deepEqual(await Promise.all([step(), step()]), [0, 0]);
  assert.deepEqual(fake.state().issues.map((i) => i.title.split(' |')[0]).sort(), ['ENT-001', 'ENT-001 T-001', 'ENT-001 T-002']);
});

test('fix-wave --apply creates real GitHub issue for product fix group and keeps the test-only group off the board', async (t) => {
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
if (args[0] === 'issue' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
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

  // Board sees INT-01 as a real issue and leaves INT-02 out.
  const board = await cli(root, 'board', 'ENT-001');
  assert.equal(board.code, 0, board.err);
  assert.deepEqual(board.data.toCreate, []);
  assert.equal(board.data.items.some(it => it.task === 'INT-02'), false);
  assert.equal(board.data.items.some(it => it.kind === 'task' && it.task === 'INT-01' && it.url === 'https://github.com/acme/demo/issues/42'), true);
});

test('publish-tasks reads files, tests, part, risk, harness and level directly from yaml baco-plan without prose duplication', async (t) => {
  const root = await makeRepo({
    '.gitignore': '.baco/logs/\n',
    '.baco/config.yaml': 'schema_version: 2\ntracker: [files]\ngates:\n  plan: false\n',
    'docs/specs/spec-demo.md': SPEC,
  }, t);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  const base = revParse('HEAD', root);
  const yamlPlan = `# Plano | ENT-001 Demo v2

\`\`\`yaml baco-plan
schema_version: 2
delivery: ENT-001
slug: demo-v2
track: padrao
base: ${base}
specs:
  - path: docs/specs/spec-demo.md
    version: "1.0"
tasks:
  - id: T-001
    title: Criar endpoint de itens
    part: backend
    risk: padrao
    level: medio/alto
    harness: "codex: gpt-6.3-astra, high"
    lane: A
    depends_on: []
    cas: [CA-001]
    files: [src/server/items.ts, src/server/routes.ts]
    tests: [tests/unit/items.test.ts, tests/integration/items.spec.ts]
  - id: T-002
    title: Listar itens na tela
    part: frontend
    risk: mecanica
    lane: B
    depends_on: [T-001]
    cas: [CA-002]
    files:
      - src/web/ItemsList.tsx
    tests:
      - tests/e2e/items.spec.ts
    implementer: { harness: claude-code, model: claude-sonnet-5-6, effort: medium }
\`\`\`
`;
  commit(root, { [`${ENT}/plano.md`]: yamlPlan }, 'add yaml plan');

  const applied = await cli(root, 'publish-tasks', 'ENT-001', '--apply', '--no-github');
  assert.equal(applied.code, 0, applied.err);
  assert.deepEqual(applied.data.created, ['T-001', 'T-002']);

  const t1 = read(root, `${ENT}/tarefas/T-001.md`);
  assert.match(t1, /\| Parte \| `backend` \|/);
  assert.match(t1, /\| Classe \| `padrao` \|/);
  assert.match(t1, /\| Nível\/esforço \| `medio\/alto` \|/);
  assert.match(t1, /\| Harness e modelo \| `codex: gpt-6\.3-astra, high` \|/);
  assert.match(t1, /\| Arquivos prováveis \| `src\/server\/items\.ts, src\/server\/routes\.ts` \|/);
  assert.match(t1, /## Testes da tarefa\n\n- tests\/unit\/items\.test\.ts, tests\/integration\/items\.spec\.ts/);

  const t2 = read(root, `${ENT}/tarefas/T-002.md`);
  assert.match(t2, /\| Parte \| `frontend` \|/);
  assert.match(t2, /\| Classe \| `mecanica` \|/);
  assert.match(t2, /\| Harness e modelo \| `claude-code: claude-sonnet-5-6, medium` \|/);
  assert.match(t2, /\| Arquivos prováveis \| `src\/web\/ItemsList\.tsx` \|/);
  assert.match(t2, /## Testes da tarefa\n\n- tests\/e2e\/items\.spec\.ts/);
});
