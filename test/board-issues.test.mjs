import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../skills/baco-sdd/scripts/core/lib/git.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';
import { makeTempDirSync } from './helpers/tmpdir.mjs';
import { fakeGh } from './helpers/fake-gh.mjs';

// A product correction is always a real issue, however it was born; a test-only one stays off the
// board; a closed delivery never touches GitHub again. Everything runs in real processes, against a
// `gh` with memory (test/helpers/fake-gh.mjs).
const REPO = fileURLToPath(new URL('..', import.meta.url));
const BACO = join(REPO, 'skills/baco-sdd/scripts/baco.mjs');
const DIR = 'docs/entregas/ENT-001-app';
const URL_OF = (n) => `https://github.com/acme/app/issues/${n}`;
const CONFIG = 'tracker: [files, github]\nbranches:\n  main: main\n  integration: develop\ngithub:\n  project:\n    owner: acme\n    number: 7\n';

const progress = ({ parent = URL_OF(1), andamento = {}, registro = {} } = {}) => [
  '# Progresso | ENT-001 `app`', '',
  ...(parent ? [`- **Issue mãe:** ${parent}`, ''] : []),
  '## Retomada', '', '- **Situação:** `rodando`', '',
  '### Tarefas em andamento', '',
  '| Tarefa | Ramo | Pasta de trabalho | Relatório | Último commit | Etapa | Revisões |', '|---|---|---|---|---|---|---|',
  ...Object.entries(andamento).map(([id, step]) => `| \`${id}\` | r | p | r.md | abc | ${step} | 0 |`), '',
  '## Registro das tarefas', '',
  '| Data/hora | Tarefa | Estado | Commits | Nota |', '|---|---|---|---|---|',
  ...Object.entries(registro).map(([id, state]) => `| hoje | ${id} | ${state} | abc | nota |`), '',
].join('\n');

// As import-verdict writes it; `issue` null leaves the row out.
const correction = (id, { issue = null, title = 'Corrigir regra', local = 'src/regra.js:12' } = {}) => [
  `# ${id} | ${title}`, `- **Origem:** revisão final 01, achado ${id}`, '- **Gravidade:** crítico', `- **Local:** ${local}`, `- **Descrição:** ${title}`, '',
  '| Campo | Valor |', '|---|---|', '| Entrega | `ENT-001` |', `| Arquivos prováveis | \`${local.replace(/:\d+$/, '')}\` |`,
  `| Branch | \`baco/ENT-001-${id}\` |`, ...(issue ? [`| Issue | ${issue} |`] : []), '| Dependências | `nenhuma` |', '',
].join('\n');
const planTask = (id, issue) => `# ${id} | Algo\n\n| Campo | Valor |\n|---|---|\n| Branch | \`baco/ENT-001-${id}\` |\n| Issue | ${issue} |\n`;

const put = (root, rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
const read = (root, rel) => readFileSync(join(root, rel), 'utf8');
const taskFile = (id) => `${DIR}/tarefas/${id}.md`;
const rowsOf = (root, id) => read(root, taskFile(id)).split('\n').filter((l) => /^\|\s*Issue\s*\|/.test(l));
const titled = (fake, id) => fake.state().issues.filter((i) => i.title.startsWith(`ENT-001 ${id}`));

// An open delivery on its branch, forked from an integration branch that does not have its records.
async function delivery(t, { prog = progress(), tasks = {} } = {}) {
  const root = await makeRepo({ '.gitignore': '.baco/logs/\n.worktrees/\n', '.baco/config.yaml': CONFIG, 'src/regra.js': '1\n' }, t);
  git(['branch', 'develop'], root);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  const files = { [`${DIR}/plano.md`]: '# Plano\n', [`${DIR}/progresso.md`]: prog };
  for (const [id, text] of Object.entries(tasks)) files[taskFile(id)] = text;
  commit(root, files, 'records');
  return root;
}

// The same delivery already merged, tagged and cleaned up, back on the integration branch.
async function closedDelivery(t, options) {
  const root = await delivery(t, options);
  git(['switch', '-q', 'develop'], root);
  git(['merge', '-q', '--no-ff', '-m', 'merge', 'baco/ENT-001'], root);
  git(['tag', 'entrega/ENT-001', 'baco/ENT-001'], root);
  git(['branch', '-q', '-D', 'baco/ENT-001'], root);
  return root;
}

const envFor = (fake, extra = {}) => ({ ...process.env, BACO_GH: fake.bin, BACO_BOARD_SETTLE_MS: '0', ...extra });
function run(root, fake, args, { env = {}, input = null } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: root, env: envFor(fake, env), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.end(input ?? '');
    child.on('close', (code, signal) => done({ code, signal, out, err }));
  });
}
async function cli(root, fake, args, options = {}) {
  const r = await run(root, fake, [BACO, ...args, '--json', '--cwd', options.cwd ?? root], options);
  return { ...r, data: r.out ? JSON.parse(r.out) : null };
}
const board = (root, fake, options) => cli(root, fake, ['board', 'ENT-001', '--apply'], options);
const wave = (root, fake, options) => cli(root, fake, ['fix-wave', 'ENT-001', '--apply'], options);
const say = (r) => `${r.err}\n${r.out}`;

