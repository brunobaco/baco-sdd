import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { loadConfig, parseYamlSubset, githubProject, reviewMode } from '../skills/baco-sdd/scripts/core/lib/config.mjs';
import { serializeConfigYaml } from '../skills/baco-sdd/scripts/core/commands/migrate-config.mjs';
import { isExtensionEnabled } from '../skills/baco-sdd/scripts/core/lib/extensions.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};

test('baco init creates v2 config.yaml, updates .gitignore and catalog, and refuses overwrite without --force', async () => {
  const dir = await makeRepo({
    'package.json': JSON.stringify({
      name: 'demo-app',
      scripts: { test: 'vitest run', 'test:e2e': 'playwright test' },
      devDependencies: { vitest: '^3.0.0', '@playwright/test': '^1.50.0' },
    }),
  });
  const c1 = capture();
  assert.equal(await main(['init', '--non-interactive', '--uses-ai', '--board', 'acme/42', '--json', '--cwd', dir], c1.io), 0);
  const data = JSON.parse(c1.out.stdout);
  assert.equal(data.schemaVersion, 2);
  assert.equal(data.catalogCreated, true);
  assert.ok(existsSync(join(dir, '.baco/config.yaml')));
  assert.ok(existsSync(join(dir, 'docs/catalogo-de-specs.md')));

  const cfg = loadConfig(dir);
  assert.equal(cfg.schema_version, 2);
  assert.equal(reviewMode(cfg), 'enxuto');
  assert.equal(cfg.product.uses_ai, true);
  assert.equal(isExtensionEnabled(cfg, 'board'), true);
  assert.deepEqual(githubProject(cfg).owner, 'acme');
  assert.equal(githubProject(cfg).number, 42);
  assert.ok(cfg.tests.unit.includes('vitest'));
  assert.ok(cfg.tests.e2e_web.includes('test:e2e'));

  const gi = readFileSync(join(dir, '.gitignore'), 'utf8');
  assert.match(gi, /\.baco\/junit\//);
  assert.match(gi, /\.baco\/state\//);

  // Refuses overwrite without --force
  const c2 = capture();
  assert.equal(await main(['init', '--non-interactive', '--cwd', dir], c2.io), 2);

  // Overwrites with --force
  const c3 = capture();
  assert.equal(await main(['init', '--non-interactive', '--force', '--cwd', dir], c3.io), 0);
});

test('baco migrate-config converts complex v1 config losslessly to v2 with --dry-run and --backup', async () => {
  const v1Config = `language: pt-BR
docs_root: docs
tracker: [files, github]
branches:
  main: main
  integration: develop
  protected: [main, develop]
parallel: 3
gates:
  project_start: on
  architecture: on
  plan: on
  task_batch: on
  each_task: off
  before_pr: on
  spec_approval: on
  irreversible_action: on
  merge_main: on
manual_pending:
  main: block
  integration: warn
  "*": warn
provenance:
  ignore:
    - docs/notes/**
tests:
  junit_dir: .baco/junit
  unit: npm run test:unit
  e2e_web: npm run test:e2e
  queue: [e2e_web]
  database: postgres
  affected:
    unit: npm run test:unit -- --related
  full_paths:
    - src/auth/**
    - src/payments/**
tests_quick:
  unit: npm run test:unit -- --bail
app:
  smoke: npm run smoke
test_runs:
  screen_task_full: true
  ci_full: merge
planning:
  task_split: front-back
  max_tasks: 8
  max_criteria: 60
  freeze_specs: true
  risk:
    arriscada: "Auth, permissions, money"
    mecanica: "Copy, labels"
review:
  mode: enxuto
  final_rounds_max: 2
  external_rounds_max: 2
  round5_importante: seguir
  task_rounds:
    mechanical: 2
    standard: 3
    risky: 4
  pr:
    reviewer: agente
    auto_fix: true
  focus:
    always:
      - "Authentication and session"
      - "Tenant isolation"
    suggestion:
      - "Minor naming"
harnesses:
  codex:
    implementers: true
    sandbox: rede
    models:
      forte: gpt-test-strong
      medio: gpt-test-mid
      leve: gpt-test-fast
roles:
  implementer: [codex]
  pr_reviewer: [codex@alto]
qa:
  specialist:
    - desempenho
ci:
  monthly_minutes: 2000
  paths_ignore:
    - "docs/**"
delivery:
  target: integration
  integration_merge: auto
cleanup:
  commands:
    - rm -rf .cache/test
product:
  uses_ai: true
context:
  handoff_at: 300000
  auto_handoff: true
github:
  project:
    owner: demo-org
    number: 7
    field: Status
    status:
      published: Todo
      started: Doing
      review: Review
      merged: Done
`;

  const dir = await makeRepo({ '.baco/config.yaml': v1Config });

  // Dry run writes nothing
  const cDry = capture();
  assert.equal(await main(['migrate-config', '--dry-run', '--json', '--cwd', dir], cDry.io), 0);
  const dryData = JSON.parse(cDry.out.stdout);
  assert.equal(dryData.dryRun, true);
  assert.deepEqual(dryData.warnings, []);
  assert.ok(dryData.removed.includes('review.mode'));
  assert.ok(dryData.removed.includes('gates.project_start'));
  assert.ok(dryData.removed.includes('gates.task_batch'));
  assert.ok(dryData.removed.includes('context.auto_handoff'));
  assert.ok(dryData.migrated.includes('github.project -> extensions.board'));
  assert.ok(dryData.migrated.includes('review.round5_importante -> review.last_round_importante'));
  // File on disk untouched after dry-run
  assert.equal(readFileSync(join(dir, '.baco/config.yaml'), 'utf8'), v1Config);

  // Real migration with --backup
  const cRun = capture();
  assert.equal(await main(['migrate-config', '--backup', '--json', '--cwd', dir], cRun.io), 0);
  const runData = JSON.parse(cRun.out.stdout);
  assert.ok(existsSync(runData.backupPath));
  assert.deepEqual(runData.warnings, []);

  // Reload and assert zero lost operational settings
  const cfg = loadConfig(dir);
  assert.equal(cfg.schema_version, 2);
  assert.deepEqual(cfg.warnings, []);
  assert.equal(reviewMode(cfg), 'enxuto');
  assert.equal(cfg.review.last_round_importante, 'seguir');
  assert.deepEqual(cfg.review.focus.always, ['Authentication and session', 'Tenant isolation']);
  assert.deepEqual(cfg.tests.affected, { unit: 'npm run test:unit -- --related' });
  assert.ok(cfg.tests.full_paths.includes('src/auth/**'));
  assert.ok(cfg.tests.full_paths.includes('src/payments/**'));
  assert.deepEqual(cfg.provenance.ignore, ['docs/notes/**']);
  assert.equal(cfg.delivery.integration_merge, 'auto');
  assert.equal(cfg.product.uses_ai, true);
  assert.deepEqual(cfg.qa.specialist, ['desempenho']);
  assert.deepEqual(cfg.ci.paths_ignore, ['docs/**']);
  assert.deepEqual(cfg.cleanup.commands, ['rm -rf .cache/test']);
  assert.deepEqual(cfg.roles.pr_reviewer, ['codex@alto']);
  assert.equal(isExtensionEnabled(cfg, 'board'), true);
  assert.equal(isExtensionEnabled(cfg, 'cost'), true);
  assert.deepEqual(githubProject(cfg), {
    owner: 'demo-org',
    number: 7,
    field: 'Status',
    status: { published: 'Todo', started: 'Doing', review: 'Review', merged: 'Done' },
  });

  // Idempotent on v2
  const cIdem = capture();
  assert.equal(await main(['migrate-config', '--json', '--cwd', dir], cIdem.io), 0);
  assert.equal(JSON.parse(cIdem.out.stdout).alreadyV2, true);
});

test('baco migrate-config preserves nested lists in tests.parallel as a matrix accepted by parseYamlSubset and run-tests', async () => {
  const v1Config = `language: pt-BR
tests:
  junit_dir: .baco/junit
  unit: "sh fx/ok.sh unit"
  integracao: "sh fx/ok.sh integracao"
  e2e_web: "sh fx/ok.sh e2e_web"
  queue: []
  parallel: [[unit, integracao, e2e_web]]
`;
  const dir = await makeRepo({
    '.baco/config.yaml': v1Config,
    'fx/ok.sh': 'echo "<testsuite><testcase name=\\"$1\\"/></testsuite>" > "$BACO_JUNIT_DIR/$1.xml"\n',
  });

  const cMig = capture();
  assert.equal(await main(['migrate-config', '--json', '--cwd', dir], cMig.io), 0, cMig.out.stderr + cMig.out.stdout);

  const migratedText = readFileSync(join(dir, '.baco/config.yaml'), 'utf8');
  const reparsed = parseYamlSubset(migratedText);
  assert.deepEqual(reparsed.tests.parallel, [['unit', 'integracao', 'e2e_web']]);

  const cfg = loadConfig(dir);
  assert.deepEqual(cfg.tests.parallel, [['unit', 'integracao', 'e2e_web']]);
  assert.deepEqual(cfg.warnings, []);

  // Must also be accepted by `baco run-tests --all` without rejecting tests.parallel.
  const cRun = capture();
  const code = await main(['run-tests', '--all', '--json', '--cwd', dir], cRun.io);
  assert.equal(code, 0, cRun.out.stderr + cRun.out.stdout);
  const runData = JSON.parse(cRun.out.stdout);
  assert.deepEqual(
    runData.runs.map(({ layer, junitWritten }) => [layer, junitWritten]),
    [['unit', true], ['integracao', true], ['e2e_web', true]],
  );

  // Direct unit check on serializeConfigYaml with multiple nested groups, empty sublist and quoted values.
  const multi = {
    schema_version: 2,
    tests: {
      parallel: [['unit', 'integracao'], ['api', 'e2e_web']],
    },
    custom_matrix: [[], ['a, b', 'c:d'], [['deep', 'nested'], 'leaf']],
  };
  const roundTripped = parseYamlSubset(serializeConfigYaml(multi));
  assert.deepEqual(roundTripped.tests.parallel, multi.tests.parallel);
  assert.deepEqual(roundTripped.custom_matrix, multi.custom_matrix);
});
