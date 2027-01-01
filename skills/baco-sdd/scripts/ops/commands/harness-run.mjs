import { randomBytes, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { currentBranch, mainCheckout } from '../../core/lib/git.mjs';
import { prepareCodex, restoreCodex, strictCodex } from '../lib/codex-task.mjs';
import { harnessTool } from '../../core/lib/config.mjs';
import { accountTool, classifyFailure, markSpent, pickAccount, quotaUntil, recordAccountState } from '../lib/accounts.mjs';
import { checkAccounts, codexRateLimitsOf } from '../lib/quotacheck.mjs';
import { compareEffort, effectiveEffort, planCell, plannedFor } from '../lib/plannedeffort.mjs';
import { plannedReviewer, reviewedTask, roleOf, taskRow } from '../lib/planagents.mjs';
import { inRatoeira, ratoeiraChat } from '../lib/ratoeira.mjs';
import { deliveryDir, ENT_ID, numberedFiles } from '../../core/lib/delivery.mjs';
import { appendCost } from '../../extensions/cost/commands/cost.mjs';
import { formatTimestamp } from '../../core/lib/time.mjs';
import { transition } from '../../core/commands/state.mjs';
import { reviewBudget } from '../../core/lib/review-budget.mjs';
import { builderCell, extractPlanYaml } from '../../core/lib/plan-yaml.mjs';
import { readHarnessAnswer, record } from './harness-answer.mjs';
import { run as antigravityTask } from './antigravity-task.mjs';
import { deliveryOfBranch, personZone, recordEvent } from '../../core/lib/events.mjs';
import { promptProblems, withRules } from '../lib/harnessprompt.mjs';
import { AGY_SESSION, RUN_DIR, SESSION_LINE, runTokens } from '../lib/rolecalls.mjs';
import { citedDeliveries, cites, deliveriesInPaths } from '../../extensions/cost/lib/stages.mjs';
import { raiseWait, waitFloor } from '../lib/waitfloor.mjs';

const TASK_IN = /\b((?:T|FIX|INT|CI)-\d+)\b/;

export const needsRepo = true;
export const usage = 'baco harness-run start --harness <entrada> --agent <papel> --model <modelo> --prompt "<pedido>" --answer <resposta.md> [--folder <pasta>] [--task <pasta da tarefa>] [--effort alto|medio|baixo] [--ent ENT-NNN --phase <n> --note <texto>] [--verify denial] [--wait [--max <segundos>] [--de <dono>]] | baco harness-run start --calls <arquivo.json> [--wait [--max <segundos>] [--de <dono>]] | baco harness-run wait [--max <segundos>] [--id <id>]... [--all] [--de <dono>] [--closed <lote>] [--json] [--cwd <dir>]';

// A call to another AI tool has two steps, combined by --wait: `start` (the account, the task
// folder, the read rules, the call in the background) and `wait` (the answer, a resume, the next
// account, the cleanup, the cost row and the Ratoeira conversations to conclude). The program and
// its arguments are built here from the fixed shapes of ambientes.md, section 5; the conductor gives
// only the harness entry, role, model, effort, folder, prompt and answer file, never a flag.
export { RUN_DIR };
export const MAX_RESUMES = 2;
export const DEFAULT_WAIT_SECONDS = 540;
const MAX_WAIT_SECONDS = 3600;
const POLL_MS = 400;
const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUNNER = join(SCRIPTS, 'ops', 'runner', 'harness-runner.mjs');
// The one path outside the call's folder a prompt may name: the implementer's test command.
const BACO = join(SCRIPTS, 'baco.mjs');
const READ_RULES = '.baco/antigravity/leitura.json';
const READ_TEMPLATE = join(SCRIPTS, '..', 'templates', 'antigravity', 'leitura.json');
export const RESUME_PROMPT = {
  reader: 'Esse comando foi negado e não será liberado: aqui você só lê. Siga a instrução original sem ele.',
  implementer: 'Esse comando foi negado e não será liberado. Siga a tarefa sem ele.',
};
const EFFORT = { alto: 'high', medio: 'medium', baixo: 'low', high: 'high', medium: 'medium', low: 'low', xhigh: 'xhigh', max: 'max' };
const CLAUDE_TOOLS = 'Read,Glob,Grep,Bash';
const CLAUDE_ALLOWED = 'Read,Glob,Grep,Bash(git diff *),Bash(git show *),Bash(git log *),Bash(git blame *),Bash(git status*),Bash(git rev-parse *),Bash(ls *),Bash(cat *),Bash(head *),Bash(tail *),Bash(wc *),Bash(grep *),Bash(pwd)';
// A Claude Code builder (another tool conducting): the edit tools, reading, `node` for the test
// command and, outside `protegida`, the same npm and `npx --no` as Antigravity's `rede`. With
// `acceptEdits` and no one to answer, any other command is refused, never asked.
const CLAUDE_BUILD = 'Read,Edit,Write,Glob,Grep,Bash(node *),Bash(git diff*),Bash(git status*),Bash(git log*),Bash(git show*),Bash(ls *),Bash(cat *),Bash(head *),Bash(tail *),Bash(wc *),Bash(grep *),Bash(pwd)';
const CLAUDE_INSTALL = 'Bash(npm ci*),Bash(npm install*),Bash(npm i *),Bash(npm test*),Bash(npm run *),Bash(npm ls*),Bash(npm view *),Bash(npx --no *),Bash(npx --no-install *)';
// Codex's own sandbox for a builder, by the entry's `sandbox` value (ambientes.md, section 5).
const CODEX_SANDBOX = {
  protegida: ['-s', 'workspace-write'],
  rede: ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true', '-c', 'shell_environment_policy.set={npm_config_cache="/tmp/baco-npm-cache"}'],
  livre: ['-s', 'danger-full-access'],
};
const CODEX_RULES = join(SCRIPTS, '..', 'templates', 'codex', 'baco.rules');
// The program names of each covered tool, in the order they are looked for on the PATH.
export const BINARIES = { antigravity: ['agy', 'antigravity'], codex: ['codex'], 'claude-code': ['claude'] };
// The agent name of each tool in a Ratoeira conversation link.
const RATOEIRA_AGENT = { antigravity: 'antigravity', codex: 'codex', 'claude-code': 'claude' };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Recover the tool's conversation UUID even when the run failed or died without an exit/envelope.
function recoverConversation(st) {
  if (st.tool === 'codex') return SESSION_LINE.exec(readText(st.log))?.[1] ?? st.conversation ?? null;
  if (st.tool === 'claude-code') return st.sessionId ?? st.conversation ?? null;
  if (st.tool === 'antigravity') {
    if (st.conversation) return st.conversation;
    for (const src of [st.raw, st.log]) {
      const m = AGY_SESSION.exec(readText(src));
      if (m) return m[1] || m[2];
    }
  }
  return st.conversation ?? null;
}
// Messages of harness-answer that still make sense after `wait`; the others say to run a command
// that `wait` already ran (account pick, resume, cost add, conclude one by one).
const KEPT_NOTES = new Set(['answer.denied_warning', 'answer.ledger_not_ignored', 'account.ledger_not_ignored', 'account.ledger_failed']);

const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const readText = (file) => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };

// The first executable of `names` on the PATH, folder by folder (the first folder wins).
export function findBinary(names, env) {
  for (const dir of String(env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const p = join(dir, name);
      try {
        accessSync(p, constants.X_OK);
        if (statSync(p).isFile()) return p;
      } catch { /* not here */ }
    }
  }
  return null;
}

const stateFile = (st) => join(st.dir, `${st.id}.json`);
function writeState(st) {
  const file = stateFile(st);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`);
  renameSync(tmp, file);
}

function listStates(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  // One state file per run at the top; each attempt's files live in the run's own folder.
  for (const name of readdirSync(dir).sort()) {
    if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) continue;
    try {
      const st = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (st && typeof st === 'object' && st.id === name.slice(0, -5)) out.push({ ...st, dir });
    } catch { /* a state being written, or not one of ours */ }
  }
  return out;
}

// The tool's arguments for the current attempt: exactly the calls of ambientes.md, section 5.
function argvOf(st) {
  if (st.tool === 'antigravity') {
    const resume = st.conversation ? ['--conversation', st.conversation] : [];
    const effortArg = st.effort && EFFORT[st.effort] ? ['--effort', EFFORT[st.effort]] : [];
    const rest = st.mode === 'implementer'
      ? (Array.isArray(st.callArgs) && st.callArgs.includes('--effort') ? st.callArgs : [...st.callArgs, ...effortArg])
      : ['--settings', READ_RULES, '--model', st.model, ...effortArg, '--output-format', 'json'];
    return ['-p', st.currentPrompt, ...resume, ...rest];
  }
  if (st.tool === 'codex') {
    const sandbox = st.mode === 'implementer' ? CODEX_SANDBOX[st.sandbox] : ['-s', 'read-only'];
    return ['exec', ...(st.fast ? ['-c', 'service_tier="fast"'] : []), '-m', st.model, '-c', `model_reasoning_effort=${EFFORT[st.effort]}`, '-c', 'skills.max_context_tokens=2500', ...sandbox, '-C', st.folder, '-o', st.raw, st.prompt];
  }
  if (st.mode === 'implementer') {
    const allowed = st.sandbox === 'protegida' ? CLAUDE_BUILD : `${CLAUDE_BUILD},${CLAUDE_INSTALL}`;
    return ['-p', st.prompt, '--model', st.model, '--effort', EFFORT[st.effort], '--permission-mode', 'acceptEdits', '--allowedTools', allowed, '--session-id', st.sessionId];
  }
  // --strict-mcp-config: a closed --tools list drops tool search, and then every MCP server of the machine
  // puts all its tool descriptions into the reader's first request.
  return ['-p', st.prompt, '--model', st.model, '--effort', EFFORT[st.effort], '--permission-mode', 'dontAsk', '--tools', CLAUDE_TOOLS,
    '--allowedTools', CLAUDE_ALLOWED, '--session-id', st.sessionId, '--strict-mcp-config'];
}

// Starts one attempt of the run in a detached runner and returns at once.
function launch(st) {
  st.attempt = (st.attempt ?? 0) + 1;
  mkdirSync(join(st.dir, st.id), { recursive: true });
  const base = join(st.dir, st.id, String(st.attempt));
  st.raw = `${base}.${st.tool === 'antigravity' ? 'json' : 'out'}`;
  st.log = `${base}.log`;
  st.exit = `${base}.exit.json`;
  if (st.tool === 'claude-code') st.sessionId = randomUUID();
  const env = { ...st.accountEnv, ...(st.tool === 'claude-code' ? { CLAUDE_CODE_ENTRYPOINT: 'baco-sdd' } : {}) };
  // Every role call is marked, so the session-start hook never gives it the conductor's notes.
  env.BACO_ROLE_CALL = '1';
  // Codex writes its last message itself (-o) and its log to stdout and stderr; the others answer on stdout.
  st.launch = { bin: st.bin, argv: argvOf(st), cwd: st.folder, env, stdout: st.tool === 'codex' ? st.log : st.raw, stderr: st.log, exit: st.exit };
  if (st.isolated && st.tool === 'claude-code') st.launch.argv.push('--no-session-persistence', '--output-format', 'json');
  st.status = 'running';
  st.attemptAt = new Date().toISOString();
  st.pid = null;
  writeState(st);
  const child = spawn(process.execPath, [RUNNER, stateFile(st)], { detached: true, stdio: 'ignore', cwd: st.folder });
  child.unref();
  st.pid = child.pid ?? null;
  writeState(st);
}

const alive = (pid) => {
  if (!Number.isInteger(pid)) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
};
const ended = (st) => existsSync(st.exit) || !alive(st.pid);
const taken = (st) => `${st.exit}.lido`;
// Two `wait`s at once (two conductors, or a repeated call) must not both settle one attempt: the
// one that renames the exit file takes it. A runner gone without an exit file has nothing to take.
function claim(st) {
  if (!existsSync(st.exit)) return !existsSync(taken(st));
  try { renameSync(st.exit, taken(st)); return true; } catch { return false; }
}
const readExit = (st) => { try { return JSON.parse(readFileSync(taken(st), 'utf8')); } catch { return null; } };
const logTail = (st) => readText(st.log).split('\n').map((l) => l.trim())
  .filter(line => line && !(st.tool === 'claude-code' && /^Warning: this sign-in ends between /i.test(line)))
  .slice(-3).join(' ').slice(-300);

// ---- start ----

const CALL_KEYS = ['harness', 'agent', 'model', 'prompt', 'answer', 'folder', 'task', 'effort', 'ent', 'phase', 'note', 'verify'];
const refuse = (key, params) => ({ code: 1, messages: [{ key, params }] });

// Roles of writing a spec or choosing the architecture, and roles that only exist in a delivery.
const SPEC_ROLES = new Set(['spec-auditor', 'cold-reader', 'architect', 'devils-advocate']);
const DELIVERY_ROLES = /^(?:implementer(?:-.+)?|task-reviewer|final-reviewer|pr-reviewer|acceptance-validator|writer|ci-triage)$/;

// The delivery a call without --ent is for: named by its answer path, else its folder's branch.
// The main folder is on that branch while another stage runs beside the delivery, so there the
// branch counts only for a delivery role or a prompt that cites the delivery.
function deliveryOfCall(answer, folder, agent, prompt) {
  const [named] = deliveriesInPaths([answer]).keys();
  if (named) return named;
  const role = agent.replace(/^baco:/, '');
  if (SPEC_ROLES.has(role)) return null;
  let branch = null;
  try { branch = deliveryOfBranch(currentBranch(folder)); } catch { return null; }
  if (!branch) return null;
  return branch.task || DELIVERY_ROLES.test(role) || cites(citedDeliveries([prompt]), branch.ent) ? branch.ent : null;
}

async function startOne(c, ctx, root) {
  const env = ctx.env ?? process.env;
  const v = Object.fromEntries(CALL_KEYS.map((k) => [k, c[k] === undefined ? undefined : str(c[k])]));
  for (const k of CALL_KEYS) if (c[k] !== undefined && v[k] === null) return usageError();
  if (!v.harness || !NAME.test(v.harness) || !v.agent || !NAME.test(v.agent) || !v.model || !v.prompt || !v.answer) return usageError();
  // `--verify denial`: a verification whose expected result is the tool's denial; never resumed.
  if (v.verify !== undefined && v.verify !== 'denial') return usageError();
  if (v.effort && !Object.hasOwn(EFFORT, v.effort)) return { code: 64, messages: [{ key: 'account.invalid_effort', params: { harness: v.harness } }] };
  if (v.ent && (!ENT_ID.test(v.ent) || !v.phase || !v.effort)) return usageError();
  if (!v.ent && (v.phase || v.note)) return usageError();
  // The call writes a cost row: it needs its short description, as `baco cost add --note`.
  if (v.ent && !v.note) return { code: 64, messages: [{ key: 'cost.note_required', params: {} }] };
  const toolName = harnessTool(ctx.config, v.harness);
  const tool = accountTool(toolName);
  if (!tool) return refuse('hrun.unsupported', { harness: v.harness, tool: toolName });
  if (tool !== 'antigravity' && !v.effort) return usageError();
  const implementer = v.task !== undefined;
  if (implementer && tool === 'claude-code' && env.CLAUDECODE === '1') return refuse('hrun.implementer_manual', { harness: v.harness, tool });
  if (implementer && v.folder) return usageError();
  const entry = ctx.config.harnesses?.[v.harness] ?? {};
  if (implementer && entry.implementers !== true) return refuse('hrun.implementers_off', { harness: v.harness });
  const sandboxOf = () => (Object.hasOwn(CODEX_SANDBOX, entry.sandbox) ? entry.sandbox : 'rede');

  const folder = implementer ? resolve(ctx.cwd, v.task) : resolve(ctx.cwd, v.folder ?? '.');
  if (!existsSync(folder)) return refuse('hrun.no_folder', { folder });
  // A prompt that asks for a command or a read the call's rules deny: refused for every tool (the
  // same brief may go to the role's reserve), before anything is picked or prepared.
  const problems = promptProblems(v.prompt, { mode: implementer ? 'implementer' : 'reader', folder, home: env.HOME ?? null, allow: [BACO] });
  if (problems.length) return { code: 1, messages: problems.map(({ key, params }) => ({ key, params })) };
  if (tool === 'antigravity' && !implementer) {
    let same = false;
    try { same = readFileSync(join(folder, READ_RULES)).equals(readFileSync(READ_TEMPLATE)); } catch { same = false; }
    if (!same) return refuse('hrun.read_rules', { file: join(folder, READ_RULES), template: READ_TEMPLATE });
  }
  let costFile = null;
  if (v.ent) {
    try { costFile = join(deliveryDir(root, ctx.config, v.ent), 'custo.md'); } catch { return refuse('hrun.no_delivery', { ent: v.ent }); }
  }
  // The effort the plan approved for the task against the one this call runs with: never a silent change.
  let planned = null;
  const branch = v.ent ? deliveryOfBranch(currentBranch(folder)) : null;
  const plannedTask = v.ent ? (branch?.task ?? TASK_IN.exec(v.note ?? '')?.[1] ?? TASK_IN.exec(v.answer)?.[1]) : null;
  const planDir = costFile && dirname(costFile);
  const plan = planDir && extractPlanYaml(readText(join(planDir, 'plano.md'))).plan;
  let origins;
  const setReview = /\b(?:conjunto|confer[eê]ncia|acceptance|aceite|set review)\b/i.test(v.note ?? '');
  const review = /^(?:baco:|baco-)?task-reviewer$/.test(v.agent) ||
    (/^(?:baco:|baco-)?reviewer$/.test(v.agent) && !setReview);
  if (plannedTask && (implementer || review)) {
    const dir = join(folder, relative(root, planDir));
    const budget = reviewBudget({ ...ctx, root }, dir, plannedTask, planDir);
    if (/^(INT|FIX|CI)-/.test(plannedTask)) origins = budget.origins;
    if (review && plannedTask.startsWith('T-') && new Set(v.note.match(/\bT-\d+\b/g)).size > 1)
      return refuse('rtask.group', { task: v.note });
    const last = [dir, planDir].flatMap(d => numberedFiles(join(d, 'revisao'), plannedTask + '-revisao')).sort((a, b) => a.num - b.num).at(-1);
    const reissue = review && /reemiss/i.test(v.note) && last;
    const round = budget.used + Math.max((last?.num ?? 0) + (reissue ? 0 : 1),
      (budget.builds ?? 0) + Number(implementer));
    if (round > budget.max) return refuse('rtask.limit', { task: budget.origins.join(', '), max: budget.max });
    if (round > 1 && review) v.prompt = 'Check previous findings and direct regressions only.\n' + v.prompt;
  }
  const role = review ? 'task-reviewer' : roleOf(v.agent);
  if (plannedTask && !implementer && role !== null && role !== 'implementer') {
    // The task's row is about who builds it; a reviewer's effort is in the plan's agents table, in the row
    // that reviews this task (as `review-task` picks it).
    try {
      const dir = deliveryDir(root, ctx.config, v.ent);
      const plan = readFileSync(join(dir, 'plano.md'), 'utf8');
      const file = join(dir, 'tarefas', `${plannedTask}.md`);
      const task = existsSync(file) ? reviewedTask(join(dir, 'tarefas'), plannedTask, taskRow(readText(file), 'Branch')) : null;
      const approved = plannedReviewer(plan, ctx.config, review ? 'task-reviewer' : v.agent, { names: [v.harness], model: v.model, effort: effectiveEffort({ tool, model: v.model, effort: v.effort }), task });
      planned = approved && { model: approved.model, effort: approved.effort };
    } catch { planned = null; }
  } else if (plannedTask && (implementer || role === 'implementer' || /implementer/.test(v.agent))) {
    try {
      const md = readFileSync(join(deliveryDir(root, ctx.config, v.ent), 'tarefas', `${plannedTask}.md`), 'utf8');
      const cell = planCell(md);
      planned = plannedFor(cell, [v.harness, toolName, tool], tool);
      if (implementer && cell?.includes(':') && (!planned || planned.model !== v.model)) return refuse('hrun.builder', { task: plannedTask });
    } catch { planned = null; }
  }
  if (implementer && plannedTask) {
    const tasks = plan?.tasks ?? [];
    const sources = origins ?? [plannedTask];
    const roles = { ...ctx.config.roles, ...plan?.roles };
    const builders = tasks.filter(t => sources.includes(t.id)).map(t => builderCell(t, roles)).filter(Boolean);
    if (builders.length) {
      const approved = builders.map(cell => plannedFor(cell, [v.harness, toolName, tool], tool)).find(p => p?.model === v.model);
      if (!approved) return refuse('hrun.builder', { task: plannedTask });
      planned = approved;
    }
  }
  const effort = compareEffort({ planned, tool, model: v.model, effort: v.effort });
  if (!effort.ok) return refuse('hrun.effort_differs', { task: plannedTask, planned: effort.planned, effective: effort.effective, harness: v.harness });
  const bin = findBinary(BINARIES[tool], env);
  if (!bin) return refuse('hrun.no_binary', { names: BINARIES[tool].join(' / ') });

  // Where the tool offers it, read the quota before choosing, so the first call does not find out the hard way.
  if (tool === 'antigravity') {
    try { checkAccounts({ config: ctx.config, harness: v.harness, model: v.model, bin, root: ctx.root, env, now: ctx.now ? ctx.now() : new Date(), stopAtFirstOk: true }); } catch { /* falls back to the marks only */ }
  }

  let picked;
  try {
    picked = pickAccount({ config: ctx.config, harness: v.harness, model: v.model, root: ctx.root, env, now: ctx.now ? ctx.now() : new Date(), isolate: inRatoeira(env), noMcp: tool === 'antigravity' && !implementer });
  } catch (e) {
    return refuse('account.mirror_failed', { harness: v.harness, message: e?.message ?? String(e) });
  }
  if (picked.code === 2) {
    if (picked.noLogin.length) return refuse('account.unavailable', { harness: v.harness, ids: picked.noLogin.join(', ') });
    return picked.earliest
      ? refuse('account.all_spent_until', { harness: v.harness, until: picked.earliest })
      : refuse('account.all_spent', { harness: v.harness });
  }
  if (picked.code !== 0) return refuse('account.no_login', { harness: v.harness, account: '?' });

  let callArgs = null;
  let sandbox = implementer ? sandboxOf() : null;
  if (implementer && tool === 'antigravity') {
    sandbox = entry.sandbox ?? 'rede';
    const prep = await antigravityTask({ _: [folder], flags: { sandbox, model: v.model, harness: v.harness } }, ctx);
    if (prep.code !== 0) return { code: prep.code, messages: prep.messages };
    callArgs = prep.data.callArgs;
  }

  const now = ctx.now ? ctx.now() : new Date();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  // Antigravity ends a call on its first denied action: its terminal rules go before the prompt.
  const prompt = tool === 'antigravity' ? withRules(implementer ? 'implementer' : 'reader', v.prompt) : v.prompt;
  const st = {
    id: `${stamp}-${v.agent}-${randomBytes(3).toString('hex')}`,
    dir: join(root, RUN_DIR), root, startedAt: now.toISOString(),
    harness: v.harness, tool, bin, mode: implementer ? 'implementer' : 'reader', agent: v.agent, model: v.model, effort: v.effort ?? null,
    ...(origins ? { correction: plannedTask, origins } : {}),
    fast: (plan?.fast ?? entry.fast ?? ctx.config.fast) === true,
    isolated: inRatoeira(env) && tool !== 'codex',
    prompt, currentPrompt: prompt, folder, answer: resolve(ctx.cwd, v.answer), sandbox, callArgs,
    account: picked.account, accountEnv: picked.env, conversation: null, resumes: 0, attempt: 0,
    verify: v.verify === 'denial',
    // Only for `cost measure`: unlike `ent`, it writes no cost row.
    delivery: v.ent ? null : deliveryOfCall(resolve(ctx.cwd, v.answer), folder, v.agent, v.prompt),
    ent: v.ent ?? null, phase: v.phase ?? null, note: v.note ?? null, costFile, usage: { tokens: null, turns: null, seconds: null },
  };
  mkdirSync(st.dir, { recursive: true });
  if (implementer && tool === 'codex') {
    if (listStates(st.dir).some(s => s.folder === folder && s.codexBefore && s.status === 'running')) {
      return refuse('hrun.codex_busy', { folder });
    }
    st.codexBefore = prepareCodex(root, folder);
    if (!st.codexBefore) return refuse('hrun.codex_folder', { folder: join(folder, '.codex'), template: CODEX_RULES });
  }
  try { launch(st); } catch (e) {
    if (st.codexBefore) restoreCodex(st);
    throw e;
  }
  if (implementer || review) await transition(ctx, v.ent, plannedTask, implementer ? 'running' : 'reviewing');
  const effective = { model: st.model, effort: effort.effective };
  const plannedText = planned ? [planned.model, planned.effort].filter(Boolean).join(', ') : null;
  const data = { id: st.id, harness: st.harness, tool, agent: st.agent, mode: st.mode, account: st.account, folder, answer: st.answer, pid: st.pid, effective, planned };
  const messages = [{ key: 'hrun.started', params: { id: st.id, agent: st.agent, harness: st.harness, account: st.account } }];
  if (plannedText) messages.push({ key: 'hrun.effective', params: { model: effective.model, effort: effective.effort ?? '?', planned: plannedText } });
  return { code: 0, data, messages };
}

function readCalls(args, ctx) {
  const f = args.flags;
  if (f.calls === undefined) return [Object.fromEntries(CALL_KEYS.map((k) => [k, f[k]]).filter(([, x]) => x !== undefined))];
  if (typeof f.calls !== 'string' || CALL_KEYS.some((k) => f[k] !== undefined)) return null;
  let list;
  try { list = JSON.parse(readFileSync(resolve(ctx.cwd, f.calls), 'utf8')); } catch { return null; }
  if (!Array.isArray(list) || !list.length || list.some((c) => !c || typeof c !== 'object' || Array.isArray(c))) return null;
  // Only text values: a number (phase) is accepted as its text.
  return list.map((c) => Object.fromEntries(Object.entries(c).map(([k, x]) => [k, typeof x === 'number' ? String(x) : x])));
}

const validWait = f =>
  (f.max === undefined || (typeof f.max === 'string' && /^\d+$/.test(f.max.trim()) && Number(f.max) <= MAX_WAIT_SECONDS)) &&
  (f.de === undefined || typeof f.de === 'string');

async function start(args, ctx) {
  const f = args.flags;
  if (f.wait !== undefined && (f.wait !== true || !validWait(f) || f.id !== undefined || f.closed !== undefined)) return usageError();
  const calls = readCalls(args, ctx);
  if (!calls || args._.length) return usageError();
  // Only the call keys, each a text (a flag given without value arrives as `true`; twice, as a list).
  for (const c of calls) {
    if (Object.keys(c).some((k) => !CALL_KEYS.includes(k)) || Object.values(c).some((x) => typeof x !== 'string')) return usageError();
  }
  const root = mainCheckout(ctx.root) ?? ctx.root;
  // The state keeps the prompts and the account folders: never in a versioned file.
  const ignored = spawnSync('git', ['check-ignore', '-q', `${RUN_DIR}/x.json`], { cwd: root, stdio: 'ignore' }).status;
  if (ignored !== 0) {
    const refusal = { key: 'hrun.not_ignored', params: { path: '.baco/logs/' } };
    return { code: 1, data: { runs: [], refused: [refusal] }, messages: [refusal] };
  }
  const runs = [];
  const refused = [];
  const messages = [];
  let code = 0;
  for (const c of calls) {
    const r = await startOne(c, ctx, root);
    messages.push(...(r.messages ?? []));
    if (r.code === 0) runs.push(r.data);
    else {
      code = Math.max(code, r.code);
      refused.push(...(r.messages ?? []).map((m) => ({ key: m.key, params: m.params ?? {} })));
    }
  }
  // Leave partial launches visible immediately so the conductor can deal with a refusal.
  if (f.wait && !refused.length && runs.length) {
    const flags = { id: runs.map(r => r.id), all: true, max: f.max, de: f.de };
    const result = await waitRuns({ _: [], flags }, ctx);
    return { ...result, data: { runs, refused, ...result.data } };
  }
  return { code, data: { runs, refused }, messages };
}

// ---- wait ----

const linkOf = (chat, de) => `/portal/?chat=${chat}&de=${de}`;

// A wait may be killed after a switch but before printing any links. Save each chat before
// launching its replacement. A batch contains exactly the receipts returned, never a watermark:
// an overlapping wait can add a chat without an older acknowledgement clearing it.
const closeDir = (dir) => join(dir, `.conclude-${process.getuid?.() ?? 'local'}`);
const RECEIPT = /^[a-f0-9]{16}$/;

function queueClose(st, chat) {
  if (!chat) return;
  const dir = closeDir(st.dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, randomBytes(8).toString('hex'));
  writeFileSync(`${path}.tmp`, JSON.stringify({ id: st.id, chat }), { mode: 0o600, flag: 'wx' });
  renameSync(`${path}.tmp`, path);
}

function closeBatch(dir, ids, de) {
  const receipts = [];
  const links = new Set();
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    if (!RECEIPT.test(name)) continue;
    const raw = readText(join(dir, name));
    if (!raw) continue; // A concurrent wait may already have acknowledged it.
    const { id, chat } = JSON.parse(raw);
    if (ids.length && !ids.includes(id)) continue;
    receipts.push(name);
    links.add(linkOf(chat, de));
    if (receipts.length === 60) break;
  }
  return { conclude: [...links], concludeBatch: receipts.join('.') || null };
}

function addUsage(st, u) {
  for (const k of ['tokens', 'turns']) if (typeof u[k] === 'number') st.usage[k] = (st.usage[k] ?? 0) + u[k];
  if (typeof u.seconds === 'number' && st.usage.seconds === null) st.usage.seconds = u.seconds;
}

// What one finished attempt says about its account, from the answer of a call already made (no extra
// call): a call that wrote its answer verifies the account for the model; a quota or login failure
// drops that check (the mark itself was written above); a failure counts the attempt and the seconds
// it took as lost. Codex also tells how much is left in its session file: a window at 100 percent marks
// the account until that window resets. Never stops the run: the state file is a hint.
function recordAttempt(st, ctx, { outcome, failure, conversation, now, exit, notes }) {
  if (!st.account) return;
  const ended = Date.parse(exit?.at ?? '');
  const started = Date.parse(st.attemptAt ?? '');
  const seconds = Number.isFinite(ended) && Number.isFinite(started) && ended >= started ? (ended - started) / 1000 : 0;
  const base = { harness: st.harness, account: st.account, model: st.model, now };
  const bad = outcome === 'failed' || outcome === 'empty';
  if (outcome !== 'written') {
    recordAccountState(ctx.root, { ...base, failed: bad, seconds: bad ? seconds : 0, cleared: failure === 'quota' || failure === 'login' });
    return;
  }
  let remaining = null;
  if (st.tool === 'codex') {
    const env = ctx.env ?? process.env;
    const home = st.accountEnv?.CODEX_HOME || env.CODEX_HOME || join(env.BACO_HOME || env.HOME || '', '.codex');
    const limits = codexRateLimitsOf(home, conversation, now);
    if (limits) {
      remaining = limits.remaining;
      if (limits.blocked) {
        const mark = markSpent(ctx.root, { harness: st.harness, account: st.account, model: st.model, until: limits.until, now });
        if (mark.warning) notes.push(mark.warning);
        recordAccountState(ctx.root, { ...base, cleared: true });
        return;
      }
    }
  }
  recordAccountState(ctx.root, { ...base, ok: true, remaining });
}

// Reads what one finished attempt left and decides: resume, next account, or final.
async function settle(st, ctx) {
  const env = ctx.env ?? process.env;
  const now = ctx.now ? ctx.now() : new Date();
  st.usage ??= { tokens: null, turns: null, seconds: null };
  st.resumes ??= 0;
  const exit = readExit(st);
  const chatOf = (conv) => (conv && !st.isolated && inRatoeira(env) ? ratoeiraChat(RATOEIRA_AGENT[st.tool], conv) : null);
  const notes = [];
  let outcome;
  let conversation = null;
  let failure = null;
  let diagnostic = '';
  let error = null;
  let denied = [];
  let lost = false;

  if (!exit) {
    lost = true;
    outcome = 'failed';
    error = logTail(st) || null;
    conversation = recoverConversation(st);
  } else if (st.tool === 'antigravity') {
    let r = null;
    try { r = readHarnessAnswer(ctx, { path: st.raw, out: st.answer, harness: st.harness, model: st.model, agent: st.agent, account: st.account }); } catch { r = null; }
    if (!r || r.code === 65) {
      // No answer envelope: the tool died before printing one (its reason is in the log).
      outcome = 'failed';
      error = logTail(st) || exit.error || readText(st.raw).trim().slice(-300) || null;
      diagnostic = `${error ?? ''}\n${readText(st.raw).slice(-1000)}`;
      conversation = recoverConversation(st);
    } else {
      outcome = r.data.outcome;
      conversation = r.data.conversation ?? recoverConversation(st);
      failure = r.data.failure;
      error = r.data.error ?? null;
      denied = r.data.denied ?? [];
      addUsage(st, { tokens: r.data.tokens, turns: r.data.turns, seconds: r.data.seconds });
      notes.push(...r.messages.filter((m) => KEPT_NOTES.has(m.key)));
    }
  } else {
    let answer = readText(st.raw);
    let failed = exit.code !== 0;
    if (st.isolated && st.tool === 'claude-code') {
      let result;
      try { result = JSON.parse(answer); } catch { /* preserve plain CLI diagnostics */ }
      if (result?.type === 'result') {
        failed ||= result.is_error === true;
        answer = result.result ?? '';
        const u = result.usage;
        if (u) {
          const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          const cacheRead = u.cache_read_input_tokens ?? 0;
          const output = u.output_tokens ?? 0;
          const total = input + cacheRead + output;
          record(ctx, { ...st, conversation: st.sessionId, usage: { input, cacheRead, output, total }, turns: result.num_turns });
          addUsage(st, { tokens: total, turns: result.num_turns });
        }
      }
    }
    if (!failed && answer.trim()) {
      writeFileSync(st.answer, answer);
      outcome = 'written';
    } else {
      outcome = failed ? 'failed' : 'empty';
      error = logTail(st) || exit.error || answer.trim().slice(-300) || null;
      diagnostic = `${error ?? ''}\n${answer.slice(-1000)}`;
    }
    conversation = recoverConversation(st);
  }
  if (conversation) {
    st.conversation = conversation;
    // Every attempt's conversation, so `cost measure` names the role of each, after a resume or an
    // account switch too.
    st.conversations = [...new Set([...(Array.isArray(st.conversations) ? st.conversations : []), conversation])];
  }

  // An Antigravity envelope already went through harness-answer. Only mark raw failures here.
  if (diagnostic) {
    failure = classifyFailure(diagnostic);
    if ((failure === 'quota' || failure === 'login') && st.account) {
      const mark = markSpent(ctx.root, { harness: st.harness, account: st.account, model: st.model, login: failure === 'login',
        until: failure === 'quota' ? quotaUntil(diagnostic, now) : null, now });
      if (mark.warning) notes.push(mark.warning);
    }
  }
  const quota = failure === 'quota';
  const login = failure === 'login';
  recordAttempt(st, ctx, { outcome, failure, conversation, now, exit, notes });

  // A denial before any answer: resume the same conversation, at most twice; it is not concluded.
  if (outcome === 'denied' && !st.verify && st.resumes < MAX_RESUMES && conversation) {
    st.resumes += 1;
    st.conversation = conversation;
    st.currentPrompt = RESUME_PROMPT[st.mode];
    launch(st);
    return { final: false, events: [...notes, { key: 'hrun.resumed', params: { id: st.id, n: st.resumes, max: MAX_RESUMES, actions: denied.join(', ') || '?' } }] };
  }

  // Out of quota or logged out on a known account: the same call, brief unchanged, on the next one.
  let allSpent = false;
  if ((quota || login) && outcome !== 'written' && st.account && (!st.codexBefore || strictCodex(st))) {
    // Even a failed ledger write or a mark expiring mid-call must not start a retry loop.
    st.tried = [...(st.tried ?? []), st.account];
    let next;
    try {
      next = pickAccount({ config: ctx.config, harness: st.harness, model: st.model, root: ctx.root, env, now, tried: st.tried, isolate: inRatoeira(env), noMcp: st.tool === 'antigravity' && st.mode !== 'implementer' });
    } catch (e) {
      notes.push({ key: 'account.mirror_failed', params: { harness: st.harness, message: e.message } });
      next = { code: 1 };
    }
    if (next.code === 0) {
      queueClose(st, chatOf(conversation));
      const from = st.account;
      st.account = next.account;
      st.accountEnv = next.env;
      st.conversation = null;
      st.resumes = 0;
      st.currentPrompt = st.prompt;
      launch(st);
      const events = [...notes, { key: login ? 'hrun.switched_login' : 'hrun.switched', params: { id: st.id, harness: st.harness, from, to: next.account } }];
      return { final: false, events };
    }
    allSpent = next.code === 2;
    if (allSpent && next.noLogin.length) notes.push({ key: 'account.unavailable', params: { harness: st.harness, ids: next.noLogin.join(', ') } });
  }

  queueClose(st, chatOf(conversation));
  let cleaned = st.codexBefore ? restoreCodex(st) : null;
  if (cleaned === false) {
    outcome = 'failed';
    notes.push({ key: 'hrun.codex_changed', params: { folder: st.folder } });
  }
  if (st.mode === 'implementer' && st.tool === 'antigravity') {
    const c = await antigravityTask({ _: [st.folder], flags: { clean: true } }, ctx);
    cleaned = c.code === 0;
  }
  // When the CLI does not provide usage directly, read all attempts from transcripts
  // (left empty when none is found), the seconds from the start of the call to the end of the last attempt.
  if (st.tool !== 'antigravity') {
    if (st.usage.tokens === null) st.usage.tokens = runTokens(st, env, now.getTime());
    const ended = Date.parse(exit?.at ?? ''), started = Date.parse(st.startedAt ?? '');
    if (st.usage.seconds === null && Number.isFinite(ended) && Number.isFinite(started) && ended >= started) st.usage.seconds = Math.round((ended - started) / 1000);
  }
  let costRecorded = false;
  if (st.costFile) {
    const md = existsSync(st.costFile) ? readFileSync(st.costFile, 'utf8') : null;
    // A call started before --note was required still gets a described row.
    const note = [st.note ?? `${st.agent} em ${st.harness}`, st.resumes ? `${st.resumes} retomada(s)` : null, outcome === 'written' ? null : outcome].filter(Boolean).join('; ');
    writeFileSync(st.costFile, appendCost(md, {
      ent: st.ent, timestamp: formatTimestamp(now, personZone(ctx.root)), phase: st.phase, agent: st.agent, model: st.model, effort: EFFORT[st.effort] ?? st.effort,
      turns: st.usage.turns, tokens: st.usage.tokens, seconds: st.usage.seconds, note, harness: st.harness,
    }));
    costRecorded = true;
  }
  // Same event as harness-answer writes, so baco progress shows the call with no hand-written line.
  if (st.ent) {
    const task = TASK_IN.exec(st.note ?? '')?.[1] ?? TASK_IN.exec(st.answer ?? '')?.[1] ?? null;
    recordEvent(st.folder ?? ctx.root, st.ent, { task, kind: 'harness-answer', code: 0, detail: { outcome, agent: st.agent, harness: st.harness } }, now);
  }
  st.status = 'done';
  st.outcome = outcome;
  st.lost = lost;
  st.finishedAt = now.toISOString();
  writeState(st);
  const result = {
    id: st.id, harness: st.harness, tool: st.tool, agent: st.agent, model: st.model, mode: st.mode, account: st.account, outcome,
    answer: st.answer, resumes: st.resumes, tokens: st.usage.tokens, turns: st.usage.turns, seconds: st.usage.seconds,
    verify: Boolean(st.verify), failure, quota, login, allSpent, lost, error, denied, cleaned, costRecorded, folder: st.folder,
  };
  return { final: true, result, events: notes };
}

function finishedMessages(f) {
  const base = { id: f.id, agent: f.agent, harness: f.harness };
  const out = [];
  // Codex and Claude Code report no usage here: baco cost measure reads it from their sessions.
  if (f.outcome === 'written' && f.tokens === null) out.push({ key: 'hrun.written_plain', params: { ...base, answer: f.answer } });
  else if (f.outcome === 'written') out.push({ key: 'hrun.written', params: { ...base, answer: f.answer, tokens: f.tokens, turns: f.turns ?? '?', seconds: f.seconds ?? '?' } });
  else if (f.lost) out.push({ key: 'hrun.lost', params: base });
  else if (f.outcome === 'denied' && f.verify) out.push({ key: 'hrun.denied_verify', params: base });
  else if (f.outcome === 'denied') out.push({ key: 'hrun.denied_final', params: { ...base, max: MAX_RESUMES } });
  else if (f.outcome === 'empty') out.push({ key: 'hrun.empty', params: base });
  else out.push({ key: 'hrun.failed', params: { ...base, error: f.error ? `: ${f.error}` : '' } });
  if (f.failure === 'model' || f.failure === 'effort') out.push({ key: `account.invalid_${f.failure}`, params: base });
  if (f.allSpent) out.push({ key: 'hrun.all_spent', params: { harness: f.harness } });
  if (f.login) out.push({ key: 'hrun.login', params: { harness: f.harness, account: f.account } });
  if (f.tool === 'antigravity' && f.cleaned) out.push({ key: 'hrun.cleaned', params: { folder: f.folder } });
  if (f.tool === 'antigravity' && f.cleaned === false) out.push({ key: 'hrun.not_cleaned', params: { folder: f.folder } });
  if (f.costRecorded) out.push({ key: 'hrun.cost', params: { id: f.id } });
  return out;
}

async function waitRunsCore(args, ctx) {
  const f = args.flags;
  if (args._.length) return usageError();
  if (!validWait(f) || (f.all !== undefined && (f.all !== true || !f.id))) return usageError();
  const max = Number(f.max ?? DEFAULT_WAIT_SECONDS);
  const ids = [].concat(f.id ?? []);
  if (ids.some((x) => typeof x !== 'string' || !NAME.test(x))) return usageError();
  const de = f.de ?? '';
  const root = mainCheckout(ctx.root) ?? ctx.root;
  const dir = join(root, RUN_DIR);
  const local = inRatoeira(ctx.env ?? process.env);
  if (f.closed !== undefined) {
    if (!local || typeof f.closed !== 'string') return usageError();
    const receipts = f.closed.split('.');
    if (receipts.length > 60 || receipts.some((r) => !RECEIPT.test(r))) return usageError();
    for (const receipt of receipts) rmSync(join(closeDir(dir), receipt), { force: true });
  }
  const pending = () => listStates(dir).filter((s) => s.status === 'running' && (!ids.length || ids.includes(s.id)));
  const deadline = Date.now() + max * 1000;
  const finished = [];
  const events = [];
  for (;;) {
    const active = pending();
    if (!active.length) break;
    for (const st of active) {
      if (!ended(st) || !claim(st)) continue;
      const r = await settle(st, ctx);
      events.push(...r.events);
      if (r.final) finished.push(r.result);
    }
    const left = deadline - Date.now();
    if ((!f.all && finished.length) || left <= 0 || !pending().length) break;
    await sleep(Math.min(POLL_MS, left));
  }
  const running = pending().map((s) => ({ id: s.id, agent: s.agent, harness: s.harness, startedAt: s.startedAt, attempt: s.attempt }));
  const messages = [];
  const { conclude, concludeBatch } = local ? closeBatch(closeDir(dir), ids, de) : { conclude: [], concludeBatch: null };
  // The conclude line goes first: a conductor that reads only the first line still sees it.
  if (conclude.length) messages.push({ key: de ? 'hrun.conclude' : 'hrun.conclude_de', params: { batch: concludeBatch, links: JSON.stringify(conclude) } });
  else if (!finished.length && !running.length) messages.push({ key: 'hrun.nothing', params: {} });
  for (const r of finished) messages.push(...finishedMessages(r));
  messages.push(...events);
  if (running.length) {
    messages.push({ key: finished.length ? 'hrun.still_running' : 'hrun.waiting', params: { n: running.length, ids: running.map((s) => s.id).join(', '), max } });
  }
  return { code: running.length && (f.all || !finished.length) ? 2 : 0, data: { finished, running, events, conclude, concludeBatch }, messages };
}

// A `--max` below the floor would turn one wait into a loop of calls: it becomes the default wait,
// and the output says so (lib/waitfloor.mjs). Also reached by `start --wait`.
async function waitRuns(args, ctx) {
  const f = args.flags;
  let raisedFrom = null;
  let flags = f;
  if (typeof f.max === 'string' && /^\d+$/.test(f.max.trim()) && Number(f.max) <= MAX_WAIT_SECONDS) {
    const r = raiseWait(Number(f.max), DEFAULT_WAIT_SECONDS, ctx.env ?? process.env);
    if (r.raisedFrom !== null) { raisedFrom = r.raisedFrom; flags = { ...f, max: String(r.max) }; }
  }
  const res = await waitRunsCore({ ...args, flags }, ctx);
  if (raisedFrom === null || res.code >= 64) return res;
  return { ...res, data: { ...res.data, maxRaisedFrom: raisedFrom },
    messages: [{ key: 'hrun.max_raised', params: { asked: raisedFrom, min: waitFloor(ctx.env ?? process.env), used: DEFAULT_WAIT_SECONDS } }, ...res.messages] };
}

// Final independent audit of all auxiliary sessions (including failed and lost ones).
function auditRuns(args, ctx) {
  const f = args.flags;
  if (args._.length) return usageError();
  if (f.ent !== undefined && (typeof f.ent !== 'string' || !ENT_ID.test(f.ent))) return usageError();
  if (f.de !== undefined && typeof f.de !== 'string') return usageError();
  const root = mainCheckout(ctx.root) ?? ctx.root;
  const dir = join(root, RUN_DIR);
  const env = ctx.env ?? process.env;
  const local = inRatoeira(env);
  const de = f.de ?? '';
  const states = listStates(dir).filter((s) => !f.ent || s.ent === f.ent);
  const recoveredLinks = [];
  for (const st of states) {
    const conv = recoverConversation(st);
    if (conv && !st.conversation) {
      st.conversation = conv;
      writeState(st);
    }
    if (local && !st.isolated && conv && (st.lost || st.outcome === 'failed' || st.outcome === 'empty')) {
      const link = ratoeiraChat(RATOEIRA_AGENT[st.tool], conv);
      if (link) recoveredLinks.push({ id: st.id, link });
    }
  }
  const { conclude, concludeBatch } = local ? closeBatch(closeDir(dir), [], de) : { conclude: [], concludeBatch: null };
  const linkSet = new Set(conclude);
  const withDe = (link) => (de && !/[?&]de=/.test(link) ? `${link}&de=${encodeURIComponent(de)}` : link);
  for (const { link } of recoveredLinks) linkSet.add(withDe(link));
  const allConclude = [...linkSet];
  const sessions = states.map((s) => ({
    id: s.id, ent: s.ent ?? null, agent: s.agent, harness: s.harness, tool: s.tool,
    status: s.status, outcome: s.outcome ?? null, lost: Boolean(s.lost), conversation: s.conversation ?? null,
  }));
  const failed = sessions.filter((s) => s.outcome === 'failed' || s.outcome === 'empty').length;
  const lostCount = sessions.filter((s) => s.lost).length;
  const running = sessions.filter((s) => s.status === 'running').length;
  const messages = [];
  if (allConclude.length) {
    messages.push({ key: de ? 'hrun.conclude' : 'hrun.conclude_de', params: { batch: concludeBatch ?? 'audit', links: JSON.stringify(allConclude) } });
    messages.push({ key: 'hrun.audit_pending', params: { total: sessions.length, failed, lost: lostCount, running, pending: allConclude.length } });
  } else {
    messages.push({ key: 'hrun.audit_clean', params: { total: sessions.length } });
  }
  return { code: 0, data: { total: sessions.length, failed, lost: lostCount, running, conclude: allConclude, concludeBatch, sessions }, messages };
}

export async function run(args, ctx) {
  const [sub, ...rest] = args._;
  if (sub === 'start') return start({ ...args, _: rest }, ctx);
  if (sub === 'wait') return waitRuns({ ...args, _: rest }, ctx);
  if (sub === 'audit') return auditRuns({ ...args, _: rest }, ctx);
  return usageError();
}