const CLOSED = {
  prog: progress({ registro: { 'T-001': 'FEITO', 'INT-01': 'FEITO', 'INT-02': 'FEITO', 'FIX-01': 'FEITO' } }),
  tasks: { 'T-001': planTask('T-001', URL_OF(2)), 'INT-01': correction('INT-01'), 'INT-02': correction('INT-02'), 'FIX-01': correction('FIX-01') },
};
const archived = () => ({ [URL_OF(1)]: { status: 'Done', archived: true }, [URL_OF(2)]: { status: 'Done', archived: true } });

test('a closed delivery never writes on GitHub, even without the local record and with archived cards', async (t) => {
  const root = await closedDelivery(t, CLOSED);
  const fake = fakeGh(t, { cards: archived() });
  put(root, `${DIR}/progresso.md`, `${read(root, `${DIR}/progresso.md`)}\nPendência antiga resolvida.\n`);
  const first = await board(root, fake);
  assert.equal(first.code, 0, say(first));
  assert.deepEqual(fake.writes(), []);
  assert.equal(git(['status', '--porcelain', '--', `${DIR}/tarefas`], root), '', 'no task file changed');
  // What was found is recorded, so the next edit asks nothing at all.
  fake.clear();
  assert.equal((await board(root, fake)).code, 0);
  assert.deepEqual(fake.calls(), []);
  // Cards still on the board in the right column, or taken off it, are left alone too.
  rmSync(join(root, '.baco/logs'), { recursive: true });
  fake.set({ cards: { [URL_OF(1)]: { status: 'Done' } } });
  assert.equal((await board(root, fake)).code, 0);
  assert.deepEqual(fake.writes(), []);
});

test('a closed delivery seen only in origin/<integration> is closed too, and a network failure stays a failure', async (t) => {
  const root = await closedDelivery(t, CLOSED);
  git(['update-ref', 'refs/remotes/origin/develop', 'develop'], root);
  git(['switch', '-q', '-c', 'work'], root);
  git(['branch', '-q', '-D', 'develop'], root);
  const fake = fakeGh(t, { cards: archived() });
  fake.set({ fail: { graphql: -1 } });
  const down = await board(root, fake);
  assert.equal(down.code, 1, say(down));
  assert.equal(fake.calls().some((c) => c[1] === 'item-add'), false, 'never brings an old card back');
  fake.set({ fail: {} });
  fake.clear();
  assert.equal((await board(root, fake)).code, 0);
  assert.deepEqual(fake.writes(), []);
});

test('a closed delivery is known by its records in the target branch when no branch or tag proves the merge', async (t) => {
  // The tag is local, so another clone never had it; a squash leaves a tag the target does not contain.
  const untagged = await closedDelivery(t, CLOSED);
  git(['tag', '-d', 'entrega/ENT-001'], untagged);
  const squashed = await delivery(t, CLOSED);
  git(['switch', '-q', 'develop'], squashed);
  git(['merge', '-q', '--squash', 'baco/ENT-001'], squashed);
  git(['commit', '-q', '-m', 'squash'], squashed);
  git(['tag', 'entrega/ENT-001', 'baco/ENT-001'], squashed);
  git(['branch', '-q', '-D', 'baco/ENT-001'], squashed);
  const done = { [URL_OF(1)]: { status: 'Done' }, [URL_OF(2)]: { status: 'Done' } };
  for (const root of [untagged, squashed]) {
    for (const cards of [archived(), done]) {
      const fake = fakeGh(t, { cards });
      rmSync(join(root, '.baco/logs'), { recursive: true, force: true });
      const r = await board(root, fake);
      assert.equal(r.code, 0, say(r));
      assert.deepEqual(fake.writes(), []);
      assert.deepEqual(fake.state().cards, cards);
    }
  }
});

