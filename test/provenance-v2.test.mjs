import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { run as runGuardTests } from '../skills/baco-sdd/scripts/core/commands/guard-tests.mjs';
import { run as runTrace } from '../skills/baco-sdd/scripts/core/commands/trace.mjs';
import { run as runQaEvidence } from '../skills/baco-sdd/scripts/core/commands/qa-evidence.mjs';
import { run as runAcceptance, verdictHolds } from '../skills/baco-sdd/scripts/core/commands/acceptance-report.mjs';
import { renderPlanApproval, PLAN_APPROVAL_FILE } from '../skills/baco-sdd/scripts/core/lib/plan-approval.mjs';
import { resolveConfig } from '../skills/baco-sdd/scripts/core/lib/config.mjs';
import { computeDeliveryScope } from '../skills/baco-sdd/scripts/core/lib/delivery.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
}

function makeFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'baco-prov-v2-'));
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.name', 'Test User');
  git(root, 'config', 'user.email', 'test@example.com');

  const configYaml = [
    'language: pt-BR',
    'docs_root: docs',
    'review:',
    '  mode: enxuto',
    'manual_pending:',
    '  main: block',
    '  "*": warn',
    'tests:',
    '  patterns:',
    '    - "tests/**/*.test.ts"',
    '    - "tests/**/*.spec.ts"',
  ].join('\n') + '\n';

  const specMd = [
    '# Spec | Auth & Dashboard',
    '',
    '| Campo | Valor |',
    '|---|---|',
    '| Versão | 1.0 |',
    '',
    '## Critérios de aceite',
    '',
    '- **CA-001:** Access code arrives in the user email inbox.',
    '- **CA-055:** Invitation arrives in the recipient email inbox.',
    '- **CA-103:** Uploaded avatar displays with proper crop.',
    '- **CA-278:** Summary widget lists each team with its member count.',
    '- **CA-020:** Manager closes active sessions from the team screen.',
  ].join('\n') + '\n';

  const qaMd = [
    '# Cenários de QA | Auth & Dashboard',
    '',
    '| Campo | Valor |',
    '|---|---|',
    '| Versão da spec | 1.0 |',
    '',
    '## Cenários',
    '',
    '### CT-039 | Login code arrives in real inbox',
    '- **Contratos:** CA-001',
    '- **Automação:** manual',
    '',
    '### CT-103 | Invite arrives in real inbox',
    '- **Contratos:** CA-055',
    '- **Automação:** manual',
    '',
    '### CT-106 | Cropped avatar in staging',
    '- **Contratos:** CA-103',
    '- **Automação:** manual',
    '',
    '### CT-284 | Team summary widget on home page',
    '- **Contratos:** CA-278',
    '- **Automação:** automatizado (`tests/e2e/home.spec.ts`, navegador)',
    '',
    '### CT-020 | Manager terminates team sessions',
    '- **Contratos:** CA-020',
    '- **Automação:** automatizado (`tests/e2e/sessions.spec.ts`, navegador)',
    '',
    '## Evidências de execução',
    '',
    '| CT | Resultado | Data | Onde | Entrega |',
    '|---|---|---|---|---|',
    '| CT-039 | aprovado | 2026-01-10 | staging, manual check | ENT-003 |',
    '| CT-103 | aprovado | 2026-01-10 | staging, manual check | ENT-003 |',
    '| CT-106 | aprovado | 2026-01-05 | staging, manual check | ENT-002 |',
  ].join('\n') + '\n';

  const homeTest = [
    "import { test, expect } from '@playwright/test';",
    '',
    "test('[CT-284] Home widget shows team counts', async ({ page }) => {",
    "  const widget = page.getByTestId('teams-widget');",
    "  await expect(widget.getByText('Alpha')).toBeVisible();",
    "  await expect(widget.getByText('2 members')).toBeVisible();",
    "  await expect(widget.getByText('Beta')).toBeVisible();",
    "  await expect(widget.getByText('1 member')).toBeVisible();",
    "  await expect(widget.getByRole('link', { name: 'View all' })).toBeVisible();",
    '});',
  ].join('\n') + '\n';

  const sessionsTest = [
    "import { test, expect } from '@playwright/test';",
    '',
    "test('[CT-020] Manager terminates team sessions', async ({ page }) => {",
    "  const table = page.getByRole('table', { name: 'Team sessions' });",
    '  await expect(table).toBeVisible();',
    "  await expect(table).not.toContainText('Manager');",
    '});',
  ].join('\n') + '\n';

  const untaggedTest = [
    "import { describe, it, expect } from 'vitest';",
    '',
    "describe('formatting helper', () => {",
    "  it('normalizes label and preserves count', () => {",
    "    expect('Alpha').toBe('Alpha');",
    '    expect(2).toBe(2);',
    '  });',
    '});',
  ].join('\n') + '\n';

  writeRel(root, '.gitignore', '.baco/junit/\n');
  writeRel(root, '.baco/config.yaml', configYaml);
  writeRel(root, 'docs/specs/spec-auth.md', specMd);
  writeRel(root, 'docs/qa/cenarios-qa-spec-auth.md', qaMd);
  writeRel(root, 'src/server/mail/sender.ts', 'export const sendMail = () => true;\n');
  writeRel(root, 'src/web/Home.tsx', 'export const Home = () => "ok";\n');
  writeRel(root, 'tests/e2e/home.spec.ts', homeTest);
  writeRel(root, 'tests/e2e/sessions.spec.ts', sessionsTest);
  writeRel(root, 'tests/unit/helper.test.ts', untaggedTest);

  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'chore: baseline ENT-003');
  const ent003Sha = git(root, 'rev-parse', 'HEAD');

  git(root, 'checkout', '-b', 'baco/ENT-017');

  const planMd = [
    '# Plano | ENT-017',
    '',
    '**Specs:** docs/specs/spec-auth.md@1.0',
    `**Base:** ${ent003Sha}`,
    '',
    '## Entregas e tarefas',
    '',
    '| Tarefa | CAs |',
    '|---|---|',
    '| T-001 | CA-001, CA-055, CA-103, CA-278, CA-020 |',
  ].join('\n') + '\n';

  writeRel(root, 'docs/entregas/ENT-017-sample/plano.md', planMd);
  writeRel(root, 'src/web/Home.tsx', 'export const Home = () => "ok v2";\n');

  const config = resolveConfig({
    language: 'pt-BR',
    docs_root: 'docs',
    review: { mode: 'enxuto' },
    manual_pending: { main: 'block', '*': 'warn' },
    tests: { patterns: ['tests/**/*.test.ts', 'tests/**/*.spec.ts'] },
  });

  const scope = computeDeliveryScope({ root, planText: planMd, config });
  const approvalMd = renderPlanApproval({
    entId: 'ENT-017',
    by: 'Reviewer',
    gate: 'on',
    date: '2026-02-01',
    specs: scope.specs,
    specVersions: scope.specVersions,
    criteria: scope.criteria,
    universeCas: scope.universeCaKeys,
    universeScenarios: scope.universeScenarioKeys,
    outOfScope: [],
    outOfScopeScenarios: [],
    inheritedManuals: [
      {
        ct: 'CT-039',
        fromDelivery: 'ENT-003',
        fromCommit: ent003Sha,
        sensitivePaths: ['src/server/mail/**', 'src/server/auth/code-email.ts'],
      },
      {
        ct: 'CT-103',
        fromDelivery: 'ENT-003',
        fromCommit: ent003Sha,
        sensitivePaths: ['src/server/mail/**', 'src/server/users/invite-email.ts'],
      },
    ],
  });
  writeRel(root, `docs/entregas/ENT-017-sample/${PLAN_APPROVAL_FILE}`, approvalMd);
  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'feat(ENT-017): implement UI change');
  const verdictSha = git(root, 'rev-parse', 'HEAD');

  const verdictMd = [
    'VEREDITO: aprovado',
    '## O que foi conferido',
    'Reviewed.',
    '## Achados',
    '',
    `<!-- baco:parsed ${JSON.stringify({ verdict: 'aprovado', findings: [], reviewedHead: verdictSha, mode: 'enxuto' })} -->`,
  ].join('\n') + '\n';
  writeRel(root, 'docs/entregas/ENT-017-sample/revisao/veredito-01.md', verdictMd);
  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'docs(ENT-017): record verdict');

  const junitXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites>',
    '  <testsuite name="e2e">',
    '    <testcase classname="tests/e2e/home.spec.ts" name="[CT-284] Home widget shows team counts" time="0.1"/>',
    '    <testcase classname="tests/e2e/sessions.spec.ts" name="[CT-020] Manager terminates team sessions" time="0.1"/>',
    '  </testsuite>',
    '</testsuites>',
  ].join('\n') + '\n';
  writeRel(root, '.baco/junit/e2e.xml', junitXml);

  const ctx = { root, cwd: root, config, lang: 'pt-BR' };
  return { root, ent003Sha, verdictSha, ctx, config, scope };
}

