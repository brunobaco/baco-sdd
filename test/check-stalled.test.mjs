import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo } from './helpers/tmprepo.mjs';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { parseRetomada } from '../skills/baco-sdd/scripts/ops/commands/check-stalled.mjs';

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};

const prog = ({ situacao = 'rodando', autonoma = 'sim', conversa = '/portal/?chat=claude:abc', proximo = 'continuar T-002' } = {}) => `# Progresso | ENT-001 \`app\`

## Retomada

- **Atualizado em:** \`2026-11-25 10:00\`
- **Situação:** \`${situacao}\`
- **Execução autônoma:** \`${autonoma}\`
- **Conversa condutora:** \`${conversa}\`
- **Próximo passo:** ${proximo}
`;

test('local finish stops alerts without changing tracked files and expires on new progress', async t => {
  const path = 'docs/entregas/ENT-001-app/progresso.md';
  const dir = await makeRepo({ [path]: prog(), '.baco/config.yaml': 'language: pt-BR\n' }, t);
  const file = join(dir, path);
  const check = (...opts) => main(['check-stalled', 'ENT-001', '--cwd', dir, ...opts], capture().io);
  const old = new Date(Date.now() - 3600000);
  utimesSync(file, old, old);
  assert.equal(await check(), 2);
  assert.equal(await check('--finish-local'), 0);
  assert.equal(await check(), 0);
  assert.equal(readFileSync(file, 'utf8'), prog());
  writeFileSync(file, prog({ proximo: 'nova tarefa' }));
  utimesSync(file, old, old);
  assert.equal(await check(), 2);
});

test('a merged snapshot waiting for the person stays quiet, new progress wakes it up', async t => {
  const path = 'docs/entregas/ENT-001-app/progresso.md';
  const dir = await makeRepo({
    [path]: prog(), 'docs/entregas/ENT-001-app/plano.md': '# Plan',
    '.baco/config.yaml': 'language: pt-BR\nbranches:\n  main: main\n  integration: develop\n',
  }, t);
  const git = (...args) => execFileSync('git', args, { cwd: dir });
  const check = async () => {
    const old = new Date(Date.now() - 3600000);
    utimesSync(join(dir, path), old, old);
    return main(['check-stalled', '--cwd', dir], capture().io);
  };
  git('switch', '-qc', 'baco/ENT-001');
  git('commit', '--allow-empty', '-qm', 'delivery');
  assert.equal(await check(), 2);
  git('branch', 'develop');
  assert.equal(await check(), 0);
  git('tag', 'entrega/ENT-001');
  git('switch', '-q', 'develop');
  git('branch', '-d', 'baco/ENT-001');
  assert.equal(await check(), 0);
  writeFileSync(join(dir, path), prog({ proximo: 'retomada' }));
  assert.equal(await check(), 2);
});

test('stalled notices only identify the current conductor on every host', async t => {
  const path = 'docs/entregas/ENT-001-app/progresso.md';
  const dir = await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n', [path]: prog() }, t);
  for (const host of ['claude', 'codex', 'antigravity']) {
    const url = '/portal/?chat=' + host + '%3Aabc&de=demo';
    const field = '[current](' + url + ') (antes: [previous](/portal/?chat=codex%3Axyz))';
    writeFileSync(join(dir, path), prog({ conversa: field }));
    const old = new Date(Date.now() - 3600000);
    utimesSync(join(dir, path), old, old);
    const { io, out } = capture();
    assert.equal(await main(['check-stalled', '--json', '--cwd', dir], io), 2);
    assert.equal(JSON.parse(out.stdout).deliveries[0].conductor, url);
    assert.equal(parseRetomada(prog({ conversa: field })).conductor, field);
  }
});

test('parseRetomada extracts status, autonomous flag, conductor conversation and next step', () => {
  const r = parseRetomada(prog());
  assert.equal(r.status, 'rodando');
  assert.equal(r.autonomous, true);
  assert.equal(r.conductor, '/portal/?chat=claude:abc');
  assert.equal(r.nextStep, 'continuar T-002');

  const off = parseRetomada(prog({ autonoma: 'não', conversa: '<endereço>', situacao: 'parado por pergunta' }));
  assert.equal(off.status, 'parado por pergunta');
  assert.equal(off.autonomous, false);
  assert.equal(off.conductor, null);
  assert.equal(off.handovers, null);
});