test('a product correction born outside fix-wave becomes one real issue, linked and in its column', async (t) => {
  const root = await delivery(t, {
    prog: progress({ andamento: { 'INT-01': 'revisão' }, registro: { 'FIX-02': 'FEITO' } }),
    tasks: {
      'INT-01': correction('INT-01', { title: 'Corrigir `senha`' }), 'INT-03': correction('INT-03'),
      'FIX-02': '# FIX-02 | Sem tabela nem caminho\n',
    },
  });
  const fake = fakeGh(t, { cards: { [URL_OF(1)]: { status: 'Backlog' } } });
  const first = await board(root, fake);
  assert.equal(first.code, 0, say(first));
  assert.equal(titled(fake, 'INT-01').length, 1);
  assert.equal(titled(fake, 'FIX-02').length, 1);
  assert.equal(titled(fake, 'INT-03').length, 0, 'not accepted yet: nowhere in progresso.md');
  const [issue] = titled(fake, 'INT-01');
  assert.equal(issue.title, 'ENT-001 INT-01 | Corrigir `senha`');
  assert.ok(issue.body.includes(`<!-- baco-board: ${URL_OF(1)}/ENT-001/INT-01 -->`));
  const lines = read(root, taskFile('INT-01')).split('\n');
  assert.equal(lines[lines.findIndex((l) => l.startsWith('| Branch')) + 1], `| Issue | ${issue.url} |`);
  assert.deepEqual(rowsOf(root, 'FIX-02'), [`| Issue | ${titled(fake, 'FIX-02')[0].url} |`]);
  assert.deepEqual(readdirSync(join(root, DIR, 'tarefas')).sort(), ['FIX-02.md', 'INT-01.md', 'INT-03.md'], 'no temporary file left');
  const { cards, subIssues } = fake.state();
  assert.equal(cards[issue.url].status, 'In review');
  assert.equal(cards[titled(fake, 'FIX-02')[0].url].status, 'Done');
  assert.equal(subIssues.length, 2);
  assert.ok(fake.calls().filter((c) => c[1] === 'create').every((c) => c[c.indexOf('--repo') + 1] === 'acme/app'));
  assert.deepEqual(first.data.created.map((c) => c.item), ['FIX-02', 'INT-01']);
  fake.clear();
  const second = await board(root, fake);
  assert.equal(second.code, 0);
  assert.deepEqual(fake.calls(), []);
});

test('board and fix-wave agree on one issue per correction, in any order and at the same time', async (t) => {
  const setup = () => delivery(t, {
    prog: progress({ andamento: { 'INT-01': 'construção', 'INT-02': 'construção' } }),
    tasks: { 'INT-01': correction('INT-01', { local: 'src/a.js:1' }), 'INT-02': correction('INT-02', { local: 'src/b.js:1' }) },
  });
  const check = (root, fake, label) => {
    for (const id of ['INT-01', 'INT-02']) {
      const found = titled(fake, id);
      assert.equal(found.length, 1, `${label}: ${id}`);
      assert.deepEqual(rowsOf(root, id), [`| Issue | ${found[0].url} |`], `${label}: ${id}`);
    }
    assert.equal(fake.state().subIssues.length, 2, label);
  };
  for (const order of [[board, wave], [wave, board]]) {
    const root = await setup();
    const fake = fakeGh(t);
    for (const step of order) { const r = await step(root, fake); assert.equal(r.code, 0, say(r)); }
    check(root, fake, order[0].name);
  }
  const root = await setup();
  const fake = fakeGh(t);
  const both = await Promise.all([board(root, fake), wave(root, fake), board(root, fake)]);
  for (const r of both) assert.equal(r.code, 0, say(r));
  check(root, fake, 'together');
});

