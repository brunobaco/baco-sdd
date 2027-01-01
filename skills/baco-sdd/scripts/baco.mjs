#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { t } from './core/lib/messages.mjs';
import { repoRoot, GitError, GitUnavailableError } from './core/lib/git.mjs';
import { loadConfig, ConfigError, DEFAULTS } from './core/lib/config.mjs';
import { DeliveryError } from './core/lib/delivery.mjs';
import { isMainModule } from './core/lib/entrypoint.mjs';
import { logCommandEvent } from './core/lib/events.mjs';
import { isExtensionEnabled } from './core/lib/extensions.mjs';

export const CORE_COMMANDS = [
  'init', 'migrate-config', 'state', 'plan-summary',
  'validate-spec', 'spec-diff', 'catalog', 'trace', 'plan-freshness', 'approve-plan', 'check-branch',
  'guard-tests', 'build-handoff', 'import-verdict', 'import-pr-verdict',
  'acceptance-report', 'qa-evidence', 'waive-review', 'run-tests',
  'merge-check', 'progress', 'task-close', 'fix-wave', 'review-round', 'publish-tasks', 'reconcile-close',
];

export const OPS_COMMANDS = [
  'cleanup-branches', 'queue-status', 'harness-answer', 'antigravity-task',
  'check-stalled', 'account', 'worktree-remove', 'harness-run', 'ci-wait',
  'verify-guards', 'review-task',
];

export const EXTENSION_COMMANDS = {
  board: 'extensions/board/commands/board.mjs',
  cost: 'extensions/cost/commands/cost.mjs',
};

export const COMMANDS = [
  ...CORE_COMMANDS,
  ...OPS_COMMANDS,
  ...Object.keys(EXTENSION_COMMANDS),
];

// Commands that only a person may run; the execution rules ask before each one.
const HUMAN_GATED = ['approve-plan', 'waive-review', 'import-verdict'];

export function commandFile(name) {
  if (CORE_COMMANDS.includes(name)) return fileURLToPath(new URL(`./core/commands/${name}.mjs`, import.meta.url));
  if (OPS_COMMANDS.includes(name)) return fileURLToPath(new URL(`./ops/commands/${name}.mjs`, import.meta.url));
  if (Object.hasOwn(EXTENSION_COMMANDS, name)) return fileURLToPath(new URL(`./${EXTENSION_COMMANDS[name]}`, import.meta.url));
  return null;
}

// Lazily loads optional runtime adapters (board, cost, ops) for core commands without any static
// import from core/ to ops/ or extensions/.
async function loadAdapters(config) {
  const adapters = {};
  if (isExtensionEnabled(config, 'board')) {
    const boardPath = fileURLToPath(new URL('./extensions/board/commands/board.mjs', import.meta.url));
    const boardStatePath = fileURLToPath(new URL('./extensions/board/lib/board-state.mjs', import.meta.url));
    if (existsSync(boardPath) && existsSync(boardStatePath)) {
      const [bMod, bsMod] = await Promise.all([import(pathToFileURL(boardPath).href), import(pathToFileURL(boardStatePath).href)]);
      adapters.board = { ...bsMod, run: bMod.run, parentIssue: bMod.parentIssue };
    }
  }
  if (isExtensionEnabled(config, 'cost')) {
    const costPath = fileURLToPath(new URL('./extensions/cost/commands/cost.mjs', import.meta.url));
    if (existsSync(costPath)) {
      const cMod = await import(pathToFileURL(costPath).href);
      adapters.cost = { run: cMod.run };
    }
  }
  const hrunPath = fileURLToPath(new URL('./ops/commands/harness-run.mjs', import.meta.url));
  const paPath = fileURLToPath(new URL('./ops/lib/planagents.mjs', import.meta.url));
  if (existsSync(hrunPath) || existsSync(paPath)) {
    const ops = {};
    if (existsSync(hrunPath)) ops.harnessRun = (await import(pathToFileURL(hrunPath).href)).run;
    if (existsSync(paPath)) {
      const pa = await import(pathToFileURL(paPath).href);
      ops.agentWarnings = pa.agentWarnings;
      ops.planAgents = pa;
    }
    adapters.ops = ops;
  }
  return adapters;
}

export function parseArgs(argv) {
  const result = { _: [], flags: {} };
  const set = (key, value) => {
    const prev = result.flags[key];
    if (prev === undefined) result.flags[key] = value;
    else result.flags[key] = [].concat(prev, value);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // A bare `--` ends the options: the rest is passed through verbatim (e.g. to a test runner).
    if (arg === '--') { result.passthrough = argv.slice(i + 1); break; }
    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=');
      if (eq !== -1) set(arg.slice(2, eq), arg.slice(eq + 1));
      else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) { set(arg.slice(2), next); i++; }
        else set(arg.slice(2), true);
      }
    } else result._.push(arg);
  }
  return result;
}

