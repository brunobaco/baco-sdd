// `baco review-task`: the request to the reviewer of one task, built by the engine. The reviewers are
// fakes on the PATH: no real AI call is ever made.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { git, revParse } from '../skills/baco-sdd/scripts/core/lib/git.mjs';
import { promptProblems, withRules } from '../skills/baco-sdd/scripts/ops/lib/harnessprompt.mjs';
import { parseVerdict } from '../skills/baco-sdd/scripts/core/lib/verdict.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';
import { SKILL_ROOT } from './helpers/content.mjs';

process.env.BACO_MIN_WAIT_SECONDS = '0';

const temps = [];
const tmp = (p) => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

const FAKE = tmp('baco-rtask-bin-');
const CALLS = join(FAKE, 'calls.jsonl');
const ANSWER = join(FAKE, 'answer.md');
// Each fake logs its arguments and folder and answers with the text of answer.md.
const header = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === 'usage') process.exit(1);
const bin = require('path').basename(process.argv[1]);
fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ bin, args, cwd: process.cwd() }) + '\\n');
const at = (f) => args[args.indexOf(f) + 1];
const answer = fs.readFileSync(${JSON.stringify(ANSWER)}, 'utf8');
`;
const BODY = {
  agy: "process.stdout.write(JSON.stringify({ conversation_id: 'conv-1', status: 'SUCCESS', response: answer, duration_seconds: 1, num_turns: 1, usage: { total_tokens: 5 } }));",
  codex: "fs.writeFileSync(at('-o'), answer);",
  claude: 'process.stdout.write(answer);',
};

const saved = {};
before(() => {
  for (const [name, body] of Object.entries(BODY)) {
    writeFileSync(join(FAKE, name), header + body);
    chmodSync(join(FAKE, name), 0o755);
  }
  for (const k of ['PATH', 'BACO_HOME', 'BACO_RATOEIRA', 'CLAUDECODE']) saved[k] = process.env[k];
  process.env.PATH = `${FAKE}${delimiter}${process.env.PATH}`;
  process.env.BACO_HOME = tmp('baco-rtask-home-');
  process.env.BACO_RATOEIRA = '0';
  delete process.env.CLAUDECODE;
});
after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });

const dir = 'docs/entregas/ENT-001-loja';
const rev = `${dir}/revisao`;
const read = (root, file) => readFileSync(join(root, file), 'utf8');
function write(root, file, body) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body);
}
async function cli(root, ...args) {
  let out = '', err = '';
  const code = await main([...args.slice(0, 1), '--json', '--cwd', root, ...args.slice(1)], {
    stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } },
  });
  return { code, data: out ? JSON.parse(out) : {}, err };
}
async function text(root, ...args) {
  let out = '';
  const io = { write: s => { out += s; } };
  const code = await main([...args.slice(0, 1), '--cwd', root, ...args.slice(1)], { stdout: io, stderr: io });
  return { code, out };
}

const LEAN = `review:
  mode: enxuto
  focus:
    always: [login, dados de outro cliente]
`;
const HARNESSES = `harnesses:
  codex:
    models: { forte: modelo-codex, medio: modelo-codex-medio }
  antigravity:
    models: { forte: gemini-x-high }
  claude-code:
    models: { forte: opus, medio: sonnet }
`;
const TESTS = 'tests:\n  unit: "sh run.sh"\n';
// A test file here is a list of test titles: the runner reports the ones of the files it was given (every
// file with none, those of a folder, a name alone or with its line; options are skipped), and fails on a
// file that does not exist.
const RUNNER = `[ $# -eq 0 ] && set -- test/*.js
mkdir -p "\${BACO_JUNIT_DIR:-.baco/junit}"
{
  echo "<testsuite>"
  for f; do
    case "$f" in -*) continue;; esac
    f="\${f%%:*}"
    [ -e "$f" ] || f="test/$f"
    [ -d "$f" ] && f="\${f%/}/*.js"
    for g in $f; do
      [ -f "$g" ] || exit 4
      sed "s|.*|<testcase file=\\"$g\\" name=\\"&\\"/>|" "$g"
    done
  done
  echo "</testsuite>"
} > "\${BACO_JUNIT_DIR:-.baco/junit}/u.xml"
`;
const ROW = '| revisor de tarefa | revisa cada tarefa | medio | codex; reserva: antigravity; reserva: claude-code | codex: modelo-codex, alto; antigravity: gemini-x-high; claude-code: sonnet, alto | não se aplica |';

const planText = (base, row = ROW, extra = '') => `# Plano | ENT-001 loja

**Specs:** docs/specs/spec-carrinho.md@1.0, docs/specs/spec-conta.md@1.0
**Base:** ${base}

## Restrições globais

- não alterar o banco

## Foco de revisão

**Sempre olhar:**

- login

**Desta entrega:**

- T-001: valores em dinheiro

## Decisões do planejamento

- usar o cálculo do servidor

## Entregas e tarefas

| Tarefa | CAs | Classe (mecânica/padrão/arriscada) | Harness e modelo |
|---|---|---|---|
| \`T-001\` | \`CA-001\`, \`CA-002\` | \`padrão\` | \`claude-code: opus, medium\` |

## Detalhes das tarefas

### \`T-001\`

- **O que fazer:** somar os itens (ADR-002)

### \`T-0010\`

- outra

## Agentes desta entrega

| Papel | O que faz | Nível | Harness | Modelo e esforço | Máximo de revisões |
|---|---|---|---|---|---|
| implementador padrão | constrói | medio | claude-code | opus, medium | 3 |
${row}
${extra}`;

