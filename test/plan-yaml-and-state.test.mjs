import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { parseYamlBlock, extractPlanYaml, validatePlanYaml, resolveTrackPolicy, readPlanYamlHeader } from '../skills/baco-sdd/scripts/core/lib/plan-yaml.mjs';
import { readPlanHeader, readPlanScope, isPortraitEra } from '../skills/baco-sdd/scripts/core/lib/delivery.mjs';
import { parsePlanTasks } from '../skills/baco-sdd/scripts/core/commands/publish-tasks.mjs';
import { readPlanApproval } from '../skills/baco-sdd/scripts/core/lib/plan-approval.mjs';
import { planScopeBlockers } from '../skills/baco-sdd/scripts/core/commands/acceptance-report.mjs';
import { readState, renderResumeSummary } from '../skills/baco-sdd/scripts/core/lib/state.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};

const SPEC = `# Spec Orders

| Campo | Valor |
|---|---|
| Código | ORD |
| Versão | 1.0 |

## Histórico

| Versão | Data | Alteração |
|---|---|---|
| 1.0 | 2026-01-01 | initial |

## Critérios de aceite

- **CA-001 | Create order:** creates an order.
- **CA-002 | Cancel order:** cancels an order.
`;

const PLAN_V2 = (baseSha, { track = 'padrao', inherited = '' } = {}) => `# Plano | ENT-001

\`\`\`yaml baco-plan
schema_version: 2
delivery: ENT-001
slug: orders-core
track: ${track}
base: ${baseSha}
specs:
  - path: docs/specs/spec-orders.md
    version: "1.0"
out_of_scope:
  cas: [CA-002]
  scenarios: []${inherited}
guard_allow:
  ids: [CA-001]
  untagged: [tests/helper.test.mjs]
tasks:
  - id: T-001
    title: Implement create order
    part: backend
    risk: padrao
    lane: A
    depends_on: []
    cas: [CA-001]
    files: [src/orders.mjs]
\`\`\`

## Notas

Short human summary.
`;

test('parseYamlBlock parses nested maps, block lists of maps, and inline structures', () => {
  const obj = parseYamlBlock(`
schema_version: 2
delivery: ENT-001
specs:
  - path: docs/specs/a.md
    version: "1.0"
  - path: docs/specs/b.md
    version: "2.1"
tasks:
  - id: T-001
    cas: [CA-001, CA-002]
    implementer: { harness: codex, model: gpt-test, effort: high }
    human_stop: false
`);
  assert.equal(obj.schema_version, 2);
  assert.equal(obj.specs.length, 2);
  assert.equal(obj.specs[1].version, '2.1');
  assert.deepEqual(obj.tasks[0].cas, ['CA-001', 'CA-002']);
  assert.deepEqual(obj.tasks[0].implementer, { harness: 'codex', model: 'gpt-test', effort: 'high' });
  assert.equal(obj.tasks[0].human_stop, false);
  assert.throws(() => parseYamlBlock('\tbad: 1'), /Tab indentation/);
});