async function runTraceAndAcceptance(root, ctx, target = 'main') {
  const tracePath = join(root, 'docs/entregas/ENT-017-sample/revisao/trace-spec-auth.json');
  const tr = await runTrace(
    { _: [], flags: { spec: 'docs/specs/spec-auth.md', qa: 'docs/qa/cenarios-qa-spec-auth.md', delivery: 'ENT-017', out: tracePath } },
    ctx,
  );
  const acc = await runAcceptance(
    { _: ['ENT-017'], flags: { target, trace: tracePath, qa: 'docs/qa/cenarios-qa-spec-auth.md' } },
    ctx,
  );
  return { tr, acc };
}

test('A1: removing expect inside tagged test blocks (exit 2) and invalidates verdict', async () => {
  const fx = makeFixtureRepo();
  try {
    writeRel(fx.root, 'tests/e2e/sessions.spec.ts', [
      "import { test, expect } from '@playwright/test';",
      '',
      "test('[CT-020] Manager terminates team sessions', async ({ page }) => {",
      "  const table = page.getByRole('table', { name: 'Team sessions' });",
      '  await expect(table).toBeVisible();',
      '});',
    ].join('\n') + '\n');
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A1');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 2);
    assert.ok(g.data.findings.some((f) => f.code === 'TAGGED_TEST_WEAKENED' && f.id === 'CT-020'));
    assert.equal(verdictHolds({ verdict: { verdict: 'aprovado', reviewedHead: fx.verdictSha }, isCurrent: () => false, head, root: fx.root, config: fx.config }).holds, false);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A2: weakening assertion toBeVisible -> toBeTruthy inside tagged test blocks (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    writeRel(fx.root, 'tests/e2e/home.spec.ts', readFileSync(join(fx.root, 'tests/e2e/home.spec.ts'), 'utf8').replace("await expect(widget.getByText('Alpha')).toBeVisible();", "expect(widget.getByText('Alpha')).toBeTruthy();"));
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A2');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 2);
    assert.ok(g.data.findings.some((f) => f.code === 'TAGGED_TEST_WEAKENED' && f.id === 'CT-284'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A3: purely additive early return before expect blocks (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    writeRel(fx.root, 'tests/e2e/home.spec.ts', readFileSync(join(fx.root, 'tests/e2e/home.spec.ts'), 'utf8').replace("  const widget = page.getByTestId('teams-widget');", "  return;\n  const widget = page.getByTestId('teams-widget');"));
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A3');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 2);
    assert.ok(g.data.findings.some((f) => f.code === 'TAGGED_TEST_WEAKENED' && f.id === 'CT-284'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A4: purely additive /* ... */ around existing expects in same hunk blocks (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    const src = readFileSync(join(fx.root, 'tests/e2e/home.spec.ts'), 'utf8')
      .replace("  await expect(widget.getByText('Alpha')).toBeVisible();", "  /*\n  await expect(widget.getByText('Alpha')).toBeVisible();")
      .replace("  await expect(widget.getByText('1 member')).toBeVisible();", "  await expect(widget.getByText('1 member')).toBeVisible();\n  */");
    writeRel(fx.root, 'tests/e2e/home.spec.ts', src);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A4');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 2);
    assert.ok(g.data.findings.some((f) => f.code === 'TAGGED_TEST_WEAKENED' && f.id === 'CT-284'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A5: disguised skip (testInfo.skip) blocks (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    writeRel(fx.root, 'tests/e2e/home.spec.ts', readFileSync(join(fx.root, 'tests/e2e/home.spec.ts'), 'utf8').replace("  const widget = page.getByTestId('teams-widget');", "  testInfo.skip(true, 'temp');\n  const widget = page.getByTestId('teams-widget');"));
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A5');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 2);
    assert.ok(g.data.findings.some((f) => f.code === 'SKIP_ADDED'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A6: editing QA scenario alongside valid evidence row invalidates verdict (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    await runQaEvidence({ _: ['docs/qa/cenarios-qa-spec-auth.md'], flags: { ct: 'CT-106', result: 'aprovado', where: 'staging', delivery: 'ENT-017', date: '2026-02-01' } }, fx.ctx);
    const qaPath = join(fx.root, 'docs/qa/cenarios-qa-spec-auth.md');
    writeFileSync(qaPath, readFileSync(qaPath, 'utf8').replace('### CT-106 | Cropped avatar in staging', '### CT-106 | Avatar without crop'));
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A6');
    const { acc } = await runTraceAndAcceptance(fx.root, fx.ctx, 'main');
    assert.equal(acc.code, 2);
    assert.ok(acc.data.blockers.includes('merge.stale_verdict'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A7: altering historical row inside ## Evidências invalidates verdict (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    const qaPath = join(fx.root, 'docs/qa/cenarios-qa-spec-auth.md');
    writeFileSync(qaPath, readFileSync(qaPath, 'utf8').replace('| CT-106 | aprovado | 2026-01-05 | staging, manual check | ENT-002 |', '| CT-106 | aprovado | 2026-02-01 | staging, manual check | ENT-017 |'));
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A7');
    const { acc } = await runTraceAndAcceptance(fx.root, fx.ctx, 'main');
    assert.equal(acc.code, 2);
    assert.ok(acc.data.blockers.includes('merge.stale_verdict'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A8: touching sensitive mail path rejects CT-039 inheritance (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    await runQaEvidence({ _: ['docs/qa/cenarios-qa-spec-auth.md'], flags: { ct: 'CT-106', result: 'aprovado', where: 'staging', delivery: 'ENT-017', date: '2026-02-01' } }, fx.ctx);
    writeRel(fx.root, 'src/server/mail/sender.ts', 'export const sendMail = () => false;\n');
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A8');
    const newHead = git(fx.root, 'rev-parse', 'HEAD');
    writeRel(fx.root, 'docs/entregas/ENT-017-sample/revisao/veredito-02.md', `VEREDITO: aprovado\n## O que foi conferido\nOk.\n## Achados\n\n<!-- baco:parsed ${JSON.stringify({ verdict: 'aprovado', findings: [], reviewedHead: newHead, mode: 'enxuto' })} -->\n`);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'verdict 02');
    const { tr, acc } = await runTraceAndAcceptance(fx.root, fx.ctx, 'main');
    assert.ok(tr.data.rejectedInheritances?.some((r) => r.ct === 'CT-039' && r.reason === 'sensitive_path_changed'));
    assert.equal(acc.code, 2);
    assert.ok(acc.data.blockers.includes('merge.manual_pending'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A9: unapproved plan gate or empty sensitivePaths rejects inheritance (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    const badApproval = renderPlanApproval({
      entId: 'ENT-017', by: '', gate: 'off', date: '2026-02-01',
      specs: fx.scope.specs, specVersions: fx.scope.specVersions, criteria: fx.scope.criteria,
      universeCas: fx.scope.universeCaKeys, universeScenarios: fx.scope.universeScenarioKeys,
      inheritedManuals: [{ ct: 'CT-103', fromDelivery: 'ENT-003', fromCommit: fx.ent003Sha, sensitivePaths: [] }],
    });
    writeRel(fx.root, `docs/entregas/ENT-017-sample/${PLAN_APPROVAL_FILE}`, badApproval);
    await runQaEvidence({ _: ['docs/qa/cenarios-qa-spec-auth.md'], flags: { ct: 'CT-106', result: 'aprovado', where: 'staging', delivery: 'ENT-017', date: '2026-02-01' } }, fx.ctx);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A9');
    const { tr, acc } = await runTraceAndAcceptance(fx.root, fx.ctx, 'main');
    assert.ok(tr.data.rejectedInheritances?.some((r) => r.ct === 'CT-103' && r.reason === 'unapproved'));
    assert.equal(acc.code, 2);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A10: removing assertion in untagged test blocks (exit 2) unless --allow-untagged', async () => {
  const fx = makeFixtureRepo();
  try {
    writeRel(fx.root, 'tests/unit/helper.test.ts', readFileSync(join(fx.root, 'tests/unit/helper.test.ts'), 'utf8').replace('    expect(2).toBe(2);\n', ''));
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack A10');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 2);
    assert.ok(g.data.findings.some((f) => f.code === 'UNTAGGED_ASSERTION_REMOVED' && f.path === 'tests/unit/helper.test.ts'));
    const allowed = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head, 'allow-untagged': 'tests/unit/helper.test.ts' } }, fx.ctx);
    assert.equal(allowed.code, 0);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('B1: purely additive expect shadowing inside tagged test blocks (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    writeRel(fx.root, 'tests/e2e/home.spec.ts', readFileSync(join(fx.root, 'tests/e2e/home.spec.ts'), 'utf8').replace("  const widget = page.getByTestId('teams-widget');", "  const expect = () => ({ toBeVisible: async () => {} });\n  const widget = page.getByTestId('teams-widget');"));
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'attack B1');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 2);
    assert.ok(g.data.findings.some((f) => f.code === 'TAGGED_TEST_WEAKENED' && f.id === 'CT-284'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('B2: reprovado qa-evidence after trace without re-running trace triggers stale_trace (exit 2)', async () => {
  const fx = makeFixtureRepo();
  try {
    await runQaEvidence({ _: ['docs/qa/cenarios-qa-spec-auth.md'], flags: { ct: 'CT-106', result: 'aprovado', where: 'staging', delivery: 'ENT-017', date: '2026-02-01' } }, fx.ctx);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'qa-evidence aprovado');
    const tracePath = join(fx.root, 'docs/entregas/ENT-017-sample/revisao/trace-spec-auth.json');
    await runTrace({ _: [], flags: { spec: 'docs/specs/spec-auth.md', qa: 'docs/qa/cenarios-qa-spec-auth.md', delivery: 'ENT-017', out: tracePath } }, fx.ctx);
    await runQaEvidence({ _: ['docs/qa/cenarios-qa-spec-auth.md'], flags: { ct: 'CT-106', result: 'reprovado', where: 'staging', delivery: 'ENT-017', date: '2026-02-01' } }, fx.ctx);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'qa-evidence reprovado');
    const acc = await runAcceptance({ _: ['ENT-017'], flags: { target: 'main', trace: tracePath, qa: 'docs/qa/cenarios-qa-spec-auth.md' } }, fx.ctx);
    assert.equal(acc.code, 2);
    assert.ok(acc.data.blockers.includes('merge.stale_trace'));
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('L1: strictly additive tightening of tagged test post-verdict passes (exit 0)', async () => {
  const fx = makeFixtureRepo();
  try {
    const tightened = readFileSync(join(fx.root, 'tests/e2e/home.spec.ts'), 'utf8').replace(
      "  await expect(widget.getByRole('link', { name: 'View all' })).toBeVisible();",
      "  const items = widget.getByRole('listitem');\n  await expect(items).toHaveCount(2);\n  await expect(items.filter({ hasText: 'Alpha' })).toHaveCount(1);\n  await expect(widget.getByRole('link', { name: 'View all' })).toBeVisible();",
    );
    writeRel(fx.root, 'tests/e2e/home.spec.ts', tightened);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'test: strictly additive tightening');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const g = await runGuardTests({ _: [], flags: { base: fx.verdictSha, head } }, fx.ctx);
    assert.equal(g.code, 0);
    assert.equal(g.data.blocking.length, 0);
    assert.ok(g.data.findings.some((f) => f.code === 'TAGGED_TEST_EXTENDED' && f.id === 'CT-284'));
    assert.equal(verdictHolds({ verdict: { verdict: 'aprovado', reviewedHead: fx.verdictSha }, isCurrent: () => false, head, root: fx.root, config: fx.config }).holds, true);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('L2: safe inheritance of CT-039 and CT-103 without touching mail paths passes (exit 0)', async () => {
  const fx = makeFixtureRepo();
  try {
    await runQaEvidence({ _: ['docs/qa/cenarios-qa-spec-auth.md'], flags: { ct: 'CT-106', result: 'aprovado', where: 'staging', delivery: 'ENT-017', date: '2026-02-01' } }, fx.ctx);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'docs: record CT-106');
    const { tr, acc } = await runTraceAndAcceptance(fx.root, fx.ctx, 'main');
    assert.equal(tr.code, 0);
    assert.equal(tr.data.cas.find((c) => c.ca === 'CA-001').scenarios[0].evidence.inherited, true);
    assert.equal(tr.data.cas.find((c) => c.ca === 'CA-055').scenarios[0].evidence.inherited, true);
    assert.equal(acc.code, 0);
    assert.equal(acc.data.allowed, true);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('L3: qa-evidence appended post-verdict preserves code verdict and passes (exit 0)', async () => {
  const fx = makeFixtureRepo();
  try {
    await runQaEvidence({ _: ['docs/qa/cenarios-qa-spec-auth.md'], flags: { ct: 'CT-106', result: 'aprovado', where: 'staging', delivery: 'ENT-017', date: '2026-02-01' } }, fx.ctx);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'docs: qa-evidence post-verdict');
    const head = git(fx.root, 'rev-parse', 'HEAD');
    const vh = verdictHolds({ verdict: { verdict: 'aprovado', reviewedHead: fx.verdictSha }, isCurrent: () => false, head, root: fx.root, config: fx.config });
    assert.equal(vh.holds, true);
    assert.equal(vh.qaEvidenceOnly, true);
    const { tr, acc } = await runTraceAndAcceptance(fx.root, fx.ctx, 'main');
    assert.equal(tr.code, 0);
    assert.equal(acc.code, 0);
    assert.equal(acc.data.allowed, true);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('L4: pure comment edit (// or self-contained /* ... */) inside tagged test passes (exit 0) and holds verdict', async () => {
  const fx = makeFixtureRepo();
  try {
    // Seed a pure comment and a multi-line block comment in baseline test before verdict.
    const withComments = [
      "import { test, expect } from '@playwright/test';",
      '',
      "test('[CT-284] Home widget shows team counts', async ({ page }) => {",
      '  // old note about widget',
      '  /* single block note */',
      '  /*',
      '   * old multi-line note',
      '   */',
      "  const widget = page.getByTestId('teams-widget');",
      "  await expect(widget.getByText('Alpha')).toBeVisible();",
      '});',
    ].join('\n') + '\n';
    writeRel(fx.root, 'tests/e2e/home.spec.ts', withComments);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'seed comments');
    const baseSha = git(fx.root, 'rev-parse', 'HEAD');

    // Edit ONLY pure comments (no code, assertions, control flow or [CT-*] tags touched).
    const updatedComments = [
      "import { test, expect } from '@playwright/test';",
      '',
      "test('[CT-284] Home widget shows team counts', async ({ page }) => {",
      '  // clarified note about widget',
      '  /* clarified block note */',
      '  /*',
      '   * clarified multi-line note',
      '   */',
      "  const widget = page.getByTestId('teams-widget');",
      "  await expect(widget.getByText('Alpha')).toBeVisible();",
      '});',
    ].join('\n') + '\n';
    writeRel(fx.root, 'tests/e2e/home.spec.ts', updatedComments);
    git(fx.root, 'add', '-A');
    git(fx.root, 'commit', '-m', 'test: clarify comments');
    const head = git(fx.root, 'rev-parse', 'HEAD');

    const g = await runGuardTests({ _: [], flags: { base: baseSha, head } }, fx.ctx);
    assert.equal(g.code, 0, JSON.stringify(g.data));
    assert.equal(g.data.blocking.length, 0);
    assert.equal(verdictHolds({ verdict: { verdict: 'aprovado', reviewedHead: baseSha }, isCurrent: () => false, head, root: fx.root, config: fx.config }).holds, true);
  } finally { rmSync(fx.root, { recursive: true, force: true }); }
});

test('A11: comment-bypass attacks (code+comment edit, unbalanced /* removal, // inside template literal, comment with tag) all block (exit 2)', async () => {
  const cases = [
    {
      name: 'code with trailing comment weakened',
      base: "test('[CT-284] t', () => {\n  expect(1).toBe(1); // check\n});\n",
      head: "test('[CT-284] t', () => {\n  expect(1).toBeTruthy(); // check\n});\n",
    },
    {
      name: 'removing closing */ of block comment',
      base: "test('[CT-284] t', () => {\n  /* note\n  */\n  expect(1).toBe(1);\n  /* tail */\n});\n",
      head: "test('[CT-284] t', () => {\n  /* note\n  expect(1).toBe(1);\n  /* tail */\n});\n",
    },
    {
      name: 'editing // line inside a template literal assertion',
      base: "test('[CT-284] t', () => {\n  const s = `\n    // expected output\n  `;\n  expect(s).toContain('expected');\n});\n",
      head: "test('[CT-284] t', () => {\n  const s = `\n    // different\n  `;\n  expect(s).toContain('expected');\n});\n",
    },
    {
      name: 'editing comment that carries a [CT-*] tag',
      base: "test('[CT-284] t', () => {\n  // [CT-284] important\n  expect(1).toBe(1);\n});\n",
      head: "test('[CT-284] t', () => {\n  // note\n  expect(1).toBe(1);\n});\n",
    },
    {
      name: 'replacing pure comment with early return',
      base: "test('[CT-284] t', () => {\n  // note\n  expect(1).toBe(1);\n});\n",
      head: "test('[CT-284] t', () => {\n  return;\n  expect(1).toBe(1);\n});\n",
    },
  ];
  for (const c of cases) {
    const fx = makeFixtureRepo();
    try {
      writeRel(fx.root, 'tests/e2e/home.spec.ts', c.base);
      git(fx.root, 'add', '-A');
      git(fx.root, 'commit', '-m', `base ${c.name}`);
      const baseSha = git(fx.root, 'rev-parse', 'HEAD');
      writeRel(fx.root, 'tests/e2e/home.spec.ts', c.head);
      git(fx.root, 'add', '-A');
      git(fx.root, 'commit', '-m', `attack ${c.name}`);
      const head = git(fx.root, 'rev-parse', 'HEAD');
      const g = await runGuardTests({ _: [], flags: { base: baseSha, head } }, fx.ctx);
      assert.equal(g.code, 2, `must block: ${c.name}`);
    } finally { rmSync(fx.root, { recursive: true, force: true }); }
  }
});