const taskText = (id = 'T-001', cas = '`CA-001`, `CA-002`') => `# ${id} | Somar o carrinho

| Campo | Valor |
|---|---|
| Entrega | \`ENT-001\` |
| CAs | ${cas} |
| Classe | \`padrão\` |
| Harness e modelo | \`claude-code: opus, medium; reserva: codex: modelo-codex, medium\` |
| Branch | \`baco/ENT-001-${id}\` |

## Critério de pronto

- a soma aparece

## Testes da tarefa

- \`test/soma.test.js\`
`;

// The delivery, a task folder with committed code and, unless told otherwise, a test run on it.
async function project(t, { config = LEAN + HARNESSES + TESTS, id = 'T-001', cas, row, extra, files = {}, tested = true } = {}) {
  const root = await makeRepo({
    '.gitignore': '.worktrees/\n.baco/logs/\n.baco/junit/\n', '.baco/config.yaml': config, 'src/soma.js': 'inicio\n',
    '.baco/antigravity/leitura.json': readFileSync(join(SKILL_ROOT, 'templates', 'antigravity', 'leitura.json'), 'utf8'),
    'run.sh': RUNNER, 'test/soma.test.js': '[CA-001] a\n[CA-002] b\n', 'test/conta.test.js': '[CA-002] c\n',
  }, t);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  commit(root, {
    [`${dir}/plano.md`]: planText(revParse('HEAD', root), row, extra),
    [`${dir}/progresso.md`]: '# Progresso\n',
    [`${dir}/tarefas/${id}.md`]: taskText(id, cas),
    'docs/specs/spec-carrinho.md': '# Spec\n\n## Critérios de aceite\n\n- **CA-001 | Soma:** soma os itens.\n',
    'docs/specs/spec-conta.md': '# Spec\n\n## Critérios de aceite\n\n- **CA-002 | Conta:** mostra a conta.\n',
    'docs/qa/cenarios-qa-spec-carrinho.md': '# QA\n\n### CT-001 | soma\n\n- **Contratos:** CA-001\n- **Automação:** automatizado\n',
    'docs/arquitetura/adr/ADR-002-calculo.md': '# ADR-002\n',
    ...files,
  }, 'docs: plan');
  const wt = join(root, '.worktrees', id);
  git(['worktree', 'add', '-q', '-b', `baco/ENT-001-${id}`, wt], root);
  commit(wt, { 'src/soma.js': 'soma\n' }, 'feat: sum');
  const p = {
    root, wt, id,
    review: (...args) => cli(root, 'review-task', 'ENT-001', id, ...args),
    runTests: (...files) => cli(wt, 'run-tests', '--layer', 'unit', '--quick', '--', ...(files.length ? files : ['test/soma.test.js'])),
    request: (r) => readFileSync(r.data.request, 'utf8'),
    report: (n, body) => write(wt, `${rev}/${id}-revisao-0${n}.md`, body),
  };
  if (tested) assert.equal((await p.runTests()).code, 0);
  return p;
}
const FIXES = 'Veredito: ajustes\n## Achados\n- [crítico] [impacto: promessa] src/soma.js:1 - a soma ignora o segundo item. Promessa: CA-001. Classe: soma.\n';
// A report written long enough after the code that it is known to have seen it.
const later = (p, n) => {
  const s = Number(git(['log', '-1', '--format=%ct'], p.wt)) + 2;
  utimesSync(join(p.wt, `${rev}/${p.id}-revisao-0${n}.md`), s, s);
};
async function fixed(p, n = 1, code = 'soma corrigida\n') {
  p.report(n, FIXES);
  commit(p.wt, {}, 'docs: review');
  commit(p.wt, { 'src/soma.js': code }, 'fix: sum');
  assert.equal((await p.runTests()).code, 0);
}

// The same request goes to a native subagent, told where to write the report, and to a call that cannot write.
const WHERE_TO_ANSWER = /não altere nada do projeto e não rode testes\. Se quem chamou indicou, fora deste pedido, onde gravar o parecer, grave só ele; sem isso, devolva no texto final\./i;

