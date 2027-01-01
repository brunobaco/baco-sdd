import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo } from './helpers/tmprepo.mjs';
import { join } from 'node:path';
import { run, validTables } from '../skills/baco-sdd/scripts/core/commands/plan-summary.mjs';
import { reviewBudget } from '../skills/baco-sdd/scripts/core/lib/review-budget.mjs';
import { decide } from '../hooks/autonomy-guard.mjs';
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