class ExitError extends Error {
  constructor(code, key, params) {
    super(key);
    this.code = code;
    this.key = key;
    this.params = params;
  }
}

export async function buildContext(flags, mod) {
  const cwd = resolve(typeof flags.cwd === 'string' ? flags.cwd : process.cwd());
  const root = repoRoot(cwd);
  if (root === null && mod?.needsRepo !== false) throw new ExitError(65, 'env.not_git_repo');
  const config = root ? loadConfig(root) : { ...structuredClone(DEFAULTS), warnings: [] };
  const adapters = await loadAdapters(config);
  return { cwd, root, config, lang: config.language ?? 'pt-BR', adapters };
}

function describeError(e) {
  if (e instanceof ExitError) return { code: e.code, key: e.key, params: e.params };
  if (e instanceof GitUnavailableError) return { code: 65, key: 'env.git_unavailable', params: { message: e.message } };
  if (e instanceof GitError) return { code: 65, key: 'env.git_error', params: { message: e.message } };
  if (e instanceof DeliveryError) return { code: 65, key: e.code === 'AMBIGUOUS' ? 'delivery.ambiguous' : 'delivery.not_found', params: { id: e.id ?? '' } };
  if (e instanceof ConfigError) return { code: 65, key: 'env.config_error', params: { line: e.line ?? '-', message: e.message } };
  if (e?.code === 'ENOENT') return { code: 65, key: 'env.file_not_found', params: { path: e.path ?? '' } };
  return { code: 1, key: 'cli.unexpected_error', params: { message: e?.message ?? String(e) } };
}

export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const { _: positional, flags, passthrough = [] } = parseArgs(argv);
  const lang = 'pt-BR';
  const [name, ...rest] = positional;

  if (flags.help || name === undefined) {
    const lines = [t(lang, 'cli.help_header')];
    for (const c of COMMANDS) lines.push(`  ${c.padEnd(18)}${t(lang, `cmd.${c}.summary`)}`);
    lines.push('', t(lang, 'cli.help_footer'));
    io.stdout.write(lines.join('\n') + '\n');
    return 0;
  }

  if (!COMMANDS.includes(name)) {
    io.stderr.write(t(lang, 'cli.unknown_command', { name }) + '\n');
    return 64;
  }
  if (HUMAN_GATED.includes(name) && argv[0] !== name) {
    io.stderr.write(t(lang, 'cli.command_first', { name }) + '\n');
    return 64;
  }
  const file = commandFile(name);
  if (!file || !existsSync(file)) {
    io.stderr.write(t(lang, 'cli.not_implemented', { name }) + '\n');
    return 64;
  }

  const mod = await import(pathToFileURL(file).href);
  let ctx;
  try {
    ctx = await buildContext(flags, mod);
    ctx.io = io;
    if (Object.hasOwn(EXTENSION_COMMANDS, name) && !isExtensionEnabled(ctx.config, name)) {
      const msg = t(ctx.lang, 'ext.disabled', { name });
      if (flags.json) io.stdout.write(JSON.stringify({ extension: name, enabled: false, message: msg }, null, 2) + '\n');
      else io.stdout.write(msg + '\n');
      return 0;
    }
    for (const w of ctx.config.warnings ?? []) io.stderr.write(t(ctx.lang, w.key, w.params) + '\n');
    const result = await mod.run({ _: rest, flags, passthrough }, ctx);
    const { code, data, messages = [] } = result;
    const event = logCommandEvent(name, { _: rest, flags, passthrough }, ctx, result);
    if (event && name !== 'task-close') messages.push({ key: 'event.logged', params: { time: event.local, file: event.rel } });
    const out = code >= 3 ? io.stderr : io.stdout;
    if (flags.json) {
      if (code >= 64 && messages.length) {
        for (const m of messages) io.stderr.write(t(ctx.lang, m.key, m.params) + '\n');
        io.stdout.write(JSON.stringify({ ...data, error: { key: messages[0].key, params: messages[0].params ?? {} } }, null, 2) + '\n');
      } else io.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else for (const m of messages) out.write(t(ctx.lang, m.key, m.params) + '\n');
    return code;
  } catch (e) {
    const { code, key, params } = describeError(e);
    if (process.env.BACO_DEBUG === '1' && e?.stack) io.stderr.write(e.stack + '\n');
    io.stderr.write(t(ctx?.lang ?? 'pt-BR', key, params) + '\n');
    if (flags.json && code >= 64) io.stdout.write(JSON.stringify({ error: { key, params: params ?? {} } }, null, 2) + '\n');
    return code;
  }
}

export function exitQuietlyOnEpipe(stream, exit = (code) => process.exit(code)) {
  stream.on('error', (e) => {
    if (e?.code === 'EPIPE') exit(0);
    else throw e;
  });
}

if (isMainModule(import.meta.url)) {
  exitQuietlyOnEpipe(process.stdout);
  exitQuietlyOnEpipe(process.stderr);
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