test('review-task: the first review points at the inputs, gives the exact diff, the proof and the planned reviewer', async t => {
  const p = await project(t);
  const r = await p.review();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.round, 1);
  assert.equal(r.data.max, 3);
  assert.match(r.data.request, /\.baco\/logs\/[^/]*ENT-001-T-001-01\.md$/);
  assert.ok(r.data.request.startsWith(p.root + '/.baco/logs/'));
  assert.deepEqual(r.data.reviewer, { agent: 'task-reviewer', harness: 'codex', model: 'modelo-codex', effort: 'high' });
  assert.equal(r.data.answer, join(p.wt, rev, 'T-001-revisao-01.md'));
  const body = p.request(r);
  assert.ok(body.includes(`git diff baco/ENT-001...HEAD -- . ':(exclude)${dir}/**'`), body);
  assert.ok(body.includes(`${dir}/tarefas/T-001.md`));
  const plan = read(p.wt, `${dir}/plano.md`).split('\n');
  assert.ok(body.includes(`linha ${plan.indexOf('### `T-001`') + 1}`), body);
  for (const s of ['`Restrições globais`', '`Foco de revisão`', '`Decisões do planejamento`']) assert.ok(body.includes(s), s);
  assert.ok(body.includes(`${plan.indexOf('- T-001: valores em dinheiro') + 1}`));
  assert.doesNotMatch(body, /valores em dinheiro|somar os itens|soma os itens/, 'no copied text');
  assert.match(body, /CA-001.*docs\/specs\/spec-carrinho\.md.*CT-001.*docs\/qa\/cenarios-qa-spec-carrinho\.md/);
  assert.match(body, /CA-002.*docs\/specs\/spec-conta\.md/);
  assert.ok(body.includes('docs/arquitetura/adr/ADR-002-calculo.md'));
  assert.match(body, /`login`; `dados de outro cliente`/);
  assert.match(body, /relatorios\//);
  assert.match(body, /progresso\.md/);
  const short = git(['rev-parse', '--short', 'HEAD'], p.wt);
  assert.match(body, new RegExp(`run-tests --layer unit --quick -- test/soma\\.test\\.js.*${short}.*2 teste`));
  assert.match(body, WHERE_TO_ANSWER);
  assert.doesNotMatch(body, /Achados anteriores|conferência/);
  assert.doesNotMatch(body, /[—–]|\{\{|undefined/);
  assert.ok(body.length <= 3000, `${body.length} characters`);
  assert.deepEqual(promptProblems(body, { mode: 'reader', folder: p.wt }), []);
  // The printed call holds the request itself, so the reviewer reads nothing outside its folder.
  assert.match(r.data.call, /harness-run start --calls /);
  const [call] = JSON.parse(readFileSync(r.data.calls, 'utf8'));
  assert.equal(call.prompt, body);
  assert.deepEqual([call.folder, call.ent, call.phase, call.note], [p.wt, 'ENT-001', '6', 'T-001 revisao 1']);
  const plain = await text(p.root, 'review-task', 'ENT-001', 'T-001');
  assert.equal(plain.code, 0);
  assert.match(plain.out, /revisão 1 de 3/);
  assert.match(plain.out, /task-reviewer.*codex.*modelo-codex.*high/);
  assert.ok(plain.out.split('\n').length <= 5, plain.out);
  // Same thing from the task folder.
  const inside = await cli(p.wt, 'review-task', 'ENT-001', 'T-001');
  assert.equal(inside.data.request, r.data.request);
});

test('review-task: a diff and a git command of the request pass the Antigravity read rules', async t => {
  const p = await project(t);
  await fixed(p);
  const rules = JSON.parse(read(p.root, '.baco/antigravity/leitura.json')).permissions.allow
    .map(a => /^command\(regex:(.*)\)$/s.exec(a)?.[1]).filter(Boolean).map(s => new RegExp(s));
  const r = await p.review();
  const command = /`(git diff [^`]+)`/.exec(p.request(r))[1];
  assert.ok(rules.some(re => re.test(command)), command);
});

test('review-task: from the second review on, only the fix is reviewed and the earlier report is named', async t => {
  const p = await project(t);
  await fixed(p);
  const reviewed = git(['log', '-1', '--format=%h', '--', `${rev}/T-001-revisao-01.md`], p.wt);
  const r = await p.review();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.round, 2);
  const body = p.request(r);
  assert.ok(body.includes(`git diff ${reviewed} HEAD -- . ':(exclude)${dir}/**'`), body);
  assert.ok(body.includes(`${rev}/T-001-revisao-01.md`));
  assert.match(body, /conferência/);
  assert.match(body, /## Achados anteriores/);
  assert.match(r.data.answer, /T-001-revisao-02\.md$/);
});

test('review-task: a delivery brought into the task after the review is left out of the diff', async t => {
  const p = await project(t);
  p.report(1, FIXES);
  commit(p.wt, {}, 'docs: review');
  commit(p.root, { 'src/outra.js': 'outra tarefa\n' }, 'feat: other task');
  git(['merge', '-q', '--no-edit', 'baco/ENT-001'], p.wt);
  // Only the delivery came in: nothing of the task changed.
  const none = await p.review();
  assert.equal(none.code, 4);
  assert.equal(none.data.error.key, 'rtask.unchanged');
  commit(p.wt, { 'src/soma.js': 'corrigida\n' }, 'fix: sum');
  await p.runTests();
  const r = await p.review();
  assert.equal(r.code, 0, r.err);
  const body = p.request(r);
  const base = /git diff (\S+) HEAD/.exec(body)[1];
  assert.equal(git(['cat-file', '-t', base], p.wt), 'tree');
  assert.equal(git(['diff', '--name-only', base, 'HEAD', '--', '.', ':(exclude)docs/entregas/**'], p.wt), 'src/soma.js');
  assert.doesNotMatch(body, /\$\(/);
  assert.match(body, /entrega/);
});

test('review-task: past the maximum of the class it refuses, with the plan first and the config as fallback', async t => {
  const p = await project(t);
  await fixed(p, 1, 'um\n');
  await fixed(p, 2, 'dois\n');
  const third = await p.review();
  assert.deepEqual([third.data.round, third.data.max], [3, 3]);
  await fixed(p, 3, 'tres\n');
  const r = await p.review();
  assert.equal(r.code, 3);
  assert.deepEqual(r.data.error, { key: 'rtask.limit', params: { task: 'T-001', max: 3 } });
  const c = await project(t, { config: LEAN + '  task_rounds: { standard: 5 }\n' + HARNESSES + TESTS });
  commit(c.root, { [`${dir}/plano.md`]: read(c.root, `${dir}/plano.md`).replace('| opus, medium | 3 |', '| opus, medium | |') }, 'docs: plan');
  assert.equal((await c.review()).data.max, 5);
});

test('review-task: refuses uncommitted work, a report not committed and a review of nothing new', async t => {
  const p = await project(t);
  write(p.wt, 'src/novo.js', 'x');
  const dirty = await p.review();
  assert.equal(dirty.code, 5);
  assert.match(dirty.data.error.params.files, /src\/novo\.js/);
  rmSync(join(p.wt, 'src/novo.js'));
  p.report(1, FIXES);
  later(p, 1);
  assert.equal((await p.review()).data.error.key, 'rtask.unchanged');
  git(['add', 'src'], p.wt);
  writeFileSync(join(p.wt, 'src/soma.js'), 'corrigida\n');
  git(['commit', '-q', '-m', 'fix: sum', '--', 'src/soma.js'], p.wt);
  const s = Number(git(['log', '-1', '--format=%ct'], p.wt)) - 5;
  utimesSync(join(p.wt, `${rev}/T-001-revisao-01.md`), s, s);
  const r = await p.review();
  assert.equal(r.code, 4);
  assert.equal(r.data.error.key, 'rtask.report_uncommitted');
  assert.equal((await cli(p.root, 'review-task', 'ENT-001', 'T-009')).code, 65);
  assert.equal((await cli(p.root, 'review-task', 'ENT-001', 'x')).code, 64);
  assert.equal((await p.review('--wait')).code, 64, '--wait only with --start');
});

test('review-task: without a test run on the current code it shows the command; --no-tests, --proof and --note go in writing', async t => {
  const p = await project(t, { tested: false });
  const none = await p.review();
  assert.equal(none.code, 6);
  assert.equal(none.data.error.params.command, 'baco run-tests --layer unit --quick -- test/soma.test.js');
  assert.equal((await p.review('--proof', 'npm run lint: sem erro')).code, 6, 'a proof line does not replace the run');
  const r = await p.review('--no-tests', 'só texto mudou', '--proof', 'npm run lint: sem erro', '--note', 'olhe o arredondamento', '--note', 'há cópia em src/b.js');
  assert.equal(r.code, 0, r.err);
  const body = p.request(r);
  for (const s of ['só texto mudou', 'npm run lint: sem erro', '- olhe o arredondamento', '- há cópia em src/b.js']) assert.ok(body.includes(s), s);
  assert.equal((await p.runTests()).code, 0);
  assert.equal((await p.review()).code, 0);
  // A records-only commit keeps the proof; a code change does not, nor does a run on a dirty tree.
  commit(p.wt, { [`${dir}/relatorios/T-001.md`]: 'feito\n' }, 'docs: report');
  assert.equal((await p.review()).code, 0);
  writeFileSync(join(p.wt, 'src/soma.js'), 'mais\n');
  await p.runTests();
  commit(p.wt, {}, 'feat: more');
  assert.equal((await p.review()).code, 6);
  // Two layers: the conductor chooses.
  const two = await project(t, { tested: false, config: LEAN + HARNESSES + 'tests:\n  unit: "true"\n  api: "true"\n' });
  assert.match((await two.review()).data.error.params.command, /--layer <unit\|api> --quick/);
});

test('review-task: a run that left out a test file of the task is not enough for its first review', async t => {
  const p = await project(t, { tested: false });
  assert.equal((await p.runTests('test/conta.test.js')).code, 0);
  const left = await p.review();
  assert.equal(left.code, 6);
  assert.equal(left.data.error.key, 'rtask.tests_left');
  assert.equal(left.data.error.params.files, 'test/soma.test.js');
  assert.equal(left.data.error.params.command, 'baco run-tests --layer unit --quick -- test/soma.test.js');
  assert.match((await text(p.root, 'review-task', 'ENT-001', 'T-001')).out, /não rodaram no código atual.*test\/soma\.test\.js/);
  // The reason of --no-tests goes in the request with the file it is about.
  const body = p.request(await p.review('--no-tests', 'só roda no CI'));
  assert.match(body, /`test\/soma\.test\.js`.*só roda no CI/);
  assert.match(body, /-- test\/conta\.test\.js`.*1 teste/);
  // The file, alone or with another, the whole layer, or arguments that name no test file.
  for (const args of [['test/soma.test.js'], ['./test/soma.test.js', 'test/conta.test.js'], ['--bail'], ['--config', 'src/soma.js'], []]) {
    const q = await project(t, { tested: false });
    if (args.length) assert.equal((await q.runTests(...args)).code, 0);
    else assert.equal((await cli(q.wt, 'run-tests', '--layer', 'unit')).code, 0);
    assert.equal((await q.review()).code, 0, args.join(' '));
  }
  // An option next to the file that ran does not make up for the one left out.
  for (const args of [['--bail', 'test/conta.test.js'], ['test/conta.test.js', '--grep=soma'], ['test/conta.test.js', '--grep', 'test'], ['--headed', 'conta.test.js:1']]) {
    const q = await project(t, { tested: false });
    assert.equal((await q.runTests(...args)).code, 0);
    assert.equal((await q.review()).data.error?.params.files, 'test/soma.test.js', args.join(' '));
  }
  // A folder next to a file, with or without the slash; a word that is only part of a name tells nothing.
  for (const [args, files] of [[['test'], undefined], [['test/'], undefined], [['--reporter=dot', 'test'], undefined], [['tes'], 'test/soma.test.js']]) {
    const q = await project(t, { tested: false });
    await q.runTests(...args, 'test/conta.test.js');
    assert.equal((await q.review()).data.error?.params.files, files, args.join(' '));
  }
  // A folder right after an option is the tests to run or the value of the option: it counts only when the
  // file ran either way.
  for (const [args, files] of [[['--headed', './test'], undefined], [['--headed', 'test\\'], undefined], [['--root', './test', 'conta.test.js'], 'test/soma.test.js'], [['--root', './test', '-q', './test/api'], 'test/soma.test.js']]) {
    const q = await project(t, { tested: false, files: { 'test/api/pedido.test.js': '[CA-002] d\n' } });
    await q.runTests(...args);
    assert.equal((await q.review()).data.error?.params.files, files, args.join(' '));
  }
  // From the second review on, what matters is the code of the fix.
  await p.runTests();
  p.report(1, FIXES);
  commit(p.wt, {}, 'docs: review');
  commit(p.wt, { 'src/conta.js': 'corrigida\n' }, 'fix: account');
  await p.runTests('test/conta.test.js');
  assert.equal((await p.review()).data.round, 2);
});

