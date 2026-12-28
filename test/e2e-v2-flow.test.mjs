import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { extractPlanYaml, validatePlanYaml } from '../skills/baco-sdd/scripts/core/lib/plan-yaml.mjs';
import { readState } from '../skills/baco-sdd/scripts/core/lib/state.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const SPEC_LEDGER = `# Spec Ledger

| Campo | Valor |
|---|---|
| Código | LDG |
| Versão | 1.0 |
| Situação | Aprovada |

## Histórico

| Versão | Data | Alteração |
|---|---|---|
| 1.0 | 2026-01-10 | versão inicial |

## Requisitos

- **RF-LDG-001 | Registrar lançamento:** registra um lançamento válido no livro.
- **RF-LDG-002 | Exportar extrato:** exporta extrato mensal validado manualmente.

## Critérios de aceite

- **CA-LDG-001 | Registro válido:** Dado um valor positivo, quando o lançamento é registrado, então o saldo é atualizado.
- **CA-LDG-002 | Extrato manual:** Dado um mês fechado, quando o operador solicita o extrato, então o arquivo segue o modelo aprovado.
`;

const QA_LEDGER = (evRow = '') => `# Cenários de QA | Ledger

| Campo | Valor |
|---|---|
| Spec | docs/specs/spec-ledger.md |
| Versão da spec | 1.0 |
| Situação do QA | Aprovado |

## Cenários

### CT-LDG-001 | Registro positivo atualiza saldo
- **Contratos:** CA-LDG-001
- **Automação:** automatizado
- **Camada:** unit
- **Teste:** tests/ledger.test.mjs

### CT-LDG-002 | Extrato mensal conferido manualmente
- **Contratos:** CA-LDG-002
- **Automação:** manual
- **Camada:** manual

## Evidências

