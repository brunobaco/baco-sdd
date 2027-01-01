// baco init: configures a BACO-SDD v2 project with automatic environment detection.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { externalHooks } from '../lib/external-hooks.mjs';
import { parseYamlSubset, resolveConfig } from '../lib/config.mjs';

export const needsRepo = false;
export const usage = 'baco init [--non-interactive] [--profile padrao|minimo] [--lang pt-BR|en] [--target integration|main] [--uses-ai] [--board <owner>/<number>] [--force] [--json] [--cwd <dir>]';

const bad = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });

function hasCli(bin) {
  const r = spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' });
  return r.status === 0;
}

function gitBranches(root) {
  const r = spawnSync('git', ['branch', '--format=%(refname:short)'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status !== 0 || !r.stdout) return [];
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

function detectPackageTests(root) {
  const pkgFile = join(root, 'package.json');
  if (!existsSync(pkgFile)) return { detected: null, tests: {}, testsQuick: {} };
  try {
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    const scripts = pkg.scripts ?? {};
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const tests = {};
    const testsQuick = {};
    if (deps.vitest || /vitest/.test(String(scripts.test ?? ''))) {
      tests.unit = 'npx vitest run --reporter=junit --outputFile=.baco/junit/unit.xml';
      testsQuick.unit = 'npx vitest run --reporter=junit --outputFile=.baco/junit/unit.xml';
    } else if (deps.jest || /jest/.test(String(scripts.test ?? ''))) {
      tests.unit = 'npx jest --ci';
    } else if (scripts.test) {
      tests.unit = 'npm test';
    }
    if (deps['@playwright/test'] || deps.playwright || scripts['test:e2e']) {
      tests.e2e_web = scripts['test:e2e'] ? 'npm run test:e2e' : 'npx playwright test';
    }
    return {
      detected: Object.keys(tests).length ? Object.keys(tests) : null,
      tests,
      testsQuick,
    };
  } catch {
    return { detected: null, tests: {}, testsQuick: {} };
  }
}

export function detectEnvironment(root) {
  const branches = gitBranches(root);
  const mainBranch = branches.includes('main') ? 'main' : branches.includes('master') ? 'master' : 'main';
  const hasDevelop = branches.includes('develop');
  const pkg = detectPackageTests(root);
  const docs = {
    specs: existsSync(join(root, 'docs', 'specs')),
    qa: existsSync(join(root, 'docs', 'qa')),
    architecture: existsSync(join(root, 'docs', 'arquitetura')),
    catalog: existsSync(join(root, 'docs', 'catalogo-de-specs.md')),
  };
  const clis = ['claude', 'codex', 'agy'].filter(hasCli);
  return {
    mainBranch,
    integrationBranch: hasDevelop ? 'develop' : null,
    tests: pkg.tests,
    testsQuick: pkg.testsQuick,
    docs,
    clis,
  };
}

function quoteScalar(v) {
  const s = String(v);
  if (/^(true|false|on|off|null|~)$/i.test(s) || /^[-+]?(\d+\.?\d*|\.\d+)$/.test(s) || /[:#[\]{},"'*]|^\s|\s$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

export function renderInitConfig({
  lang = 'pt-BR',
  profile = 'padrao',
  mainBranch = 'main',
  integrationBranch = null,
  target = null,
  usesAi = false,
  board = null,
  tests = {},
}) {
  const resolvedTarget = target ?? (integrationBranch ? 'integration' : 'main');
  const protectedList = [...new Set([mainBranch, ...(integrationBranch ? [integrationBranch] : [])])];
  const trackerList = board ? '[files, github]' : '[files]';
  const lines = [
    '# BACO-SDD v2.0 configuration',
    'schema_version: 2',
    `language: ${lang}`,
    'docs_root: docs',
    'fast: false',
    'ux:',
    '  mode: suggest',
    '  dir: docs/ux',
    'context:',
    '  by_tool: { claude-code: 245000, antigravity: 375000, codex: 300000 }',
    '# Include orphan test resources here, e.g. disposable databases with no active connections.',
    'cleanup:',
    '  commands: []',
    `tracker: ${trackerList}`,
    '',
    'branches:',
    `  main: ${quoteScalar(mainBranch)}`,
    ...(integrationBranch ? [`  integration: ${quoteScalar(integrationBranch)}`] : []),
    `  protected: [${protectedList.map(quoteScalar).join(', ')}]`,
    '',
    'delivery:',
    `  target: ${resolvedTarget}`,
    '  integration_merge: ask',
    '',
    `parallel: ${profile === 'minimo' ? 2 : 3}`,
    '',
    'gates:',
    '  architecture: on',
    '  plan: on',
    '  each_task: off',
    '  before_pr: on',
    '  spec_approval: on',
    '  irreversible_action: on',
    '  merge_main: on',
    '',
    'manual_pending:',
    '  main: block',
    '  "*": warn',
    '',
    'tests:',
    '  junit_dir: .baco/junit',
    ...Object.entries(tests).map(([k, cmd]) => `  ${k}: ${quoteScalar(cmd)}`),
    '',
    'review:',
    '  external_rounds_max: 2',
    '  last_round_importante: seguir',
    '  pr:',
    '    reviewer: agente',
    '    auto_fix: true',
    '  focus:',
    '    always: []',
    '    suggestion: []',
    '',
    'product:',
    `  uses_ai: ${usesAi ? 'true' : 'false'}`,
    '',
    'extensions:',
    '  board:',
    `    enabled: ${board ? 'true' : 'false'}`,
    ...(board ? [`    owner: ${quoteScalar(board.owner)}`, `    number: ${board.number}`] : []),
    '  cost:',
    '    enabled: true',
    '',
  ];
  return lines.join('\n');
}

const CATALOG_TEMPLATE = `# Catálogo de specs

| Código | Spec | Versão aprovada | Entrega | Implementação | Validação |
|---|---|---|---|---|---|
`;

function ensureGitignore(root) {
  const file = join(root, '.gitignore');
  const required = ['.baco/junit/', '.baco/logs/', '.baco/state/', '.baco/local.env'];
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = current.split(/\r?\n/).map((l) => l.trim());
  const missing = required.filter((entry) => !lines.includes(entry));
  if (!missing.length) return [];
  const prefix = current && !current.endsWith('\n') ? '\n' : '';
  const block = `${prefix}${current ? '\n' : ''}# BACO-SDD runtime artifacts\n${missing.join('\n')}\n`;
  writeFileSync(file, current + block);
  return missing;
}

export async function run(args, ctx) {
  const root = ctx.root ?? ctx.cwd;
  const notices = externalHooks(root) ? [{ key: 'init.hooks' }] : [];
  const force = args.flags.force === true;
  const profile = typeof args.flags.profile === 'string' ? args.flags.profile : 'padrao';
  const lang = typeof args.flags.lang === 'string' ? args.flags.lang : 'pt-BR';
  const target = typeof args.flags.target === 'string' ? args.flags.target : null;
  const usesAi = args.flags['uses-ai'] === true;

  if (!['padrao', 'minimo'].includes(profile)) return bad();
  if (!['pt-BR', 'en'].includes(lang)) return bad();
  if (target !== null && !['integration', 'main'].includes(target)) return bad();

  let board = null;
  if (typeof args.flags.board === 'string') {
    const m = /^([^/\s]+)\/(\d+)$/.exec(args.flags.board.trim());
    if (!m) return bad();
    board = { owner: m[1], number: Number(m[2]) };
  }

  const configPath = join(root, '.baco', 'config.yaml');
  if (existsSync(configPath) && !force) {
    return {
      code: 2,
      data: { config: configPath, exists: true },
      messages: [...notices, { key: 'init.exists', params: { config: configPath } }],
    };
  }

  const detected = detectEnvironment(root);
  const yaml = renderInitConfig({
    lang,
    profile,
    mainBranch: detected.mainBranch,
    integrationBranch: detected.integrationBranch,
    target,
    usesAi,
    board,
    tests: detected.tests,
  });

  // Validate generated YAML round-trip before writing anything.
  const validated = resolveConfig(parseYamlSubset(yaml));
  mkdirSync(join(root, '.baco'), { recursive: true });
  writeFileSync(configPath, yaml);

  const gitignoreAdded = ensureGitignore(root);
  const catalogPath = join(root, 'docs', 'catalogo-de-specs.md');
  let catalogCreated = false;
  if (!existsSync(catalogPath)) {
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(catalogPath, CATALOG_TEMPLATE);
    catalogCreated = true;
  }

  return {
    code: 0,
    data: {
      config: configPath,
      schemaVersion: 2,
      profile,
      detected,
      gitignoreAdded,
      catalogCreated,
      warnings: validated.warnings,
    },
    messages: [...notices, { key: 'init.created', params: { config: configPath } }],
  };
}