test('review-task: only a test file that exists in the task is asked for', async t => {
  const p = await project(t, { tested: false });
  commit(p.wt, { [`${dir}/tarefas/T-001.md`]: `${taskText()}- \`src/soma.js\` com \`test/novo.test.js\` e \`test/*.test.js\`; conferir a tela\n` }, 'docs: task');
  await p.runTests();
  assert.equal((await p.review()).code, 0);
});

test('review-task: a run by --affected is shown as one, never as the whole layer', async t => {
  const p = await project(t, { config: `${LEAN}${HARNESSES}${TESTS}  affected:\n    unit: "sh run.sh"\n`, tested: false });
  assert.equal((await cli(p.wt, 'run-tests', '--all')).code, 0);
  commit(p.wt, { 'test/soma.test.js': '[CA-001] a\n' }, 'test: sum');
  const affected = await cli(p.wt, 'run-tests', '--affected');
  assert.equal(affected.code, 0, affected.err);
  const only = p.request(await p.review());
  assert.match(only, /`baco run-tests --affected` \(.*unit.*\), no commit .*1 teste/);
  assert.doesNotMatch(only, /--layer unit/);
  // The whole layer on the same code is another run.
  assert.equal((await cli(p.wt, 'run-tests', '--layer', 'unit')).code, 0);
  const both = p.request(await p.review());
  assert.match(both, /run-tests --affected`/);
  assert.match(both, /run-tests --layer unit`.*2 teste/);
});