test('fix-wave: a group shares one issue, keeps the row a member already has and reuses one found on GitHub', async (t) => {
  const root = await delivery(t, { tasks: {
    'INT-01': correction('INT-01', { local: 'src/a.js:1' }), 'INT-02': correction('INT-02', { local: 'src/a.js:9' }),
    'INT-03': correction('INT-03', { local: 'src/b.js:1', issue: URL_OF(30) }), 'INT-04': correction('INT-04', { local: 'src/b.js:7' }),
    'INT-05': correction('INT-05', { local: 'src/c.js:1' }), 'INT-06': correction('INT-06', { local: 'src/c.js:7' }),
  } });
  const fake = fakeGh(t, { issues: [{ url: URL_OF(40), title: 'Renomeada', body: `<!-- baco-board: ${URL_OF(1)}/ENT-001/INT-06 -->` }] });
  const r = await wave(root, fake);
  assert.equal(r.code, 0, say(r));
  const [created, ...others] = fake.state().issues.filter((i) => i.title.startsWith('ENT-001'));
  assert.equal(others.length, 0);
  for (const id of ['INT-01', 'INT-02']) {
    assert.ok(created.body.includes(`/ENT-001/${id} -->`));
    assert.deepEqual(rowsOf(root, id), [`| Issue | ${created.url} |`]);
  }
  for (const id of ['INT-03', 'INT-04']) assert.deepEqual(rowsOf(root, id), [`| Issue | ${URL_OF(30)} |`]);
  for (const id of ['INT-05', 'INT-06']) assert.deepEqual(rowsOf(root, id), [`| Issue | ${URL_OF(40)} |`]);
});

test('fix-wave without the lock goes on without GitHub, warns, and board creates the issue later', async (t) => {
  const root = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'construção' } }), tasks: { 'INT-01': correction('INT-01') } });
  const fake = fakeGh(t);
  const lock = join(root, '.git/baco-board/ENT-001.lock');
  put(root, '.git/baco-board/ENT-001.lock/owner.json', JSON.stringify({ pid: process.pid, token: 'other' }));
  const waited = await wave(root, fake, { env: { BACO_BOARD_LOCK_MS: '300' } });
  assert.equal(waited.code, 0, say(waited));
  assert.equal(waited.data.applied, true);
  assert.equal(waited.data.githubWarnings.length, 1);
  assert.deepEqual(fake.calls(), []);
  // board refuses instead: nothing created, a clear message.
  const refused = await run(root, fake, [BACO, 'board', 'ENT-001', '--apply', '--cwd', root], { env: { BACO_BOARD_LOCK_MS: '300' } });
  assert.equal(refused.code, 1);
  assert.match(refused.out + refused.err, /em uso por outra execução/);
  assert.deepEqual(fake.calls(), []);
  assert.ok(existsSync(lock), 'the lock of the other run is left alone');
  rmSync(lock, { recursive: true });
  assert.equal((await board(root, fake)).code, 0);
  assert.equal(titled(fake, 'INT-01').length, 1);
});

test('a run killed after creating the issue leaves no duplicate: the next one finds it and writes the row', async (t) => {
  for (const step of [board, wave]) {
    const root = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'construção' } }), tasks: { 'INT-01': correction('INT-01') } });
    const fake = fakeGh(t);
    fake.set({ killAfterCreate: true });
    const killed = await step(root, fake);
    assert.equal(killed.signal, 'SIGKILL', say(killed));
    assert.equal(titled(fake, 'INT-01').length, 1);
    assert.deepEqual(rowsOf(root, 'INT-01'), []);
    const next = await board(root, fake);
    assert.equal(next.code, 0, say(next));
    assert.equal(titled(fake, 'INT-01').length, 1);
    assert.deepEqual(rowsOf(root, 'INT-01'), [`| Issue | ${titled(fake, 'INT-01')[0].url} |`]);
    assert.equal(fake.state().subIssues.length, 1);
  }
});

test('an issue shared by several corrections is linked to the parent once per run, and tried again in the next', async (t) => {
  const ids = ['INT-01', 'INT-02', 'INT-03', 'INT-04'];
  const root = await delivery(t, {
    prog: progress({ andamento: Object.fromEntries(ids.map((id) => [id, 'construção'])) }),
    tasks: Object.fromEntries(ids.map((id, i) => [id, correction(id, { local: `src/a.js:${i + 1}` })])),
  });
  const fake = fakeGh(t);
  const tries = () => fake.calls().filter((c) => c[0] === 'api' && c[1] !== 'graphql').length;
  fake.set({ fail: { api: -1 } }); // the network is down for the link only
  assert.equal((await wave(root, fake)).code, 0);
  assert.equal(fake.state().issues.length, 1);
  fake.clear();
  assert.equal((await board(root, fake)).code, 0);
  assert.equal(tries(), 1);
  fake.set({ fail: {} });
  assert.equal((await board(root, fake)).code, 0);
  assert.equal(fake.state().subIssues.length, 1);
});

