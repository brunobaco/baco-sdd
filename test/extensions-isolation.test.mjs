import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { maybeSyncBoard } from '../hooks/board-sync.mjs';
import { conductedDelivery, handedOverRun } from '../hooks/autonomy-guard.mjs';
import { writeState, createInitialState } from '../skills/baco-sdd/scripts/core/lib/state.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const SPEC = `# Spec Demo

| Campo | Valor |
|---|---|
| Código | DEM |
| Versão | 1.0 |
| Situação | Aprovada |

## Histórico

| Versão | Data | Alteração |
|---|---|---|
| 1.0 | 2026-01-01 | inicial |

## Requisitos

- **RF-DEM-001 | Somar:** soma dois números.

## Critérios de aceite

- **CA-DEM-001 | Somar:** Dado dois inteiros, quando somar é chamado, então retorna a soma correta.
`;

test('core commands run full delivery cycle cleanly with board and cost extensions disabled', async () => {
  const dir = await makeRepo({
    '.gitignore': '.baco/junit/\n.baco/logs/\n.baco/state/\n',
    '.baco/config.yaml': `schema_version: 2
language: pt-BR
docs_root: docs
tracker: [files]
branches:
  main: main
  integration: develop
  protected: [main, develop]
extensions:
  board:
    enabled: false
  cost:
    enabled: false
`,
    'docs/specs/spec-demo.md': SPEC,
    'docs/qa/qa-demo.md': '# QA Demo\n\n| Campo | Valor |\n|---|---|\n| Versão da spec | 1.0 |\n\n## Cenários\n\n### CT-DEM-001 | Somar\n- **Contrato:** CA-DEM-001\n- **Automação:** automatizado\n- **Teste:** tests/sum.test.mjs\n\n## Evidências\n\n| CT | Resultado | Data | Onde | Entrega |\n|---|---|---|---|---|\n',
    'docs/catalogo-de-specs.md': '# Catálogo\n\n| Código | Spec | Versão | Situação | Implementação | Validação | Versão implementada | Versão validada |\n|---|---|---|---|---|---|---|---|\n| DEM | [Demo](specs/spec-demo.md) | 1.0 | Aprovada | não iniciada | pendente | - | - |\n',
  });
  sh(dir, 'checkout', '-q', '-b', 'develop');
  const baseSha = sh(dir, 'rev-parse', 'HEAD');

  // Extension commands degrade cleanly with exit 0
  const cBoard = capture();
  assert.equal(await main(['board', 'ENT-001', '--json', '--cwd', dir], cBoard.io), 0);
  assert.equal(JSON.parse(cBoard.out.stdout).enabled, false);

  const cCost = capture();
  assert.equal(await main(['cost', 'summary', 'ENT-001', '--json', '--cwd', dir], cCost.io), 0);
  assert.equal(JSON.parse(cCost.out.stdout).enabled, false);

  // Full core delivery pipeline with zero extensions
  sh(dir, 'checkout', '-q', '-b', 'baco/ENT-001');
  const plan = `# Plano | ENT-001\n\n\`\`\`yaml baco-plan\nschema_version: 2\ndelivery: ENT-001\nslug: demo\ntrack: direta\nbase: ${baseSha}\nspecs:\n  - path: docs/specs/spec-demo.md\n    version: "1.0"\ntasks:\n  - id: T-001\n    title: Implementar soma\n    risk: padrao\n    lane: A\n    cas: [CA-DEM-001]\n    files: [src/sum.mjs]\n\`\`\`\n`;
  commit(dir, { 'docs/entregas/ENT-001-demo/plano.md': plan }, 'plan');

  assert.equal(await main(['validate-spec', 'docs/specs/spec-demo.md', '--cwd', dir], capture().io), 0);
  assert.equal(await main(['approve-plan', 'ENT-001', '--by', 'Tester', '--cwd', dir], capture().io), 0);
  assert.equal(await main(['state', 'init', 'ENT-001', '--track', 'direta', '--stage', 'execute', '--status', 'running', '--base', baseSha, '--cwd', dir], capture().io), 0);
  assert.equal(await main(['state', 'render', 'ENT-001', '--cwd', dir], capture().io), 0);
  assert.equal(await main(['publish-tasks', 'ENT-001', '--apply', '--cwd', dir], capture().io), 0);
  assert.ok(existsSync(join(dir, 'docs/entregas/ENT-001-demo/tarefas/T-001.md')));

  commit(dir, {
    'src/sum.mjs': 'export const sum = (a, b) => a + b;\n',
    'tests/sum.test.mjs': "test('[CA-DEM-001] sums', () => { expect(1+1).toBe(2); });\n",
  }, 'impl');
  assert.equal(await main(['guard-tests', '--base', baseSha, '--cwd', dir], capture().io), 0);

  mkdirSync(join(dir, '.baco/junit'), { recursive: true });
  writeFileSync(join(dir, '.baco/junit/unit.xml'), '<testsuite><testcase name="[CA-DEM-001] sums" /></testsuite>\n');
  const tracePath = join(dir, 'docs/entregas/ENT-001-demo/trace.json');
  assert.equal(await main(['trace', '--spec', 'docs/specs/spec-demo.md', '--qa', 'docs/qa/qa-demo.md', '--delivery', 'ENT-001', '--out', tracePath, '--cwd', dir], capture().io), 0);
  assert.equal(await main(['waive-review', 'ENT-001', '--by', 'Tester', '--reason', 'smoke', '--cwd', dir], capture().io), 0);
  assert.equal(await main(['acceptance-report', 'ENT-001', '--target', 'develop', '--trace', tracePath, '--cwd', dir], capture().io), 0);

  // board-sync hook must be a strict no-op when extensions.board is disabled
  const fakeHook = {
    host: 'claude',
    cwd: dir,
    filePath: join(dir, '.baco/state/ENT-001.json'),
    subagent: () => false,
  };
  assert.equal(maybeSyncBoard(fakeHook), false);
});

test('autonomy-guard reads .baco/state/<ENT>.json directly for conductedDelivery and handedOverRun', async () => {
  const dir = await makeRepo({ '.baco/config.yaml': 'schema_version: 2\n' });
  const sid1 = '11111111-1111-1111-1111-111111111111';
  const sid2 = '22222222-2222-2222-2222-222222222222';
  const st = createInitialState({ delivery: 'ENT-003', track: 'padrao', stage: 'execute', status: 'running' });
  st.conductor = { harness: 'codex', session_id: sid2, handovers: [sid1] };
  writeState(dir, st);

  const active = conductedDelivery(dir, sid2);
  assert.equal(active?.id, 'ENT-003');
  assert.equal(active?.fromState, true);
  assert.equal(active?.handoffPending, false);

  assert.equal(conductedDelivery(dir, sid1), null);
  const handed = handedOverRun(dir, sid1);
  assert.equal(handed?.id, 'ENT-003');
});
