import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cutTitle, findIssue } from '../skills/baco-sdd/scripts/core/lib/github-issues.mjs';
import { taskIssue, testOnlyCorrection, withRow, writeIssueRow } from '../skills/baco-sdd/scripts/core/lib/task-file.mjs';
import { findingTaskText } from '../skills/baco-sdd/scripts/core/commands/import-verdict.mjs';
import { makeTempDirSync } from './helpers/tmpdir.mjs';

const URL = 'https://github.com/acme/app/issues/9';

test('cutTitle: cuts between words and leaves no lone backtick or asterisk', () => {
  assert.equal(cutTitle('curto  e\nsimples', 60), 'curto e simples');
  assert.equal(cutTitle('regra de validação faltando', 18), 'regra de validação');
  assert.equal(cutTitle('regra de validação faltando', 17), 'regra de');
  assert.equal(cutTitle('chama `salvar item` antes da hora', 14), 'chama salvar');
  assert.equal(cutTitle('chama `salvar` antes, da hora', 22), 'chama `salvar` antes');
  assert.equal(cutTitle('o campo **nome completo** some', 15), 'o campo nome');
  assert.equal(cutTitle('o campo *nome completo* some', 14), 'o campo nome');
  assert.equal(cutTitle('conta 2 * 3 dá errado aqui', 16), 'conta 2 * 3 dá');
  assert.equal(cutTitle('palavraenorme', 7), 'palavra');
  const text = 'O botão `Salvar alterações` continua ativo depois de `enviar formulário` duas vezes';
  const [title] = findingTaskText('ENT-001', 'INT-01', { severity: 'crítico', text, location: 'src/a.js:1' }, 'revisão', {}).split('\n');
  assert.equal(title, '# INT-01 | O botão `Salvar alterações` continua ativo depois de enviar');
});

test('findIssue: the marker wins, then the title of that exact task', () => {
  const parentUrl = 'https://github.com/acme/app/issues/1';
  const issues = [
    { url: 'a', title: 'ENT-001 INT-010 | outra', body: '' },
    { url: 'b', title: 'ENT-001 INT-01 | regra', body: null },
    { url: 'c', title: 'renomeada', body: `x\n<!-- baco-board: ${parentUrl}/ENT-001/INT-01 -->\n<!-- baco-board: ${parentUrl}/ENT-001/INT-02 -->` },
  ];
  assert.equal(findIssue(issues, { parentUrl, ent: 'ENT-001', id: 'INT-01' }), 'c');
  assert.equal(findIssue(issues, { parentUrl, ent: 'ENT-001', id: 'INT-02' }), 'c');
  assert.equal(findIssue(issues.slice(0, 2), { parentUrl, ent: 'ENT-001', id: 'INT-01' }), 'b');
  assert.equal(findIssue(issues, { parentUrl, ent: 'ENT-001', id: 'INT-1' }), null);
});

test('withRow: after Branch, else at the end of the first table, else in a table of its own', () => {
  assert.equal(withRow('# A\n\n| C | V |\n|---|---|\n| Branch | b |\n| Fim | x |\n', 'Issue', URL), `# A\n\n| C | V |\n|---|---|\n| Branch | b |\n| Issue | ${URL} |\n| Fim | x |\n`);
  assert.equal(withRow('| C | V |\n|---|---|\n| Classe | x |\n\ntexto\n', 'Issue', URL), `| C | V |\n|---|---|\n| Classe | x |\n| Issue | ${URL} |\n\ntexto\n`);
  assert.equal(withRow('| C | V |\n|---|---|\n', 'Issue', URL), `| C | V |\n|---|---|\n| Issue | ${URL} |\n`);
  assert.equal(withRow('# A\n', 'Issue', URL), `# A\n\n| Campo | Valor |\n|---|---|\n| Issue | ${URL} |\n`);
  assert.equal(withRow('| C | V |\r\n|---|---|\r\n| Branch | b |\r\n', 'Issue', URL), `| C | V |\r\n|---|---|\r\n| Branch | b |\r\n| Issue | ${URL} |\r\n`);
  // An empty row is filled in; one with another tracker's address is kept.
  assert.equal(withRow('| C | V |\n|---|---|\n| Issue | - |\n', 'Issue', URL), `| C | V |\n|---|---|\n| Issue | ${URL} |\n`);
  const other = withRow('| C | V |\n|---|---|\n| Issue | https://tracker.example/7 |\n', 'Issue', URL);
  assert.ok(other.includes('tracker.example/7'));
  assert.equal(taskIssue(other), URL);
});

test('testOnlyCorrection: real paths of the row, else Local; mixed or unknown files are product', () => {
  const md = (files, local = '-') => `- **Local:** ${local}\n\n| Campo | Valor |\n|---|---|\n| Arquivos prováveis | ${files} |\n`;
  assert.equal(testOnlyCorrection(md('`tests/a.js`, `src/tela.spec.ts`')), true);
  assert.equal(testOnlyCorrection(md('`tests/a.test.js`, `src/a.js`')), false);
  assert.equal(testOnlyCorrection(md('tests/a.test.js e src/a.js')), false);
  assert.equal(testOnlyCorrection(md('`tests/a.test.js`, `Makefile`')), false);
  assert.equal(testOnlyCorrection(md('`a definir pelo implementador`', '`e2e/login.js:12-20`')), true);
  assert.equal(testOnlyCorrection(md('`a definir pelo implementador`', 'src/a.js:1, tests/a.test.js:4')), false);
  assert.equal(testOnlyCorrection(md('`src/a.js`', 'tests/a.test.js:1')), false, 'the row wins over Local');
  assert.equal(testOnlyCorrection(md('a definir')), false);
  assert.equal(testOnlyCorrection('# INT-01\n'), false);
});

test('writeIssueRow: keeps the mode, leaves nothing behind, never replaces an issue nor follows a link', (t) => {
  const dir = makeTempDirSync('baco-row-', t);
  const file = join(dir, 'INT-01.md');
  writeFileSync(file, '# INT-01\n');
  chmodSync(file, 0o640);
  assert.equal(writeIssueRow(dir, file, URL), true);
  assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.equal(writeIssueRow(dir, file, `${URL}9`), false);
  assert.equal(taskIssue(readFileSync(file, 'utf8')), URL);
  assert.deepEqual(readdirSync(dir), ['INT-01.md']);
  symlinkSync(file, join(dir, 'INT-02.md'));
  assert.throws(() => writeIssueRow(dir, join(dir, 'INT-02.md'), URL), /unsafe path/);
});