test('review-task: a change to the records of another delivery is reviewed', async t => {
  const p = await project(t);
  const other = 'docs/entregas/ENT-002-conta/plano.md';
  await fixed(p);
  p.report(2, FIXES);
  commit(p.wt, {}, 'docs: review');
  commit(p.wt, { [other]: '# Plano\n' }, 'docs: other delivery');
  const r = await p.review();
  assert.equal(r.code, 0, r.err);
  const command = /`git (diff [^`]+)`/.exec(p.request(r))[1].replaceAll("'", '').split(' ');
  assert.equal(git([...command.slice(0, 1), '--name-only', ...command.slice(1)], p.wt), other);
});

test('review-task: a note that the read-only call would refuse is refused here', async t => {
  const p = await project(t);
  const r = await p.review('--note', 'compare com /etc/outra/pasta');
  assert.equal(r.code, 7);
  assert.equal(r.data.error.key, 'hrun.prompt_outside');
});

test('review-task: an answer the reader refuses is asked again with the same number and the reason in Portuguese', async t => {
  const p = await project(t);
  p.report(1, 'Veredito: ajustes\n## Achados\n- src/soma.js:1 [crítico] ignora o segundo item\n');
  later(p, 1);
  const r = await p.review();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.round, 1);
  assert.equal(r.data.reissue, true);
  const body = p.request(r);
  assert.match(body, /Achado mal formado/);
  assert.ok(body.includes(`${rev}/T-001-revisao-01.md`));
  assert.match(body, /não faça outra revisão/i);
  assert.match(body, WHERE_TO_ANSWER);
  assert.match(body, /## Formato/);
  assert.equal(r.data.answer, join(p.wt, rev, 'T-001-revisao-01.md'));
  // Committed: still the same review, as nothing changed in the code.
  commit(p.wt, {}, 'docs: review');
  assert.equal((await p.review()).data.reissue, true);
  // Mode enxuto: `ajustes` with no finding that requires a fix can never be closed.
  p.report(1, 'Veredito: ajustes\n## Achados\n- [importante] [impacto: promessa] src/soma.js:1 - sem cita\n');
  commit(p.wt, {}, 'docs: review');
  assert.match(p.request(await p.review()), /só com achados opcionais/);
  // The code moved on: a new review.
  commit(p.wt, { 'src/soma.js': 'corrigida\n' }, 'fix: sum');
  await p.runTests();
  const next = await p.review();
  assert.equal(next.data.round, 2);
  assert.equal(next.data.reissue, false);
});

test('review-task: --base compares with another task not merged yet', async t => {
  const p = await project(t);
  const base = revParse('HEAD', p.wt);
  commit(p.wt, { 'src/b.js': 'b\n' }, 'feat: b');
  await p.runTests();
  const r = await p.review('--base', base);
  assert.equal(r.code, 0, r.err);
  assert.ok(p.request(r).includes(`git diff ${git(['rev-parse', '--short', base], p.wt)}...HEAD --`));
  assert.equal((await p.review('--base', 'nao-existe')).code, 65);
});

test('review-task: independent tasks cannot share the same review', async t => {
  const p = await project(t, { files: {
    [dir + '/tarefas/T-002.md']: taskText('T-002').replace('baco/ENT-001-T-002', 'baco/ENT-001-T-001'),
  } });
  const r = await p.review();
  assert.equal(r.data.error.key, 'rtask.group');
});

test('review-task: an INT task runs in phase 7, a task with no criterion and a shared branch are handled', async t => {
  const p = await project(t, { id: 'INT-01', cas: '`a definir pelo implementador (achado da revisão)`',
    files: { [`${dir}/tarefas/INT-02.md`]: taskText('INT-02').replace('baco/ENT-001-INT-02', 'baco/ENT-001-INT-01') } });
  const r = await p.review();
  assert.equal(r.code, 0, r.err);
  const [call] = JSON.parse(readFileSync(r.data.calls, 'utf8'));
  assert.deepEqual([call.phase, call.note], ['7', 'INT-01 revisao 1']);
  assert.ok(p.request(r).includes(`${dir}/tarefas/INT-02.md`), 'the group shares the branch and the review');
  // Asked by the other member, the review is the one of the branch, as task-close reads it.
  const other = await cli(p.root, 'review-task', 'ENT-001', 'INT-02');
  assert.match(other.data.answer, /INT-01-revisao-01\.md$/);
  const alone = await project(t, { id: 'FIX-01', cas: '`a definir pelo implementador (achado da revisão)`' });
  const body = alone.request(await alone.review());
  assert.match(body, /não cita critério/);
  assert.doesNotMatch(body, /seção `### FIX-01`/);
});