| CT | Resultado | Data | Onde | Entrega |
|---|---|---|---|---|
${evRow}`;

test('E2E v2.0 fictional flow: init -> Track 1 & Track 3 YAML plan -> approve-plan with inherited_manuals -> publish -> additive guard-tests -> post-verdict qa-evidence -> acceptance -> merge -> reconcile-close', async () => {
  // 1. Fresh repo + baco init
  const dir = await makeRepo({
    'package.json': JSON.stringify({
      name: 'fictional-ledger',
      scripts: { test: 'node --test' },
    }),
  });
  sh(dir, 'checkout', '-q', '-b', 'develop');

  const cInit = capture();
  assert.equal(await main(['init', '--non-interactive', '--target', 'integration', '--json', '--cwd', dir], cInit.io), 0, cInit.out.stderr);
  assert.ok(existsSync(join(dir, '.baco/config.yaml')));
  assert.ok(existsSync(join(dir, 'docs/catalogo-de-specs.md')));

  // Set up spec, QA with historical ENT-001 manual approval for CT-LDG-002, and catalog
  const prevSha = commit(dir, {
    'docs/specs/spec-ledger.md': SPEC_LEDGER,
    'docs/qa/qa-ledger.md': QA_LEDGER('| CT-LDG-002 | aprovado | 2026-01-12 | staging | ENT-001 |\n'),
    'docs/catalogo-de-specs.md': '# Catálogo de specs\n\n| Código | Spec | Versão | Situação | Implementação | Validação | Versão implementada | Versão validada |\n|---|---|---|---|---|---|---|---|\n| LDG | [Ledger](specs/spec-ledger.md) | 1.0 | Aprovada | não iniciada | pendente | - | - |\n',
    'src/ledger.mjs': 'export const addEntry = (bal, v) => bal + v;\n',
    'src/export/statement.mjs': 'export const exportStatement = () => "ok";\n',
    'tests/ledger.test.mjs': "test('[CT-LDG-001] adds positive amount', () => {\n  expect(addEntry(10, 5)).toBe(15);\n});\n",
  }, 'seed ENT-001 baseline');

  assert.equal(await main(['validate-spec', 'docs/specs/spec-ledger.md', '--cwd', dir], capture().io), 0);

  // 2. Verify Track 1 (direta: 1 review pass) vs Track 3 (critica: 2 review passes) YAML plans
  const track1Plan = `\`\`\`yaml baco-plan
schema_version: 2
delivery: ENT-002
slug: ledger-rounding-fix
track: direta
base: ${prevSha}
specs:
  - path: docs/specs/spec-ledger.md
    version: "1.0"
tasks:
  - id: T-001
    title: Fix rounding helper
    risk: padrao
    lane: A
    cas: [CA-LDG-001]
    files: [src/ledger.mjs]
\`\`\``;
  const v1Check = validatePlanYaml(extractPlanYaml(track1Plan).plan);
  assert.equal(v1Check.ok, true);
  assert.equal(v1Check.policy.effective, 'direta');
  assert.equal(v1Check.policy.reviewPasses, 1);

  // Track 3 (critica) plan with inherited_manuals for CT-LDG-002
  sh(dir, 'checkout', '-q', '-b', 'baco/ENT-002');
  const track3Plan = `# Plano | ENT-002 Ledger precision and audit

\`\`\`yaml baco-plan
schema_version: 2
delivery: ENT-002
slug: ledger-precision
track: critica
base: ${prevSha}
specs:
  - path: docs/specs/spec-ledger.md
    version: "1.0"
inherited_manuals:
  - ct: CT-LDG-002
    from_delivery: ENT-001
    from_commit: ${prevSha}
    sensitive_paths:
      - src/export/**
review:
  passes: 2
tasks:
  - id: T-001
    title: Enforce integer cent precision on ledger entries
    part: backend
    risk: arriscada
    lane: A
    depends_on: []
    cas: [CA-LDG-001, CA-LDG-002]
    files: [src/ledger.mjs]
    tests: [tests/ledger.test.mjs]
    human_stop: false
\`\`\`
`;
  const v3Check = validatePlanYaml(extractPlanYaml(track3Plan).plan);
  assert.equal(v3Check.ok, true);
  assert.equal(v3Check.policy.effective, 'critica');
  assert.equal(v3Check.policy.reviewPasses, 2);

  commit(dir, { 'docs/entregas/ENT-002-ledger-precision/plano.md': track3Plan }, 'add ENT-002 plan');

  // 3. approve-plan freezes portrait + inherited_manuals; state init + publish-tasks
  assert.equal(await main(['approve-plan', 'ENT-002', '--by', 'Reviewer', '--cwd', dir], capture().io), 0);
  assert.equal(await main(['state', 'init', 'ENT-002', '--track', 'critica', '--stage', 'execute', '--status', 'running', '--base', prevSha, '--cwd', dir], capture().io), 0);
  assert.equal(await main(['state', 'render', 'ENT-002', '--cwd', dir], capture().io), 0);
  assert.equal(await main(['publish-tasks', 'ENT-002', '--apply', '--no-github', '--cwd', dir], capture().io), 0);
  assert.ok(existsSync(join(dir, 'docs/entregas/ENT-002-ledger-precision/tarefas/T-001.md')));
  assert.ok(existsSync(join(dir, 'docs/entregas/ENT-002-ledger-precision/progresso.md')));

  // 4. Implement T-001 with strictly additive strengthening of [CT-LDG-001] (does NOT touch src/export/**)
  commit(dir, {
    'src/ledger.mjs': 'export const addEntry = (bal, v) => Math.round((bal + v) * 100) / 100;\n',
    'tests/ledger.test.mjs': "test('[CT-LDG-001] adds positive amount', () => {\n  expect(addEntry(10, 5)).toBe(15);\n  expect(addEntry(0.1, 0.2)).toBe(0.3);\n});\n",
  }, 'T-001 precision + additive assertion');

  // guard-tests must classify additive tightening as TAGGED_TEST_EXTENDED and exit 0
  const cGuard = capture();
  assert.equal(await main(['guard-tests', '--base', prevSha, '--json', '--cwd', dir], cGuard.io), 0);
  const gData = JSON.parse(cGuard.out.stdout);
  assert.ok(gData.findings.some((f) => f.code === 'TAGGED_TEST_EXTENDED' && f.id === 'CT-LDG-001'));

  // 5. Produce JUnit + trace (CT-LDG-002 inherited safely!)
  mkdirSync(join(dir, '.baco/junit'), { recursive: true });
  writeFileSync(join(dir, '.baco/junit/unit.xml'), '<testsuite><testcase name="[CT-LDG-001] adds positive amount" classname="tests/ledger.test.mjs" /></testsuite>\n');
  const tracePath = join(dir, 'docs/entregas/ENT-002-ledger-precision/trace-ledger.json');
  const cTrace = capture();
  assert.equal(await main(['trace', '--spec', 'docs/specs/spec-ledger.md', '--qa', 'docs/qa/qa-ledger.md', '--delivery', 'ENT-002', '--out', tracePath, '--json', '--cwd', dir], cTrace.io), 0, cTrace.out.stdout + cTrace.out.stderr);
  const traceData = JSON.parse(cTrace.out.stdout);
  assert.equal(traceData.summary.proven, 2, 'Both CA-LDG-001 (JUnit) and CA-LDG-002 (inherited manual) proven');

  // 6. Cold review handoff (--mode pr) + import-pr-verdict
  const cHandoff = capture();
  assert.equal(await main(['build-handoff', 'ENT-002', '--mode', 'pr', '--trace', tracePath, '--json', '--cwd', dir], cHandoff.io), 0);
  const handoffData = JSON.parse(cHandoff.out.stdout);
  // Commit delivery artifacts (handoff + aprovacao-plano + tarefas)
  sh(dir, 'add', 'docs/entregas/ENT-002-ledger-precision');
  sh(dir, 'commit', '-m', 'chore(ENT-002): handoff and plan approval');

  writeFileSync(handoffData.answer, 'VEREDITO: aprovado\n\n## O que foi conferido\n\nRevisao fria completa (Passada A seguranca/ADR e Passada B contratos/fluxos/provas) sem achados.\n\n## Achados\n');
  const cImport = capture();
  assert.equal(await main(['import-pr-verdict', 'ENT-002', '--json', '--cwd', dir], cImport.io), 0, cImport.out.stdout + cImport.out.stderr);
  assert.equal(JSON.parse(cImport.out.stdout).verdict, 'aprovado');

  // 7. Post-verdict qa-evidence append in ## Evidências preserves code verdict!
  assert.equal(await main(['qa-evidence', 'docs/qa/qa-ledger.md', '--ct', 'CT-LDG-002', '--result', 'aprovado', '--where', 'homolog', '--delivery', 'ENT-002', '--cwd', dir], capture().io), 0);
  sh(dir, 'add', 'docs/qa/qa-ledger.md');
  sh(dir, 'commit', '-m', 'docs(qa): record ENT-002 manual confirmation');
  // Re-run trace on current HEAD after qa-evidence (trace freshness stays strict)
  assert.equal(await main(['trace', '--spec', 'docs/specs/spec-ledger.md', '--qa', 'docs/qa/qa-ledger.md', '--delivery', 'ENT-002', '--out', tracePath, '--cwd', dir], capture().io), 0);

  // 8. Acceptance report passes with exit 0 (verdict holds over qa-evidence-only commit!)
  const cAcc = capture();
  assert.equal(await main(['acceptance-report', 'ENT-002', '--target', 'develop', '--trace', tracePath, '--qa', 'docs/qa/qa-ledger.md', '--json', '--cwd', dir], cAcc.io), 0, cAcc.out.stdout + cAcc.out.stderr);
  assert.equal(JSON.parse(cAcc.out.stdout).allowed, true);
  assert.ok(existsSync(join(dir, 'docs/entregas/ENT-002-ledger-precision/aceite.md')));

  // 9. Merge into develop + tag entrega/ENT-002 + reconcile-close --apply + state done
  sh(dir, 'add', 'docs/entregas/ENT-002-ledger-precision');
  sh(dir, 'commit', '-m', 'docs(ENT-002): verdict and acceptance report');
  sh(dir, 'checkout', '-q', 'develop');
  sh(dir, 'merge', '--no-ff', 'baco/ENT-002', '-m', 'merge(ENT-002): ledger precision');
  sh(dir, 'tag', 'entrega/ENT-002');

  const cRec = capture();
  assert.equal(await main(['reconcile-close', 'ENT-002', '--apply', '--no-cost', '--no-board', '--json', '--cwd', dir], cRec.io), 0, cRec.out.stdout + cRec.out.stderr);
  const catalogText = readFileSync(join(dir, 'docs/catalogo-de-specs.md'), 'utf8');
  assert.match(catalogText, /ENT-002/);
  assert.match(catalogText, /implementada/);

  assert.equal(await main(['state', 'set', 'ENT-002', '--stage', 'reconcile', '--status', 'done', '--task', 'T-001:merged', '--cwd', dir], capture().io), 0);
  assert.equal(await main(['state', 'render', 'ENT-002', '--cwd', dir], capture().io), 0);
  assert.equal(readState(dir, 'ENT-002').status, 'done');
});