test('resolveTrackPolicy auto-promotes tracks and enforces 1 pass in direta/padrao vs 2 in critica', () => {
  const basePlan = {
    schema_version: 2,
    delivery: 'ENT-005',
    track: 'direta',
    base: '1234567',
    specs: [{ path: 'docs/specs/a.md', version: '1.0' }],
    tasks: [{ id: 'T-001', risk: 'padrao', files: ['src/ui.js'] }],
  };
  const pDirect = resolveTrackPolicy(basePlan);
  assert.equal(pDirect.effective, 'direta');
  assert.equal(pDirect.reviewPasses, 1);
  assert.equal(pDirect.acceptanceValidator, 'off');
  assert.equal(pDirect.taskReviewer, 'off');

  const pPadrao = resolveTrackPolicy({
    ...basePlan,
    specs: [{ path: 'docs/specs/a.md', version: '1.0' }, { path: 'docs/specs/b.md', version: '1.0' }],
  });
  assert.equal(pPadrao.required, 'padrao');
  assert.equal(pPadrao.effective, 'padrao');
  assert.equal(pPadrao.promoted, true);
  assert.equal(pPadrao.reviewPasses, 1);
  assert.equal(pPadrao.acceptanceValidator, 'delta');

  const pCritRisk = resolveTrackPolicy({
    ...basePlan,
    tasks: [{ id: 'T-001', risk: 'arriscada', files: ['src/auth.js'] }],
  });
  assert.equal(pCritRisk.required, 'critica');
  assert.equal(pCritRisk.reviewPasses, 2);
  assert.equal(pCritRisk.acceptanceValidator, 'full');
  assert.ok(pCritRisk.triggers.includes('risk:arriscada'));

  const pCritFullPath = resolveTrackPolicy(
    { ...basePlan, tasks: [{ id: 'T-001', risk: 'padrao', files: ['db/migrations/001.sql'] }] },
    { tests: { full_paths: ['**/migrations/**'] } },
  );
  assert.equal(pCritFullPath.required, 'critica');
  assert.ok(pCritFullPath.triggers.includes('tests:full_paths'));

  const badValidation = validatePlanYaml({ ...basePlan, delivery: 'ENT-001', track: 'direta' });
  assert.equal(badValidation.ok, false);
  assert.ok(badValidation.errors.some((e) => e.includes('below required "critica"')));

  const okWithOverride = validatePlanYaml({ ...basePlan, delivery: 'ENT-001', track: 'direta', track_override_reason: 'approved drill' });
  assert.equal(okWithOverride.ok, true);

  // touches_focus_always only promotes to critica when product/migration/config files are touched, never test-only deliveries.
  const testOnlyFocus = resolveTrackPolicy({
    ...basePlan,
    triggers: { touches_focus_always: true },
    tasks: [
      { id: 'T-001', part: 'teste', risk: 'mecanica', files: ['tests/e2e/auth.spec.ts'], tests: ['tests/e2e/auth.spec.ts'] },
      { id: 'T-002', part: 'teste', risk: 'mecanica', files: [], tests: ['tests/unit/session.test.ts'] },
    ],
  });
  assert.equal(testOnlyFocus.required, 'direta');
  assert.equal(testOnlyFocus.effective, 'direta');
  assert.equal(testOnlyFocus.triggers.includes('focus:always'), false);

  const productFocus = resolveTrackPolicy({
    ...basePlan,
    triggers: { touches_focus_always: true },
    tasks: [{ id: 'T-001', part: 'backend', risk: 'padrao', files: ['src/auth/session.ts'] }],
  });
  assert.equal(productFocus.required, 'critica');
  assert.equal(productFocus.effective, 'critica');
  assert.ok(productFocus.triggers.includes('focus:always'));
});