test('review-task: reserves come only from the plan, and the last review goes to its own reviewer', async t => {
  const last = '| revisor da última revisão da tarefa | última revisão | forte | antigravity | gemini-x-high | não se aplica |';
  const p = await project(t, { extra: last });
  assert.equal((await p.review()).data.reviewer.harness, 'codex');
  const reserve = await p.review('--harness', 'claude-code');
  assert.deepEqual(reserve.data.reviewer, { agent: 'task-reviewer', harness: 'claude-code', model: 'sonnet', effort: 'high' });
  const outside = await p.review('--harness', 'opencode');
  assert.equal(outside.code, 7);
  assert.deepEqual(outside.data.error.params, { harness: 'opencode', planned: 'codex, antigravity, claude-code' });
  await fixed(p, 1, 'um\n');
  await fixed(p, 2, 'dois\n');
  const r = await p.review();
  assert.equal(r.data.round, 3);
  assert.deepEqual(r.data.reviewer, { agent: 'task-reviewer', harness: 'antigravity', model: 'gemini-x-high', effort: 'high' });
  // The list written whole in the Harness column, as planning.md shows it.
  const listed = await project(t, { row: '| task_reviewer | revisa | medio | `antigravity (4 contas): gemini-x-high; reserva: claude-code: opus, baixo` | conforme a lista | |' });
  assert.deepEqual((await listed.review()).data.reviewer, { agent: 'task-reviewer', harness: 'antigravity', model: 'gemini-x-high', effort: 'high' });
  assert.equal((await listed.review('--harness', 'claude-code')).data.reviewer.effort, 'low');
});

test('review-task: a reserve pinned to another family of the same tool is asked for by its name', async t => {
  const row = '| revisor de tarefa | revisa | medio | `codex` (2 contas); reservas: `antigravity`, `antigravity/carbon@baixo` | `modelo-codex`, alto; `gemini-8-neon-high`; `gemini-8-carbon-low` | |';
  const p = await project(t, { row });
  const asked = async (...args) => { const { reviewer } = (await p.review(...args)).data; return [reviewer.harness, reviewer.model, reviewer.effort]; };
  assert.deepEqual(await asked(), ['codex', 'modelo-codex', 'high']);
  assert.deepEqual(await asked('--harness', 'antigravity'), ['antigravity', 'gemini-8-neon-high', 'high']);
  assert.deepEqual(await asked('--harness', 'antigravity/carbon'), ['antigravity', 'gemini-8-carbon-low', 'low']);
  const outside = await p.review('--harness', 'antigravity/argon');
  assert.equal(outside.code, 7);
  assert.equal(outside.data.error.params.planned, 'codex, antigravity, antigravity');
});

const FAMILIES = `harnesses:
  codex:
    models: { forte: astra, medio: sol }
  claude-code:
    models: { forte: opus, medio: sonnet }
`;

test('review-task: in mode enxuto the review of a fix runs at level medio, and only with a model the plan uses', async t => {
  const row = '| revisor de tarefa | revisa | forte | codex; reserva: claude-code | gpt-9-astra, alto; opus, alto | |';
  const extra = '| implementador mecânico | constrói | medio | codex | gpt-9-sol, baixo | 2 |';
  const models = async (options) => {
    const p = await project(t, { row, extra, ...options });
    const first = (await p.review()).data;
    await fixed(p);
    const second = (await p.review()).data;
    assert.deepEqual([first.reviewer.effort, second.reviewer.effort], ['high', 'high']);
    // The conductor keeps the planned model by its family, for a fix no finding ties to such an item.
    assert.equal((await p.review('--harness', 'codex/astra')).data.reviewer.model, 'gpt-9-astra');
    return [first.reviewer.model, second.reviewer.model, second.level, (await p.review('--harness', 'claude-code')).data.reviewer.model];
  };
  assert.deepEqual(await models({ config: LEAN + FAMILIES + TESTS }), ['gpt-9-astra', 'gpt-9-sol', 'medio', 'sonnet']);
  assert.deepEqual(await models({ config: LEAN + FAMILIES + TESTS, extra: '' }), ['gpt-9-astra', 'gpt-9-astra', undefined, 'sonnet']);
  assert.deepEqual(await models({ config: LEAN.replace('enxuto', 'completo') + FAMILIES + TESTS }), ['gpt-9-astra', 'gpt-9-astra', undefined, 'opus']);
});

test('review-task: the fix of a finding on an item to always look at is checked by the strong model of the plan', async t => {
  const config = LEAN + FAMILIES + TESTS;
  const row = '| revisor de tarefa | revisa | medio | codex; reserva: claude-code | gpt-9-sol, alto; sonnet, alto | |';
  const p = await project(t, { config, row, extra: '| revisor do PR | revisa o PR | forte | codex | gpt-9-astra, medio | |' });
  const report = async (n, cite, severity = 'importante') => {
    p.report(n, `Veredito: ajustes\n## Achados\n- [crítico] [impacto: promessa] src/soma.js:1 - a soma ignora o segundo item. Promessa: CA-001. Classe: soma.\n- [${severity}] [impacto: dano] [cita: ${cite}] src/soma.js:1 - outro cliente vê a soma. Classe: permissão.\n`);
    commit(p.wt, {}, 'docs: review');
    commit(p.wt, { 'src/soma.js': `versão ${n}\n` }, 'fix: sum');
    assert.equal((await p.runTests()).code, 0);
  };
  assert.equal((await p.review()).data.reviewer.model, 'gpt-9-sol');
  // Neither a suggestion nor an item out of the list asks for it.
  await report(1, 'foco: login', 'sugestão');
  assert.equal((await p.review()).data.reviewer.model, 'gpt-9-sol');
  await report(2, 'CA-001; foco: login');
  const r = await p.review();
  assert.deepEqual(r.data.reviewer, { agent: 'task-reviewer', harness: 'codex', model: 'gpt-9-astra', effort: 'high' });
  assert.equal(r.data.level, 'forte');
  assert.match((await text(p.root, 'review-task', 'ENT-001', 'T-001')).out, /login.*nível forte.*gpt-9-astra/);
  assert.equal((await p.review('--harness', 'claude-code')).data.reviewer.model, 'opus');
  // A plan that uses no strong model there keeps its own.
  const q = await project(t, { config, row });
  q.report(1, 'Veredito: ajustes\n## Achados\n- [importante] [impacto: dano] [cita: foco: login] src/soma.js:1 - outro cliente vê a soma. Classe: permissão.\n');
  commit(q.wt, {}, 'docs: review');
  commit(q.wt, { 'src/soma.js': 'dois\n' }, 'fix: sum');
  await q.runTests();
  const kept = await q.review();
  assert.equal(kept.data.reviewer.model, 'gpt-9-sol');
  assert.equal(kept.data.level, undefined);
});