test('parseRetomada keeps "Trocas de conversa" with the lines below it, up to the next field or heading', () => {
  const md = prog().replace('- **Próximo passo:**', [
    '- **Trocas de conversa:** 2026-12-08 01:00, conversa anterior /portal/?chat=claude%3Aum, conversa nova "Construção 02"',
    '  - 2026-12-08 03:00, conversa anterior /portal/?chat=claude%3Adois, conversa nova "Construção 03"',
    '- **Próximo passo:**',
  ].join('\n')) + '\n### Tarefas em andamento\n\nclaude%3Atres\n';
  const r = parseRetomada(md);
  assert.match(r.handovers, /claude%3Aum/);
  assert.match(r.handovers, /claude%3Adois/);
  assert.doesNotMatch(r.handovers, /tres|continuar T-002/);
  assert.equal(r.nextStep, 'continuar T-002');
});

test('check-stalled exits 2 when autonomous running delivery is idle past threshold, and 0 when recent or not autonomous or paused', async (t) => {
  const dir = await makeRepo({
    '.baco/config.yaml': 'language: pt-BR\n',
    'docs/entregas/ENT-001-app/plano.md': '# Plano\n',
    'docs/entregas/ENT-001-app/progresso.md': prog(),
    'docs/entregas/ENT-002-pausada/plano.md': '# Plano\n',
    'docs/entregas/ENT-002-pausada/progresso.md': prog({ situacao: 'parado por pergunta' }),
    'docs/entregas/ENT-003-manual/plano.md': '# Plano\n',
    'docs/entregas/ENT-003-manual/progresso.md': prog({ autonoma: 'não' }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const p1 = join(dir, 'docs/entregas/ENT-001-app/progresso.md');
  const p2 = join(dir, 'docs/entregas/ENT-002-pausada/progresso.md');
  const p3 = join(dir, 'docs/entregas/ENT-003-manual/progresso.md');
  const old = new Date(Date.now() - 45 * 60 * 1000);
  utimesSync(p1, old, old);
  utimesSync(p2, old, old);
  utimesSync(p3, old, old);

  // Scanning all deliveries: only ENT-001 is autonomous + rodando + idle >= 20 min
  const c1 = capture();
  const code1 = await main(['check-stalled', '--minutes', '20', '--json', '--cwd', dir], c1.io);
  assert.equal(code1, 2, c1.out.stderr);
  const d1 = JSON.parse(c1.out.stdout);
  assert.equal(d1.stalled, true);
  assert.equal(d1.deliveries.length, 1);
  assert.equal(d1.deliveries[0].delivery, 'ENT-001');
  assert.equal(d1.deliveries[0].conductor, '/portal/?chat=claude:abc');
  assert.ok(d1.deliveries[0].idleMinutes >= 44);

  // Checking paused ENT-002 directly -> exit 0
  const c2 = capture();
  assert.equal(await main(['check-stalled', 'ENT-002', '--minutes', '20', '--json', '--cwd', dir], c2.io), 0);
  assert.equal(JSON.parse(c2.out.stdout).stalled, false);

  // Checking non-autonomous ENT-003 directly -> exit 0
  const c3 = capture();
  assert.equal(await main(['check-stalled', 'ENT-003', '--minutes', '20', '--json', '--cwd', dir], c3.io), 0);
  assert.equal(JSON.parse(c3.out.stdout).stalled, false);

  // Freshly updated ENT-001 -> exit 0
  const now = new Date();
  utimesSync(p1, now, now);
  const c4 = capture();
  assert.equal(await main(['check-stalled', 'ENT-001', '--minutes', '20', '--json', '--cwd', dir], c4.io), 0);
  assert.equal(JSON.parse(c4.out.stdout).stalled, false);

  // Invalid --minutes -> exit 64
  const c5 = capture();
  assert.equal(await main(['check-stalled', '--minutes', '0', '--cwd', dir], c5.io), 64);
});

test('check-stalled recognizes "Situação: rodando (T-03)" variants as running', async (t) => {
  const dir = await makeRepo({
    '.baco/config.yaml': 'language: pt-BR\n',
    'docs/entregas/ENT-004-nota/plano.md': '# Plano\n',
    'docs/entregas/ENT-004-nota/progresso.md': prog({ situacao: 'rodando (T-03)' }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'docs/entregas/ENT-004-nota/progresso.md');
  const old = new Date(Date.now() - 35 * 60 * 1000);
  utimesSync(p, old, old);

  const c = capture();
  const code = await main(['check-stalled', '--minutes', '20', '--json', '--cwd', dir], c.io);
  assert.equal(code, 2, c.out.stderr);
  const d = JSON.parse(c.out.stdout);
  assert.equal(d.stalled, true);
  assert.equal(d.deliveries.length, 1);
  assert.equal(d.deliveries[0].delivery, 'ENT-004');
});

test('check-stalled counts recent files under .baco/logs or .baco/junit as activity, and defaults to 30 minutes', async (t) => {
  const dir = await makeRepo({
    '.baco/config.yaml': 'language: pt-BR\n',
    'docs/entregas/ENT-001-app/plano.md': '# Plano\n',
    'docs/entregas/ENT-001-app/progresso.md': prog(),
    '.baco/logs/revisao-pr/ENT-001-r01/resposta.json': '{}\n',
    '.baco/junit/unit.xml': '<testsuites/>\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'docs/entregas/ENT-001-app/progresso.md');
  const log = join(dir, '.baco/logs/revisao-pr/ENT-001-r01/resposta.json');
  const junit = join(dir, '.baco/junit/unit.xml');
  const old = new Date(Date.now() - 45 * 60 * 1000);
  const recent = new Date(Date.now() - 5 * 60 * 1000);
  utimesSync(p, old, old);
  utimesSync(junit, old, old);

  // A nested log written 5 min ago keeps the delivery alive
  utimesSync(log, recent, recent);
  const c1 = capture();
  assert.equal(await main(['check-stalled', '--minutes', '20', '--json', '--cwd', dir], c1.io), 0, c1.out.stdout);

  // A fresh JUnit file alone also keeps it alive
  utimesSync(log, old, old);
  utimesSync(junit, recent, recent);
  const c2 = capture();
  assert.equal(await main(['check-stalled', '--minutes', '20', '--json', '--cwd', dir], c2.io), 0, c2.out.stdout);

  // Everything old: stalled, and the idle time counts from the newest activity
  const older = new Date(Date.now() - 40 * 60 * 1000);
  utimesSync(junit, older, older);
  const c3 = capture();
  assert.equal(await main(['check-stalled', '--minutes', '20', '--json', '--cwd', dir], c3.io), 2);
  const d3 = JSON.parse(c3.out.stdout);
  assert.ok(d3.deliveries[0].idleMinutes >= 39 && d3.deliveries[0].idleMinutes < 44, String(d3.deliveries[0].idleMinutes));

  // Default threshold is 30 minutes: 25 min idle is not stalled
  const quarter = new Date(Date.now() - 25 * 60 * 1000);
  utimesSync(p, quarter, quarter);
  utimesSync(junit, quarter, quarter);
  const c4 = capture();
  assert.equal(await main(['check-stalled', '--json', '--cwd', dir], c4.io), 0);
  assert.equal(JSON.parse(c4.out.stdout).minutes, 30);
});

test('check-stalled also flags autonomous deliveries stuck in "parado para conversa nova" past threshold', async (t) => {
  const dir = await makeRepo({
    '.baco/config.yaml': 'language: pt-BR\n',
    'docs/entregas/ENT-005-troca/plano.md': '# Plano\n',
    'docs/entregas/ENT-005-troca/progresso.md': prog({ situacao: 'parado para conversa nova (2026-12-05 03:56)' }),
    'docs/entregas/ENT-006-recente/plano.md': '# Plano\n',
    'docs/entregas/ENT-006-recente/progresso.md': prog({ situacao: 'parado para conversa nova' }),
    'docs/entregas/ENT-008-cota/plano.md': '# Plano\n',
    'docs/entregas/ENT-008-cota/progresso.md': prog({ situacao: 'parado por cota' }),
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new Date(Date.now() - 35 * 60 * 1000);
  utimesSync(join(dir, 'docs/entregas/ENT-005-troca/progresso.md'), old, old);
  utimesSync(join(dir, 'docs/entregas/ENT-008-cota/progresso.md'), old, old);

  const c = capture();
  const code = await main(['check-stalled', '--minutes', '20', '--json', '--cwd', dir], c.io);
  assert.equal(code, 2, c.out.stderr);
  const d = JSON.parse(c.out.stdout);
  assert.equal(d.stalled, true);
  assert.deepEqual(d.deliveries.map((x) => x.delivery), ['ENT-005']);
});