test('fix-wave prepares the work even when the local record of the board cannot be written', async (t) => {
  const root = await delivery(t, { tasks: { 'INT-01': correction('INT-01') } });
  put(root, '.baco/logs/quadro-ENT-001.json/in-the-way', '');
  const fake = fakeGh(t);
  const r = await wave(root, fake);
  assert.equal(r.code, 0, say(r));
  assert.equal(r.data.applied, true);
  assert.equal(r.data.githubWarnings.length, 1);
  assert.deepEqual(rowsOf(root, 'INT-01'), [`| Issue | ${titled(fake, 'INT-01')[0].url} |`]);
  assert.ok(existsSync(join(root, '.worktrees/ENT-001-INT-01', taskFile('INT-01'))));
});

test('when the issues cannot be listed nothing is created, and the next round creates it', async (t) => {
  const root = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'construção' } }), tasks: { 'INT-01': correction('INT-01') } });
  const fake = fakeGh(t, { cards: { [URL_OF(1)]: { status: 'Backlog' } } });
  fake.set({ fail: { 'issue list': 1 } });
  const down = await board(root, fake);
  assert.equal(down.code, 1);
  assert.equal(fake.state().issues.length, 0);
  assert.equal(fake.state().cards[URL_OF(1)].status, 'In progress', 'the other cards still move');
  assert.equal((await board(root, fake)).code, 0);
  assert.equal(titled(fake, 'INT-01').length, 1);
});

test('an Issue row erased from the file comes back from the local record, without asking GitHub', async (t) => {
  const root = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'construção', 'INT-02': 'construção' } }), tasks: {
    'INT-01': correction('INT-01'), 'INT-02': correction('INT-02', { issue: URL_OF(9), local: 'src/b.js:1' }),
  } });
  const fake = fakeGh(t);
  assert.equal((await board(root, fake)).code, 0);
  const rows = ['INT-01', 'INT-02'].map((id) => rowsOf(root, id));
  put(root, taskFile('INT-01'), correction('INT-01', { title: 'Reescrita' }));
  put(root, taskFile('INT-02'), correction('INT-02', { local: 'src/b.js:1' }));
  fake.clear();
  const r = await board(root, fake);
  assert.equal(r.code, 0, say(r));
  assert.deepEqual(['INT-01', 'INT-02'].map((id) => rowsOf(root, id)), rows);
  assert.deepEqual(fake.calls(), []);
});

test('a test-only correction gets no issue and no card', async (t) => {
  const row = (files) => correction('INT-02').replace(/\| Arquivos prováveis.*\n/, `| Arquivos prováveis | ${files} |\n`);
  const root = await delivery(t, {
    prog: progress({ andamento: { 'INT-01': 'construção', 'INT-02': 'construção', 'INT-03': 'construção' } }),
    tasks: {
      'INT-01': correction('INT-01', { local: 'tests/regra.test.js:40' }),
      'INT-02': row('`a definir pelo implementador`').replace(/- \*\*Local:.*/, '- **Local:** `e2e/fluxo.js:3`, src/tela.spec.ts'),
      'INT-03': row('`tests/regra.test.js`, `src/regra.js`'),
    },
  });
  const fake = fakeGh(t);
  assert.equal((await board(root, fake)).code, 0);
  assert.deepEqual(fake.state().issues.map((i) => i.title.slice(0, 14)), ['ENT-001 INT-03']);
  assert.deepEqual([...rowsOf(root, 'INT-01'), ...rowsOf(root, 'INT-02')], []);
  assert.deepEqual(Object.keys(fake.state().cards).sort(), [URL_OF(1), fake.state().issues[0].url].sort());
  // fix-wave reads the same rule.
  assert.equal((await wave(root, fake)).code, 0);
  assert.match(read(root, taskFile('INT-02')), /\| Quadro \| fora \(só teste\) \|/);
  assert.equal(fake.state().issues.length, 1);
});