test('review-task: a last reviewer planned for another task does not change the level of this one', async t => {
  const row = '| revisor de tarefa | revisa | forte | codex | gpt-9-astra, alto | |';
  const level = async (who) => {
    const p = await project(t, { config: LEAN + FAMILIES + TESTS, row,
      extra: `| task_reviewer_last${who} | última revisão | forte | claude-code | opus, alto | |\n| implementador mecânico | constrói | medio | codex | gpt-9-sol, baixo | 2 |` });
    await fixed(p, 1, 'um\n');
    await fixed(p, 2, 'dois\n');
    const { round, max, reviewer, level: used } = (await p.review()).data;
    assert.equal(round, max);
    return [reviewer.model, used];
  };
  assert.deepEqual(await level(' (T-002)'), ['gpt-9-sol', 'medio']);
  assert.deepEqual(await level(''), ['opus', undefined]);
});

test('review-task: a finding task the engine wrote is reviewed by another family than the one of its class', async t => {
  const row = '| revisor de tarefa (T-001) | revisa | medio | claude-code | sonnet, alto | |\n| revisor de tarefa (T-002) | revisa | medio | codex | modelo-codex, alto | |';
  const engine = taskText('FIX-01').replace(/\| Harness e modelo \|.*/, '| Harness e modelo | `o que o plano dá aos implementadores da classe` |');
  const p = await project(t, { id: 'FIX-01', row, files: { [`${dir}/tarefas/FIX-01.md`]: engine } });
  assert.equal((await p.review()).data.reviewer.harness, 'codex');
  const same = await project(t, { id: 'FIX-01', row: '| revisor de tarefa | revisa | medio | claude-code | sonnet, alto | |', files: { [`${dir}/tarefas/FIX-01.md`]: engine } });
  assert.match((await text(same.root, 'review-task', 'ENT-001', 'FIX-01')).out, /mesma família/);
});

test('review-task: with no executable reviewer in the plan it gives the request without a call', async t => {
  const p = await project(t, { row: '' });
  const r = await p.review();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.reviewer, null);
  assert.equal(r.data.call, null);
  assert.ok(existsSync(r.data.request));
  assert.match((await text(p.root, 'review-task', 'ENT-001', 'T-001')).out, /não tem .*revisor de tarefa/);
  assert.equal((await p.review('--start')).code, 7);
  assert.ok(!existsSync(join(p.root, '.baco/logs/harness-run')));
});

test('review-task: warns when the reviewer is of the same maker as the builder and when the last run failed', async t => {
  const p = await project(t, { row: '| revisor de tarefa | revisa | medio | claude-code | sonnet, alto | |' });
  assert.match((await text(p.root, 'review-task', 'ENT-001', 'T-001')).out, /mesma família/);
  commit(p.wt, { 'run.sh': 'exit 3\n' }, 'feat: broken');
  assert.equal((await p.runTests()).code, 1);
  const r = await text(p.root, 'review-task', 'ENT-001', 'T-001');
  assert.equal(r.code, 0);
  assert.match(r.out, /falhou/);
});

// The format the request teaches is the one the engine reads.
const taught = (body) => /```\n([\s\S]*?)```/.exec(body.slice(body.indexOf('## Formato')))[1];

for (const mode of ['enxuto', 'completo']) {
  test(`review-task: an answer in the taught format is read by parseVerdict and closes the task (${mode})`, async t => {
    const p = await project(t, { config: (mode === 'enxuto' ? LEAN : LEAN.replace('enxuto', 'completo')) + HARNESSES + TESTS });
    const lean = mode === 'enxuto';
    const first = taught(p.request(await p.review()));
    const parsed = parseVerdict(first, { lean });
    assert.equal(parsed.verdict, 'ajustes');
    assert.equal(parsed.findings.length, 1);
    assert.equal(parsed.findings[0].impact, 'promessa');
    assert.deepEqual(parsed.findings[0].cite, lean ? { criterion: 'CA-001' } : undefined);
    p.report(1, first);
    commit(p.wt, {}, 'docs: review');
    commit(p.wt, { 'src/soma.js': 'corrigida\n' }, 'fix: sum');
    await p.runTests();
    const second = taught(p.request(await p.review()));
    assert.match(second, /^- \[fechado\]/m);
    assert.match(second, /^- \[aberto\]/m);
    assert.equal(parseVerdict(second, { lean }).verdict, 'ajustes');
    const ok = second.replace('Veredito: ajustes', 'Veredito: aprovado').replace(/^- \[aberto\].*\n/m, '')
      .replace(/^- \[importante\].*$/m, 'Nenhum.');
    assert.equal(parseVerdict(ok, { lean }).findings.length, 0);
    p.report(2, ok);
    later(p, 2);
    const closed = await cli(p.root, 'task-close', 'T-001', '--ent', 'ENT-001');
    assert.equal(closed.code, 0, closed.err);
  });
}

