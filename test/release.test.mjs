import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo } from './helpers/tmprepo.mjs';
import { join } from 'node:path';
import { run, validTables } from '../skills/baco-sdd/scripts/core/commands/plan-summary.mjs';
import { parsePlanTasks } from '../skills/baco-sdd/scripts/core/commands/publish-tasks.mjs';
import { reviewBudget } from '../skills/baco-sdd/scripts/core/lib/review-budget.mjs';
import { decide } from '../hooks/autonomy-guard.mjs';
import { externalHooks } from '../skills/baco-sdd/scripts/core/lib/external-hooks.mjs';
import { run as freshness } from '../skills/baco-sdd/scripts/core/commands/plan-freshness.mjs';
import { loadConfig } from '../skills/baco-sdd/scripts/core/lib/config.mjs';
import { readHookInput } from '../hooks/host.mjs';

const dir = 'docs/entregas/ENT-002-demo';
const plan = `\`\`\`yaml baco-plan
schema_version: 2
delivery: ENT-002
base: "abcdef0"
track: padrao
specs:
  - path: docs/specs/spec-demo.md
    version: "1"
roles:
  conductor: codex/gpt-6@high
  planner: codex/gpt-6@medium
  final_reviewer: codex/gpt-6@high
  acceptance_validator: codex/gpt-6@high
  reconciler: codex/gpt-6@medium
  task_reviewer: codex/gpt-6@medium
tasks:
  - id: T-001
    title: Buscar
    part: backend
    risk: padrao
    harness: "antigravity: gemini-4-high, alto"
    cas: [CA-001]
\`\`\``;

test('approval requires the generated task and delivery role tables on all hosts', async t => {
  const root = await makeRepo({ '.baco/config.yaml': 'schema_version: 2', [dir + '/plano.md']: plan }, t);
  const r = await run({ _: ['ENT-002'], flags: {} }, { root, config: {} });
  assert.equal(r.code, 0, JSON.stringify(r.data));
  assert.ok(validTables(r.data.text));
  assert.ok(!validTables(r.data.text.replaceAll('gpt-6', 'alias')));
  for (const host of ['claude', 'antigravity', 'codex']) {
    const input = readHookInput({ cwd: root, hook_event_name: 'Stop', hookEventName: 'Stop',
      last_assistant_message: 'Você aprova o plano da ENT-002?' }, ['--host', host]);
    assert.equal(decide(input).stop?.block, true);
    input.raw.last_assistant_message += '\n' + r.data.text;
    assert.ok(!decide(input)?.stop?.block);
  }
});

test('renumbering a correction cannot renew review rounds for either original task', async t => {
  const root = await makeRepo({
    'tarefas/INT-001.md': '| Origem | T-001, T-002 |',
    'tarefas/CI-02.md': '| Origem | T-002 |',
    'revisao/T-002-revisao-02.md': 'x', 'revisao/INT-001-revisao-01.md': 'x',
  }, t);
  const b = reviewBudget({ config: {} }, join(root, '.'), 'CI-02');
  assert.equal(b.used, b.max);
  const cfg = { review: { task_rounds: { standard: 3, mechanical: 2, risky: 4 } } };
  const pa = { classOf: x => x || 'risky', taskRow: s => s.includes('Origem') ? 'mechanical' : 'risky',
    agentRows: () => [], maxReviews: (_, config, risk) => config.review.task_rounds[risk] };
  const own = reviewBudget({ config: cfg, adapters: { ops: { planAgents: pa } } }, root, 'FIX-01', root, '| Origem | T-001 |');
  assert.equal(own.max - own.used, 2);
});

test('the configured builder in the summary is the one published with the task', async t => {
  const md = plan.replace(/    harness: .+\n/, '');
  const root = await makeRepo({ [dir + '/plano.md']: md,
    '.baco/config.yaml': 'harnesses:\n  codex:\n    implementers: true\nroles:\n  implementer: codex/gpt-6@high\n' }, t);
  const config = loadConfig(root);
  const { roles } = config;
  const r = await run({ _: ['ENT-002'] }, { root, config });
  assert.match(r.data.text, /codex gpt-6 (?:high|alto)/);
  assert.match(parsePlanTasks(md, roles).tasks[0].harness, /^codex: gpt-6, (?:high|alto)$/);
});

test('abandoned corrections on the same pair consume the original budget', async t => {
  const log = id => JSON.stringify({ ent: 'ENT-002', correction: id, origins: ['T-001', 'T-002'], mode: 'implementer' });
  const root = await makeRepo({
    '.baco/logs/harness-run/a.json': log('INT-001'), '.baco/logs/harness-run/b.json': log('INT-001'),
    '.baco/logs/harness-run/c.json': log('INT-002'), [dir + '/tarefas/INT-003.md']: '| Origem | T-002 |',
  }, t);
  const budget = reviewBudget({ config: {}, root }, join(root, dir), 'INT-003');
  assert.equal(budget.used, 3);
});

test('required visual plans need exact links and both previews for each screen', async t => {
  const visual = plan.replace('part: backend', 'part: frontend\n    screens: [TEL-001]');
  const proof = 'screens:\n  - id: TEL-001\n    sheet: ux-demo.md\n    prototype: https://example.org/p/1\n    desktop: https://example.org/d/1\n    mobile: https://example.org/m/1\n';
  for (const complete of [false, true]) {
    const root = await makeRepo({ [dir + '/plano.md']: visual.replace('tasks:', (complete ? proof : '') + 'tasks:'),
      'docs/ux/ux-demo.md': 'docs/specs/spec-demo.md@1 TEL-001' }, t);
    const result = await run({ _: ['ENT-002'] }, { root, config: { ux: { mode: 'required' } } });
    assert.equal(result.code, complete ? 0 : 2);
  }
});

test('managed PreToolUse remains visible despite a disabled local preference', async t => {
  const root = await makeRepo({
    'settings.json': JSON.stringify({ enabledPlugins: { 'helper@synced': false } }),
    'plugins/synced/demo/manifest.json': JSON.stringify({ plugins: [{ name: 'helper', installationPreference: 'required' }] }),
    'plugins/synced/demo/helper~g1/hooks/hooks.json': JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'check' }] }] } }),
  }, t);
  assert.equal(externalHooks(root, root), true);
});

test('planning catches a criterion excluded despite an existing tagged test', async t => {
  const root = await makeRepo({
    [dir + '/plano.md']: plan.replace('roles:', 'out_of_scope:\n  cas: [CA-002]\nroles:'),
    'docs/specs/spec-demo.md': '# Demo\n\n| Campo | Valor |\n|---|---|\n| Versão | 1 |\n\n## Critérios de aceite\n- **CA-002 | Item:** exemplo.',
    'src/demo.test.mjs': "test('[CA-002] old behavior', () => {});",
  }, t);
  const r = await freshness({ _: ['ENT-002'] }, { root, cwd: root, config: loadConfig(root) });
  assert.deepEqual(r.data.taggedOutside, ['CA-002']);
});