test('a test-only correction stays out of the issue of its group, and the test paths of the project count', async (t) => {
  const cited = (id, local) => correction(id, { local }).replace('- **Descrição:**', '- **Cita:** CA-001\n- **Descrição:**');
  const root = await delivery(t, { tasks: {
    'INT-01': cited('INT-01', 'src/regra.js:12'), 'INT-02': cited('INT-02', 'tests/regra.test.js:40'),
    'INT-03': correction('INT-03', { local: './.maestro/login.yaml:3' }), 'INT-04': correction('INT-04', { local: 'provas/compra.js:3' }),
  } });
  put(root, '.baco/config.yaml', `${CONFIG}tests:\n  patterns: ['provas/**/*.js', '.maestro/**/*.yaml']\n`);
  const fake = fakeGh(t);
  const r = await wave(root, fake);
  assert.equal(r.code, 0, say(r));
  assert.deepEqual(r.data.groups.map((g) => [g.ids, g.kind]), [[['INT-01', 'INT-02'], 'product'], [['INT-03'], 'test-only'], [['INT-04'], 'test-only']]);
  const [issue, ...others] = fake.state().issues;
  assert.equal(others.length, 0);
  assert.deepEqual(issue.body.match(/ENT-001\/\w+-\d+ -->/g), ['ENT-001/INT-01 -->']);
  assert.equal(rowsOf(root, 'INT-01').length, 1);
  for (const id of ['INT-02', 'INT-03', 'INT-04']) {
    assert.deepEqual(rowsOf(root, id), []);
    assert.match(read(root, taskFile(id)), /\| Quadro \| fora \(só teste\) \|/, id);
  }
});

test('a new adjustment in a merged delivery becomes an issue and walks the columns; the old cards stay', async (t) => {
  const root = await closedDelivery(t, CLOSED);
  const fake = fakeGh(t, { cards: archived() });
  assert.equal((await board(root, fake)).code, 0);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  put(root, taskFile('INT-05'), correction('INT-05', { title: 'Pedido na homologação' }));
  const walk = async (change) => {
    put(root, `${DIR}/progresso.md`, progress({ registro: { 'INT-01': 'FEITO', 'FIX-01': 'FEITO', ...change.registro }, andamento: change.andamento }));
    const r = await board(root, fake);
    assert.equal(r.code, 0, say(r));
    return fake.state().cards[titled(fake, 'INT-05')[0].url].status;
  };
  assert.equal(await walk({ andamento: { 'INT-05': 'construção' } }), 'In progress');
  assert.equal(await walk({ andamento: { 'INT-05': 'revisão' } }), 'In review');
  assert.equal(await walk({ registro: { 'INT-05': 'FEITO' } }), 'Done');
  assert.equal(fake.state().issues.length, 1);
  const { [URL_OF(1)]: parent, [URL_OF(2)]: old } = fake.state().cards;
  assert.deepEqual({ [URL_OF(1)]: parent, [URL_OF(2)]: old }, archived());
  assert.equal(fake.writes().some((c) => [URL_OF(1), URL_OF(2)].includes(c[c.indexOf('--url') + 1])), false);
});

test('fix-wave in a merged delivery gives an issue only to the new adjustment, never to delivered work', async (t) => {
  const root = await closedDelivery(t, CLOSED);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  const fake = fakeGh(t, { cards: archived() });
  assert.equal((await wave(root, fake)).code, 0);
  assert.deepEqual(fake.writes(), []);
  put(root, taskFile('INT-05'), correction('INT-05')); // same file as the delivered ones
  const r = await wave(root, fake);
  assert.equal(r.code, 0, say(r));
  const [issue, ...others] = fake.state().issues;
  assert.equal(others.length, 0);
  assert.deepEqual(issue.body.match(/ENT-001\/\w+-\d+ -->/g), ['ENT-001/INT-05 -->']);
  assert.deepEqual(['INT-01', 'INT-02', 'FIX-01'].flatMap((id) => rowsOf(root, id)), []);
  assert.equal(rowsOf(root, 'INT-05').length, 1);
});