test('review-task: an answer that only leaves an earlier finding open asks for the fix, not for another form', async t => {
  const p = await project(t);
  await fixed(p);
  // The reviewer forgot to repeat the finding under `Achados`: the state alone already says what to do.
  const open = '## Achados anteriores\n- [aberto] achado 1: src/soma.js:1 - ainda ignora o segundo item\n## Achados\nNenhum.\n';
  for (const verdict of ['ajustes', 'aprovado']) {
    p.report(2, `Veredito: ${verdict}\n${open}`);
    later(p, 2);
    const parsed = parseVerdict(read(p.wt, `${rev}/T-001-revisao-02.md`), { lean: true });
    assert.deepEqual([parsed.verdict, parsed.findings, parsed.previous.map((x) => x.resolved)], [verdict, [], [false]]);
    assert.equal((await p.review()).data.error.key, 'rtask.unchanged');
  }
});

const calls = () => readFileSync(CALLS, 'utf8').trim().split('\n').map(l => JSON.parse(l));

for (const [harness, bin, check] of [
  ['codex', 'codex', (a, prompt, wt) => {
    assert.deepEqual(a.slice(0, 7), ['exec', '-m', 'modelo-codex', '-c', 'model_reasoning_effort=high', '-c', 'skills.max_context_tokens=2500']);
    assert.deepEqual([a[a.indexOf('-s') + 1], a[a.indexOf('-C') + 1], a.at(-1)], ['read-only', wt, prompt]);
  }],
  ['antigravity', 'agy', (a, prompt) => assert.deepEqual(a, ['-p', withRules('reader', prompt), '--settings', '.baco/antigravity/leitura.json', '--model', 'gemini-x-high', '--effort', 'high', '--output-format', 'json'])],
  ['claude-code', 'claude', (a, prompt) => assert.deepEqual(a.slice(0, 8), ['-p', prompt, '--model', 'sonnet', '--effort', 'high', '--permission-mode', 'dontAsk'])],
]) {
  test(`review-task --start --wait: ${harness} gets the request and its answer becomes the report`, async t => {
    rmSync(CALLS, { force: true });
    const p = await project(t);
    writeFileSync(ANSWER, 'Veredito: aprovado\n## Achados\nNenhum.\n');
    const r = await p.review('--harness', harness, '--start', '--wait', '--max', '30');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.data.finished[0].outcome, 'written');
    const [call] = calls();
    assert.equal(call.bin, bin);
    assert.equal(call.cwd, p.wt);
    check(call.args, p.request(r), p.wt);
    assert.equal(parseVerdict(read(p.wt, `${rev}/T-001-revisao-01.md`), { lean: true }).verdict, 'aprovado');
    assert.match(read(p.root, `${dir}/custo.md`), /\| 6 \| task-reviewer \| .* \| T-001 revisao 1 \|/);
  });
}

test('harness-run: the effort of a reviewer is compared with the agents table, not with the builder of the task', async t => {
  const p = await project(t);
  const start = (effort) => cli(p.root, 'harness-run', 'start', '--harness', 'codex', '--agent', 'task-reviewer', '--model', 'modelo-codex',
    '--effort', effort, '--prompt', 'Leia', '--answer', '.baco/logs/r.md', '--ent', 'ENT-001', '--phase', '6', '--note', 'T-001 revisao 1');
  const low = await start('baixo');
  assert.equal(low.code, 1);
  assert.deepEqual(low.data.refused[0].params, { task: 'T-001', planned: 'high', effective: 'low', harness: 'codex' });
  writeFileSync(ANSWER, 'Veredito: aprovado\n');
  const high = await start('alto');
  assert.equal(high.code, 0, high.err);
  assert.deepEqual(high.data.runs[0].planned, { model: 'modelo-codex', effort: 'high' });
  await cli(p.root, 'harness-run', 'wait', '--max', '30');
});

for (const [harness, planned, other, model = () => 'gpt-9-sol'] of [
  ['codex', 'gpt-9-sol, alto', 'gpt-9-sol, baixo'],
  ['claude-code', 'sonnet, alto', 'sonnet, baixo', () => 'sonnet'],
  ['antigravity', 'gemini-x-high', 'gemini-x-low', (effort) => (effort === 'alto' ? 'gemini-x-high' : 'gemini-x-low')],
]) {
  test(`harness-run: the effort planned for another task does not pass for this one (${harness})`, async t => {
    const p = await project(t, { row: `| revisor de tarefa (T-001) | revisa | medio | ${harness} | ${planned} | |`, extra: `| revisor de tarefa (T-002) | revisa | medio | ${harness} | ${other} | |` });
    const start = (effort, task = 'T-001') => cli(p.root, 'harness-run', 'start', '--harness', harness, '--agent', 'task-reviewer', '--model', model(effort),
      '--effort', effort, '--prompt', 'Leia', '--answer', `.baco/logs/${task}.md`, '--ent', 'ENT-001', '--phase', '6', '--note', `${task} revisao 1`);
    const low = await start('baixo');
    assert.equal(low.code, 1);
    assert.deepEqual(low.data.refused[0].params, { task: 'T-001', planned: 'high', effective: 'low', harness });
    writeFileSync(ANSWER, 'Veredito: aprovado\n');
    assert.equal((await start('alto')).code, 0);
    // A task with no file tells nothing about its row: any combination of the plan passes, as before.
    assert.equal((await start('baixo', 'T-002')).code, 0);
    await cli(p.root, 'harness-run', 'wait', '--max', '30');
  });
}