test('v2 YAML plano.md integrates with readPlanHeader, readPlanScope, parsePlanTasks, approve-plan and planScopeBlockers', async () => {
  const dir = await makeRepo({ 'docs/specs/spec-orders.md': SPEC });
  const baseSha = commit(dir, { 'src/orders.mjs': 'export const ok = true;\n' }, 'base');
  const inherited = `
inherited_manuals:
  - ct: CT-010
    from_delivery: ENT-000
    from_commit: ${baseSha}
    sensitive_paths:
      - src/email/**`;
  const planText = PLAN_V2(baseSha, { track: 'critica', inherited });
  commit(dir, { 'docs/entregas/ENT-001-orders/plano.md': planText }, 'add plan');

  const hdr = readPlanHeader(planText);
  assert.equal(hdr.schemaVersion, 2);
  assert.equal(hdr.track, 'critica');
  assert.equal(hdr.baseRef, baseSha);
  assert.deepEqual(hdr.specs, [{ path: 'docs/specs/spec-orders.md', version: '1.0' }]);
  assert.equal(isPortraitEra({ planText }), true);

  const scope = readPlanScope(planText);
  assert.deepEqual([...scope.coveredByTask], ['CA-001']);
  assert.deepEqual([...scope.outOfScope], ['CA-002']);

  const parsedTasks = parsePlanTasks(planText);
  assert.equal(parsedTasks.tasks.length, 1);
  assert.equal(parsedTasks.tasks[0].id, 'T-001');
  assert.equal(parsedTasks.tasks[0].cas, 'CA-001');

  const c = capture();
  assert.equal(await main(['approve-plan', 'ENT-001', '--by', 'Alice', '--json', '--cwd', dir], c.io), 0);
  const approval = readPlanApproval(join(dir, 'docs/entregas/ENT-001-orders'));
  assert.equal(approval.inheritedManuals.length, 1);
  assert.equal(approval.inheritedManuals[0].ct, 'CT-010');
  assert.deepEqual(approval.guardAllow, { ids: ['CA-001'], untagged: ['tests/helper.test.mjs'] });

  const trace = { cas: [{ ca: 'CA-001', status: 'proven', scenarios: [] }, { ca: 'CA-002', status: 'out_of_scope', scenarios: [] }], otherScenarios: [] };
  const okCheck = planScopeBlockers({ root: dir, planText, config: {}, trace, approval });
  assert.deepEqual(okCheck.blockers, []);

  // Tampering inherited_manuals after approval triggers human gate blocker
  const tamperedPlan = PLAN_V2(baseSha, { track: 'critica', inherited: '' });
  const tamperedCheck = planScopeBlockers({ root: dir, planText: tamperedPlan, config: {}, trace, approval });
  assert.ok(tamperedCheck.blockers.includes('merge.plan_inherited_manuals_changed'));
});

test('baco state init|show|set|render manages .baco/state/<ENT>.json and renders progresso.md + compact resume', async () => {
  const dir = await makeRepo({ 'docs/entregas/ENT-002-demo/plano.md': '# Plano\n' });
  const c1 = capture();
  assert.equal(await main(['state', 'init', 'ENT-002', '--track', 'padrao', '--stage', 'plan', '--status', 'running', '--base', 'abcdef1234567', '--json', '--cwd', dir], c1.io), 0);
  const st = readState(dir, 'ENT-002');
  assert.equal(st.schema_version, 2);
  assert.equal(st.track, 'padrao');
  assert.equal(st.stage, 'plan');

  const c2 = capture();
  assert.equal(await main(['state', 'set', 'ENT-002', '--stage', 'execute', '--task', 'T-001:merged', '--task', 'T-002:in_progress', '--conductor', 'codex:sess-42', '--json', '--cwd', dir], c2.io), 0);
  const st2 = JSON.parse(c2.out.stdout);
  assert.equal(st2.stage, 'execute');
  assert.equal(st2.tasks['T-001'].status, 'merged');
  assert.equal(st2.conductor.harness, 'codex');
  assert.equal(st2.conductor.session_id, 'sess-42');

  const c3 = capture();
  assert.equal(await main(['state', 'show', 'ENT-002', '--resume', '--cwd', dir], c3.io), 0);
  assert.ok(Buffer.byteLength(c3.out.stdout, 'utf8') <= 1500);
  assert.match(c3.out.stdout, /ENT-002/);
  assert.match(c3.out.stdout, /1\/2 concluídas/);

  const c4 = capture();
  assert.equal(await main(['state', 'render', 'ENT-002', '--cwd', dir], c4.io), 0);
  const progressFile = join(dir, 'docs/entregas/ENT-002-demo/progresso.md');
  assert.ok(existsSync(progressFile));
  const rendered = readFileSync(progressFile, 'utf8');
  assert.match(rendered, /<!-- baco:generated-from-state -->/);
  assert.match(rendered, /\| T-001 \|/);
  assert.match(rendered, /codex:sess-42/);
  assert.ok(renderResumeSummary(st2).length <= 1500);
});