test('fix-wave never puts a new adjustment in a group of delivered work, whose issue is closed', async (t) => {
  const tasks = { ...CLOSED.tasks, 'INT-01': correction('INT-01', { issue: URL_OF(20) }), 'FIX-01': correction('FIX-01', { issue: URL_OF(21) }) };
  const root = await closedDelivery(t, { ...CLOSED, tasks });
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  const fake = fakeGh(t, { cards: archived() });
  // Nothing new: the delivered corrections, whose branches are gone, are not work again.
  const idle = await wave(root, fake);
  assert.equal(idle.code, 0, say(idle));
  assert.deepEqual(idle.data.groups, []);
  put(root, taskFile('FIX-02'), correction('FIX-02')); // same file as the delivered ones
  const r = await wave(root, fake);
  assert.equal(r.code, 0, say(r));
  assert.deepEqual(r.data.groups.map((g) => [g.ids, g.branch]), [[['FIX-02'], 'baco/ENT-001-FIX-02']]);
  assert.deepEqual(rowsOf(root, 'FIX-02'), [`| Issue | ${titled(fake, 'FIX-02')[0].url} |`]);
  assert.equal(git(['status', '--porcelain', '--untracked-files=no', '--', DIR], root), '', 'no delivered file changed');
});

test('the board automation that puts a new card back in the first column is corrected once', async (t) => {
  const setup = () => delivery(t, { prog: progress({ andamento: { 'INT-01': 'revisão' } }), tasks: { 'INT-01': correction('INT-01') } });
  const env = { BACO_BOARD_SETTLE_MS: '1500' };
  for (const steps of [[board], [wave, board]]) { // fix-wave created it seconds ago: same race
    const root = await setup();
    // It acts by the clock, so an engine that does not wait for it ends with the card in the wrong column.
    const fake = fakeGh(t, { automation: 800 });
    let last;
    for (const step of steps) { last = await step(root, fake, { env }); assert.equal(last.code, 0, say(last)); }
    await new Promise((done) => { setTimeout(done, 900); });
    await run(root, fake, [fake.bin, 'auth', 'status']);
    assert.equal(fake.state().cards[titled(fake, 'INT-01')[0].url].status, 'In review');
    assert.equal(last.data.recovered, 1);
    fake.clear();
    assert.equal((await board(root, fake)).code, 0);
    assert.deepEqual(fake.calls(), []);
  }
});

test('the preview lists the issues to create without calling gh, and a missing parent issue is a warning', async (t) => {
  const root = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'revisão' } }), tasks: { 'INT-01': correction('INT-01') } });
  const fake = fakeGh(t);
  const text = await run(root, fake, [BACO, 'board', 'ENT-001', '--cwd', root]);
  assert.equal(text.code, 0);
  assert.match(text.out, /INT-01: criar issue "ENT-001 INT-01 \| Corrigir regra".*baco board ENT-001 --apply/);
  put(root, `${DIR}/progresso.md`, progress({ parent: null, andamento: { 'INT-01': 'revisão' } }));
  for (const flags of [[], ['--apply']]) {
    const r = await run(root, fake, [BACO, 'board', 'ENT-001', '--cwd', root, ...flags]);
    assert.equal(r.code, 0);
    assert.match(r.out, /sem issue porque falta a linha "Issue mãe".*INT-01/);
  }
  assert.deepEqual(fake.calls(), []);
  assert.deepEqual(rowsOf(root, 'INT-01'), []);
});

test('a task folder uses the record of the main checkout and writes the row in its own files', async (t) => {
  const root = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'construção' } }), tasks: { 'INT-01': correction('INT-01') } });
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-INT-01', '.worktrees/INT-01'], root);
  const folder = join(root, '.worktrees/INT-01');
  const fake = fakeGh(t);
  const r = await board(root, fake, { cwd: folder });
  assert.equal(r.code, 0, say(r));
  assert.ok(existsSync(join(root, '.baco/logs/quadro-ENT-001.json')));
  assert.equal(existsSync(join(folder, '.baco/logs/quadro-ENT-001.json')), false);
  assert.equal(rowsOf(folder, 'INT-01').length, 1);
  assert.deepEqual(rowsOf(root, 'INT-01'), []);
  fake.clear();
  assert.equal((await board(root, fake)).code, 0);
  assert.deepEqual(fake.calls(), [], 'the main checkout knows the issue already');
  assert.deepEqual(rowsOf(root, 'INT-01'), rowsOf(folder, 'INT-01'));
});

