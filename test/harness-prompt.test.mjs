import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RULES, promptProblems, withRules } from '../skills/baco-sdd/scripts/ops/lib/harnessprompt.mjs';
import { messages } from '../skills/baco-sdd/scripts/core/lib/messages.mjs';
import { SKILL_ROOT } from './helpers/content.mjs';

// What BACO tells another AI tool about its terminal before the conductor's prompt, and what
// `harness-run start` refuses to send: an Antigravity call ends with no answer on the first command
// its rules deny, so a prompt that asks for one costs a resume (or the call).

const settings = JSON.parse(readFileSync(join(SKILL_ROOT, 'templates', 'antigravity', 'leitura.json'), 'utf8'));
const allow = settings.permissions.allow.filter((r) => r.startsWith('command(')).map((r) => new RegExp(/^command\(regex:(.*)\)$/s.exec(r)[1], 's'));
const allowed = (cmd) => allow.some((re) => re.test(cmd));

test('harness prompt rules: the reader line names every program the read rules allow, and only those', () => {
  for (const p of ['git diff', 'show', 'log', 'blame', 'status', 'rev-parse', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'pwd']) {
    assert.ok(RULES.reader.includes(p), `reader rules: ${p}`);
  }
  for (const p of ['sed', 'npx', 'find', 'rg', 'git grep']) assert.ok(RULES.reader.includes(p), `reader rules say no ${p}`);
  assert.ok(allowed('pwd') && allowed('git rev-parse --show-toplevel'));
  assert.ok(!allowed('find . -name x') && !allowed('rg x') && !allowed('git grep x') && !allowed('sed -n 1p a') && !allowed('npx --no x'));
});

test('harness prompt rules: the grep advice in both lines is what the read rules accept', () => {
  for (const line of [RULES.reader, RULES.implementer]) {
    assert.ok(line.includes('grep -F'), 'literal text with -F');
    assert.ok(line.includes('aspas simples'), 'patterns in single quotes');
    assert.ok(line.includes('barra invertida'), 'no backslash outside them');
  }
  assert.ok(allowed("grep -rn -F 'a.b(' src"));
  assert.ok(allowed('grep -rnF a.b src'));
  assert.ok(allowed(String.raw`grep -rn 'a\.b\|c' src`));
  assert.ok(!allowed(String.raw`grep -rn a\.b src`));
  assert.ok(!allowed(String.raw`grep -rn "a\.b" src`));
});

test('harness prompt rules: both lines say why (a denied command ends the call) and keep reads in the folder', () => {
  for (const line of [RULES.reader, RULES.implementer]) {
    assert.ok(line.includes('encerra a chamada sem resposta'), 'the reason');
    assert.ok(line.includes('dentro desta pasta'), 'reads stay in the folder');
    assert.ok(line.includes('AGENTS.md'), 'not even the instructions of the folders above');
    assert.ok(!/[–—]/.test(line), 'no dash');
  }
  assert.ok(RULES.reader.startsWith('Você só lê: use suas ferramentas de ler e buscar arquivos'));
  assert.ok(RULES.implementer.includes('npx --no'));
  assert.ok(RULES.implementer.includes('sed'));
});

test('withRules: puts the line before the prompt once', () => {
  assert.equal(withRules('reader', 'Leia o pedido'), `${RULES.reader}\n\nLeia o pedido`);
  assert.equal(withRules('implementer', 'Construa'), `${RULES.implementer}\n\nConstrua`);
  assert.equal(withRules('reader', withRules('reader', 'Leia')), withRules('reader', 'Leia'));
});

const folder = mkdtempSync(join(tmpdir(), 'baco-hprompt-'));
process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
const keys = (prompt, opts = {}) => promptProblems(prompt, { mode: 'reader', folder, home: '/casa/pessoa', ...opts }).map((p) => p.key);

test('promptProblems: sed in command form is refused; a word that only contains it is not', () => {
  assert.deepEqual(keys("Rode sed -n '1,20p' src/a.js e leia"), ['hrun.prompt_sed']);
  assert.deepEqual(keys("use `sed 's/a/b/' x`"), ['hrun.prompt_sed']);
  assert.deepEqual(keys('sed -i x', { mode: 'implementer' }), ['hrun.prompt_sed']);
  assert.deepEqual(keys('Leia a sede do projeto e o arquivo based.md'), []);
  const [p] = promptProblems("Rode sed -n '1,20p' a.js", { mode: 'reader', folder });
  assert.equal(p.params.found, "sed -n '1,20p'");
});

test('promptProblems: npx is refused in a reader, and in an implementer unless it is npx --no', () => {
  assert.deepEqual(keys('Rode npx vitest run'), ['hrun.prompt_npx']);
  assert.deepEqual(keys('Rode npx --no vitest run'), ['hrun.prompt_npx'], 'a reader runs no npx at all');
  assert.deepEqual(keys('Rode npx vitest run', { mode: 'implementer' }), ['hrun.prompt_npx']);
  assert.deepEqual(keys('Rode npx -y pacote', { mode: 'implementer' }), ['hrun.prompt_npx']);
  assert.deepEqual(keys('Rode npx --no vitest run e npx --no-install tsc', { mode: 'implementer' }), []);
});

test('promptProblems: a path outside the call folder is refused; inside it, a URL and the exact allowed path are not', () => {
  assert.deepEqual(keys('Leia /etc/projeto/AGENTS.md antes'), ['hrun.prompt_outside']);
  assert.deepEqual(keys('Leia ../AGENTS.md antes'), ['hrun.prompt_outside']);
  assert.deepEqual(keys('Leia `~/notas/AGENTS.md`.'), ['hrun.prompt_outside']);
  assert.deepEqual(keys(`Leia ${join(folder, '.baco', 'logs', 'pedido.md')} e siga.`), []);
  assert.deepEqual(keys(`Leia "${join(folder, 'docs', 'a.md')}"`), []);
  assert.deepEqual(keys('Leia https://example.com/a/b e docs/specs/x.md, e use /baco-executar'), []);
  const tests = '/opt/skill/scripts/baco.mjs';
  assert.deepEqual(keys(`Rode node ${tests} run-tests --layer unit`, { mode: 'implementer', allow: [tests] }), []);
  assert.deepEqual(keys('Leia /opt/skill/references/roles/x.md', { mode: 'implementer', allow: [tests] }), ['hrun.prompt_outside']);
  const [p] = promptProblems('Leia /etc/projeto/AGENTS.md.', { mode: 'reader', folder });
  assert.equal(p.params.found, '/etc/projeto/AGENTS.md');
  assert.equal(p.params.folder, folder);
});

test('promptProblems: every problem is listed once, in the order found', () => {
  assert.deepEqual(keys("sed -n 1p /etc/x/y e npx foo e sed -n 2p b"), ['hrun.prompt_sed', 'hrun.prompt_outside', 'hrun.prompt_npx', 'hrun.prompt_sed']);
});

// The hand-written fallback in ambientes.md uses the same lines the engine adds, word for word.
test('references: ambientes.md carries both rule lines as the engine adds them, and says start adds them and refuses', () => {
  const amb = readFileSync(join(SKILL_ROOT, 'references', 'ambientes.md'), 'utf8');
  assert.ok(amb.includes(`\`${RULES.reader}\``), 'reader line');
  assert.ok(amb.includes(`\`${RULES.implementer}\``), 'implementer line');
  for (const p of ['`read_file(.)`', '`hrun.prompt_sed`', '`hrun.prompt_npx`', '`hrun.prompt_outside`', 'adds it before your prompt']) {
    assert.ok(amb.includes(p), `ambientes.md: "${p}" missing`);
  }
});

test('promptProblems: a read-only call refuses instructions to write/save files on disk, while allowing negations', () => {
  assert.deepEqual(keys('Revise o código e grave o relatório em docs/arquitetura/revisao-01.md', { mode: 'reader' }), ['hrun.prompt_reader_write']);
  assert.deepEqual(keys('Save the report to .baco/logs/rev.md', { mode: 'reader' }), ['hrun.prompt_reader_write']);
  assert.deepEqual(keys('Não grave em docs/arquitetura/revisao-01.md; responda no texto final.', { mode: 'reader' }), []);
  assert.deepEqual(keys('Grave o código em src/a.ts', { mode: 'implementer' }), []);
});

test('harness prompt messages exist in pt-BR and en', () => {
  for (const k of ['hrun.prompt_sed', 'hrun.prompt_npx', 'hrun.prompt_outside', 'hrun.prompt_reader_write']) {
    assert.ok(messages['pt-BR'][k], `pt-BR ${k}`);
    assert.ok(messages.en[k], `en ${k}`);
    assert.ok(messages['pt-BR'][k].includes('nada foi chamado'), `pt-BR ${k} says nothing was called`);
  }
});