test('a record of an older version, with drafts, is read and does not get in the way', async (t) => {
  const root = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'construção' } }), tasks: { 'INT-01': correction('INT-01') } });
  put(root, '.baco/logs/quadro-ENT-001.json', JSON.stringify({
    project: { owner: 'acme', number: 7, field: 'Status' }, applied: { [URL_OF(1)]: 'In progress' },
    drafts: { [`${URL_OF(1)}/ENT-001/INT-01`]: { status: 'In progress', cardId: 'PVTI_1' } },
  }));
  const fake = fakeGh(t);
  assert.equal((await board(root, fake)).code, 0);
  assert.equal(titled(fake, 'INT-01').length, 1);
  assert.equal(fake.writes().some((c) => c.includes(URL_OF(1))), false, 'the parent was already in its column');
});

// The real hook, in the input format of each tool, with its worker running in the background.
const hosts = {
  'claude-code': (root, file) => ({ argv: [], input: { session_id: 's1', cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, file) } } }),
  antigravity: (root, file, transcriptPath) => ({ argv: ['--host', 'antigravity'], input: {
    artifactDirectoryPath: '/x/brain/c1', conversationId: 'c1-conv', cwd: root, hookEventName: 'PostToolUse', modelName: 'gemini-3.8-flash-low',
    transcriptPath, workspacePaths: [root], stepIdx: 2, toolCall: { id: 'call-1', name: 'edit_file', args: { Path: join(root, file), Target: 'a', Replacement: 'b' } },
  } }),
  codex: (root, file) => ({ argv: ['--host', 'codex'], input: {
    session_id: '4c06427b-44eb-4157-b303-cc99732800b9', cwd: root, hook_event_name: 'PostToolUse', tool_name: 'apply_patch',
    tool_input: { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n+x\n*** End Patch` },
  } }),
};

for (const [host, make] of Object.entries(hosts)) {
  test(`the hook in ${host}: a closed delivery writes nothing, a new product correction becomes one issue`, async (t) => {
    const transcript = join(makeTempDirSync('baco-transcript-', t), 'transcript.jsonl');
    writeFileSync(transcript, `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'oi' })}\n`);
    const edit = async (root, fake) => {
      const { argv, input } = make(root, `${DIR}/progresso.md`, transcript);
      const r = await run(root, fake, [join(REPO, 'hooks/board-sync.mjs'), ...argv], { input: JSON.stringify(input), env: { BACO_ROLE_CALL: '' } });
      assert.equal(r.code, 0, say(r));
      assert.equal(r.err, '');
      const lock = join(root, '.baco/logs/quadro-sync-ENT-001.lock');
      const log = join(root, '.baco/logs/quadro-sync.log');
      for (let i = 0; i < 300 && (existsSync(lock) || !existsSync(log)); i++) await new Promise((done) => { setTimeout(done, 100); });
      assert.equal(existsSync(lock), false, 'the worker finished');
      assert.match(readFileSync(log, 'utf8'), /Quadro acme\/7, entrega ENT-001/);
    };
    const closed = await closedDelivery(t, CLOSED);
    const quiet = fakeGh(t, { cards: archived() });
    await edit(closed, quiet);
    assert.deepEqual(quiet.writes(), []);

    const open = await delivery(t, { prog: progress({ andamento: { 'INT-01': 'construção' } }), tasks: { 'INT-01': correction('INT-01') } });
    const fake = fakeGh(t);
    for (let i = 0; i < 2; i++) await edit(open, fake);
    assert.equal(titled(fake, 'INT-01').length, 1);
    assert.deepEqual(rowsOf(open, 'INT-01'), [`| Issue | ${titled(fake, 'INT-01')[0].url} |`]);
    assert.equal(fake.state().cards[titled(fake, 'INT-01')[0].url].status, 'In progress');
    assert.equal(fake.state().subIssues.length, 1);
  });
}

test('no code of the engine or the hooks can create a draft card', () => {
  const files = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile() && /\.(?:mjs|js|json)$/.test(e.name)).map((e) => join(e.parentPath, e.name));
  const all = [...files(join(REPO, 'skills/baco-sdd/scripts')), ...files(join(REPO, 'hooks'))];
  assert.ok(all.length > 50);
  assert.deepEqual(all.filter((f) => /item-create|DraftIssue/i.test(readFileSync(f, 'utf8'))), []);
});
