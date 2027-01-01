#!/usr/bin/env node
// PreToolUse (AskUserQuestion/ask_question, Bash/run_command, Edit|Write|NotebookEdit) and Stop
// hook: keeps an autonomous delivery (or stage) from stopping in the middle on a question, a
// premature turn end, a chained external AI tool call, a permissions.ask prompt, or a `.claude/`
// edit. While a delivery's progresso.md (or `.baco/logs/retomada/<etapa>.md` for a stage) says
// `Execução autônoma: sim` and `Situação: rodando`:
// - the conductor may not ask a blocking question nor end its turn (in Antigravity, only on
//   `NO_TOOL_CALL`; user cancel, error and limits are left alone);
// - in Claude Code, neither the conductor nor its subagents may run a Bash/Edit/Write call that
//   matches `permissions.ask` or edit `.claude/`, which would block unattended on a human prompt;
//   nor an `rm` with a variable in its target (Claude Code's removal check asks a person in every
//   mode); and, when the session is not in bypass (`permission_mode` auto, default or acceptEdits,
//   as a Ratoeira conversation opened by another one is), nor a `sudo` or `ssh` call, which tends to
//   become a permission card nobody answers.
// In any BACO project (even before `Situação: rodando`, e.g. phase 4 checks or phase 6 section 1A),
// a Bash/run_command call to another AI tool (`antigravity`/`agy`, `codex exec`, `opencode run`,
// `claude -p`, and `baco harness-run start` or `review-task --start`, which start them) must run alone (at most
// `cd <dir> &&` before it), never chained with `;`, `&&` after the call, `||`, `|`, newlines or shell
// loops, which break sandbox exceptions and falsely trigger `permissions.ask` rules. Also in any BACO
// project, `baco harness-answer` and `baco harness-run wait` must run with their output whole (no
// pipe after them, no redirection of their stdout): their lines say what to do next, such as the
// Ratoeira conversations to conclude.
// In the Ratoeira, a conductor that handed its run over at a switch (named in `Trocas de conversa` or
// as "(antes: ...)" in `Conversa condutora`) and is woken afterwards by something other than the
// person (the end of a background command, a subagent's result, another conversation's message) does
// no work: its Stop is blocked once per wake-up until it concludes itself, and in Claude Code its
// Bash and file edits are denied.
// Fails open: any error allows and exits 0.
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseRetomada } from '../skills/baco-sdd/scripts/ops/commands/check-stalled.mjs';
import { activeCalls, localFinish } from '../skills/baco-sdd/scripts/core/lib/activity.mjs';
import { validTables } from '../skills/baco-sdd/scripts/core/commands/plan-summary.mjs';
import { mainCheckout } from '../skills/baco-sdd/scripts/core/lib/git.mjs';
import { readState, STATE_DIR } from '../skills/baco-sdd/scripts/core/lib/state.mjs';
import { hookStateDir, sessionStateFile } from '../skills/baco-sdd/scripts/ops/lib/hookrules.mjs';
import { isMainModule } from '../skills/baco-sdd/scripts/core/lib/entrypoint.mjs';
import { inRatoeira } from '../skills/baco-sdd/scripts/ops/lib/ratoeira.mjs';
import { readHookInput, preToolAnswer, stopAnswer } from './host.mjs';

export const STOP_BLOCK_LIMIT = 3;
export const STOP_HOURLY_LIMIT = 10;
const HOUR_MS = 60 * 60 * 1000;
const ALLOW = null;
const SESSION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ASK_TOOL = {
  claude: /^AskUserQuestion$/,
  antigravity: /^ask_question$/,
  codex: /(?:^|\.|__)(?:request_user_input(?:_async)?|message_user)$/,
};
const SHELL_TOOL = { claude: 'Bash', antigravity: 'run_command', codex: 'Bash' };
const CLAUDE_EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const ANTIGRAVITY_INFO_ARGS = new Set(['--version', '-v', '--help', '-h', 'models', 'plugin', 'plugins', 'auth', 'login', 'logout', 'config']);
const SHELL_PREFIX_WORDS = new Set(['do', 'then', 'else', 'elif', 'if', '!', '{', '(']);
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

// The BACO project the folder belongs to, in the main checkout: the nearest folder with
// .baco/config.yaml from `cwd` up to the top of its git work tree, mapped from a worktree to the
// same place in the main checkout (git's common dir is the main repo's .git).
function projectRoot(cwd) {
  if (!cwd) return null;
  let top;
  try { top = git(['rev-parse', '--show-toplevel'], cwd); } catch { return null; }
  let dir = resolve(cwd);
  while (!existsSync(join(dir, '.baco', 'config.yaml'))) {
    if (dir === top || dirname(dir) === dir) return null;
    dir = dirname(dir);
  }
  const common = git(['rev-parse', '--git-common-dir'], cwd);
  const mainTop = dirname(isAbsolute(common) ? common : resolve(cwd, common));
  const main = join(mainTop, relative(top, dir));
  return existsSync(join(main, '.baco', 'config.yaml')) ? main : dir;
}

function docsRoot(root) {
  try {
    const m = /^docs_root:\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/m.exec(readFileSync(join(root, '.baco', 'config.yaml'), 'utf8'));
    if (m) return m[1].trim();
  } catch { /* default */ }
  return 'docs';
}

// The conductor is the first session id in the field; a field without one is compared whole.
function isConductor(field, session) {
  if (!field || !session) return false;
  const first = SESSION_ID.exec(field);
  return first ? first[0].toLowerCase() === session.toLowerCase() : field.includes(session);
}

const isRunning = (info) => info.autonomous && /^rodando(?:\b|$)/.test(info.status ?? '');
const isHandoffPending = (info) => info.autonomous && /^parado para conversa nova(?:\b|$)/.test(info.status ?? '');
const matchesStatus = (info, includeHandoff, anyStatus = false) =>
  isRunning(info) || (includeHandoff && isHandoffPending(info)) || (anyStatus && info.autonomous);

// Splits a shell command into top-level segments and the operators between them, respecting single
// quotes, double quotes, backslash escapes, comments and redirections (`>&`, `&>`, `>|`).
export function splitShellSegments(command) {
  const rawSegments = [];
  const rawOps = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) { cur += ch + next; i++; continue; }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && next !== undefined) { cur += ch + next; i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === '#' && (cur === '' || /\s$/.test(cur))) {
      while (i < command.length && command[i] !== '\n') i++;
      if (i < command.length && command[i] === '\n') { rawSegments.push(cur); rawOps.push('\n'); cur = ''; }
      continue;
    }
    if (ch === '&' && next === '&') { rawSegments.push(cur); rawOps.push('&&'); cur = ''; i++; continue; }
    if (ch === '|' && next === '|') { rawSegments.push(cur); rawOps.push('||'); cur = ''; i++; continue; }
    if (ch === ';' || ch === '\n') { rawSegments.push(cur); rawOps.push(ch); cur = ''; continue; }
    if (ch === '|') {
      // `>|` is shell noclobber redirection, not a pipe.
      if (cur.endsWith('>')) { cur += ch; continue; }
      rawSegments.push(cur); rawOps.push('|'); cur = ''; continue;
    }
    if (ch === '&') {
      // Redirections `>&`, `<&`, `&>` keep `&` inside the current segment.
      if (cur.endsWith('>') || cur.endsWith('<') || next === '>') { cur += ch; continue; }
      rawSegments.push(cur); rawOps.push('&'); cur = ''; continue;
    }
    cur += ch;
  }
  rawSegments.push(cur);
  const segments = [];
  const operators = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i].trim();
    if (!seg) continue;
    if (segments.length > 0) operators.push(rawOps[i - 1] ?? ';');
    segments.push(seg);
  }
  return { segments, operators };
}

function tokenizeSegment(segment) {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) { cur += next; i++; continue; }
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\' && next !== undefined) { cur += next; inToken = true; i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(cur); cur = ''; inToken = false; }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function externalHarnessOf(segment) {
  const tokens = tokenizeSegment(segment);
  let i = 0;
  while (i < tokens.length && (SHELL_PREFIX_WORDS.has(tokens[i]) || ENV_ASSIGN.test(tokens[i]))) i++;
  if (i >= tokens.length) return null;
  const prog = basename(tokens[i]);
  const args = tokens.slice(i + 1);
  if (prog === 'antigravity' || prog === 'agy') {
    const first = args[0];
    if (!first || ANTIGRAVITY_INFO_ARGS.has(first)) return null;
    return prog;
  }
  if (prog === 'codex' && args[0] === 'exec') return 'codex exec';
  if (prog === 'opencode' && args[0] === 'run') return 'opencode run';
  if (prog === 'claude' && args.some((a) => a === '-p' || a === '--print')) return 'claude -p';
  // `baco harness-run start` starts those same calls: it runs alone too, so the sandbox exception
  // written for it in Claude Code (`node *baco.mjs harness-run start *`) matches.
  const after = engineCommandEnd(tokens, i, 'harness-run');
  if (after !== -1 && tokens[after] === 'start') return 'baco harness-run start';
  // `baco review-task ... --start` starts the reviewer through that same harness-run.
  const review = engineCommandEnd(tokens, i, 'review-task');
  if (review !== -1 && tokens.slice(review).includes('--start')) return 'baco review-task --start';
  return null;
}

// When tokens[i] runs the engine (`baco`, `baco.mjs`, `node .../baco.mjs` or a variable such as
// `$B`) with the command `name`, the index of the word after `name`; otherwise -1.
function engineCommandEnd(tokens, i, name) {
  const prog = tokens[i] ?? '';
  if (basename(prog) === 'node') return /baco\.mjs$/.test(tokens[i + 1] ?? '') && tokens[i + 2] === name ? i + 3 : -1;
  return (basename(prog) === 'baco' || basename(prog) === 'baco.mjs' || prog.startsWith('$')) && tokens[i + 1] === name ? i + 2 : -1;
}

function isSimpleCd(segment) {
  if (/[<>`$()]/.test(segment)) return false;
  const tokens = tokenizeSegment(segment);
  if (tokens[0] !== 'cd') return false;
  return tokens.length === 2 || (tokens.length === 3 && tokens[1] === '--');
}

// Returns the harness name when a shell command invokes another AI tool together with other
// commands, a pipe, a loop or `&&` after the call (only a standalone call, or `cd <dir> && <call>`,
// is allowed); null otherwise.
export function findChainedHarness(command) {
  if (!command) return null;
  const { segments, operators } = splitShellSegments(command);
  const harnessIdx = [];
  let harnessName = null;
  for (let i = 0; i < segments.length; i++) {
    const h = externalHarnessOf(segments[i]);
    if (h) { harnessIdx.push(i); if (!harnessName) harnessName = h; }
  }
  if (harnessIdx.length === 0) return null;
  if (harnessIdx.length === 1 && segments.length === 1) return null;
  if (harnessIdx.length === 1 && harnessIdx[0] === 1 && segments.length === 2 && operators[0] === '&&' && isSimpleCd(segments[0])) {
    return null;
  }
  return harnessName;
}

const GIT_OPT_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);
function isGitPushSegment(segment) {
  const p = programOf(segment);
  if (!p || p.prog !== 'git') return false;
  for (let i = 0; i < p.args.length; i++) {
    const a = p.args[i];
    if (GIT_OPT_WITH_VALUE.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    return a === 'push';
  }
  return false;
}

// `git push` must run alone (at most `cd <dir> && git push ...`), never chained with other commands
// such as `&& gh pr create --base main`, which makes patterns like `Bash(git push*main*)` match
// accidentally and stall an autonomous run on a human prompt.
export function findChainedGitPush(command) {
  if (!command || !/\bgit\b/.test(command) || !/\bpush\b/.test(command)) return false;
  const { segments, operators } = splitShellSegments(command);
  const pushIdx = [];
  for (let i = 0; i < segments.length; i++) if (isGitPushSegment(segments[i])) pushIdx.push(i);
  if (pushIdx.length === 0) return false;
  if (pushIdx.length === 1 && segments.length === 1) return false;
  if (pushIdx.length === 1 && pushIdx[0] === 1 && segments.length === 2 && operators[0] === '&&' && isSimpleCd(segments[0])) {
    return false;
  }
  return true;
}

// True when a segment runs `baco harness-answer` or `baco harness-run wait` (the engine called as
// `baco`, `node .../baco.mjs` or through a variable such as `$B`): the command word right after the
// program word. Both print what to do next (the conversations to conclude, a spent account, a resume).
function runsHarnessAnswer(segment) {
  const tokens = tokenizeSegment(segment);
  let i = 0;
  while (i < tokens.length && (SHELL_PREFIX_WORDS.has(tokens[i]) || ENV_ASSIGN.test(tokens[i]))) i++;
  if (engineCommandEnd(tokens, i, 'harness-answer') !== -1) return true;
  const review = engineCommandEnd(tokens, i, 'review-task');
  if (review !== -1) return tokens.slice(review).includes('--start') && tokens.slice(review).includes('--wait');
  const after = engineCommandEnd(tokens, i, 'harness-run');
  return after !== -1 && (tokens[after] === 'wait' ||
    (tokens[after] === 'start' && tokens.slice(after + 1).includes('--wait')));
}

// Redirections that hide stdout: `>`, `>>`, `1>`, `&>`, `>|` (with or without the file glued on);
// `2>&1`, `2>file` and input redirections leave stdout where it was.
function hidesStdout(segment) {
  const text = ` ${segment} `
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, ' ')
    .replace(/\s2>&1(?=\s)/g, ' ')
    .replace(/\s2>>?\s*\S+/g, ' ');
  return /\s(?:1|&)?>/.test(text);
}

// True when `baco harness-answer` or `baco harness-run wait` runs with its output piped into another
// command or its stdout redirected away from the conductor.
export function findFilteredHarnessAnswer(command) {
  if (!command || !/harness-(?:answer|run)|review-task/.test(command)) return false;
  const { segments, operators } = splitShellSegments(command);
  for (let i = 0; i < segments.length; i++) {
    if (!runsHarnessAnswer(segments[i])) continue;
    if (operators[i] === '|') return true;
    if (hidesStdout(segments[i])) return true;
  }
  return false;
}

// The program a segment runs, past prefix words, variable assignments and wrappers such as
// `timeout 60`, `nice -n 5` or `env FOO=1`, with its arguments.
const WRAPPERS = new Set(['timeout', 'nice', 'ionice', 'env', 'nohup', 'command', 'exec', 'time', 'stdbuf']);
function programOf(segment) {
  const tokens = tokenizeSegment(segment);
  let i = 0;
  for (;;) {
    while (i < tokens.length && (SHELL_PREFIX_WORDS.has(tokens[i]) || ENV_ASSIGN.test(tokens[i]))) i++;
    const word = basename(tokens[i] ?? '');
    if (!WRAPPERS.has(word)) break;
    i++;
    if (word === 'nice' && tokens[i] === '-n') i += 2;
    while (i < tokens.length && tokens[i].startsWith('-')) i++;
    if (word === 'timeout' && /^\d/.test(tokens[i] ?? '')) i++;
  }
  if (i >= tokens.length) return null;
  return { prog: basename(tokens[i]), args: tokens.slice(i + 1) };
}

// Modes in which Claude Code may show a permission card (auto mode sends to the person what its
// classifier does not decide). bypassPermissions and dontAsk never show one.
const CARD_MODES = new Set(['auto', 'default', 'acceptEdits']);

// `sudo` or `ssh` anywhere in the command: the calls that became a card nobody answered at night.
export function findCardProneCommand(command) {
  if (!command) return null;
  for (const s of splitShellSegments(command).segments) {
    const p = programOf(s);
    if (p && (p.prog === 'sudo' || p.prog === 'ssh')) return p.prog;
  }
  return null;
}

// `rm` whose target holds a variable: Claude Code's built-in removal check asks a person for it in
// every mode, bypass included, because an empty variable could turn it into `rm -rf /`.
export function findRmWithVariable(command) {
  if (!command || !command.includes('rm')) return false;
  return splitShellSegments(command).segments.some((s) => {
    const p = programOf(s);
    return p?.prog === 'rm' && p.args.some((a) => !a.startsWith('-') && a.includes('$'));
  });
}

const cardProneReason = (run, prog, mode) => `BACO, execução autônoma (${run.id}): esta conversa roda no modo "${mode}" do Claude Code, não em Bypass (na Ratoeira, a conversa aberta por outra nasce no modo padrão dela, sem herdar o Bypass da que abriu). Nesse modo, um comando com ${prog} costuma virar um cartão de permissão para a pessoa, e a entrega fica parada esperando, às vezes horas. Não rode agora nem tente contornar. Registre em "## Esperando a pessoa" o comando exato, o motivo e o que ele destrava (Tipo "ação no servidor"), e siga com o que não depende dele. Ele roda quando a pessoa estiver presente ou numa conversa em Bypass. Passos assim (chave, .env, servidor) ficam no começo da execução, enquanto a pessoa ainda acompanha.${handoffStatusNote(run)}`;

const rmVariableReason = (run) => `BACO, execução autônoma (${run.id}): "rm" com variável no alvo cai numa trava do Claude Code que pede o ok de uma pessoa em qualquer modo, Bypass inclusive (uma variável vazia viraria "rm -rf /"), e sem ninguém olhando o pedido expira e o comando é recusado. Para tirar a pasta de uma tarefa juntada, use "baco worktree-remove <pasta>": ele apaga só os arquivos vazios conhecidos e roda "git worktree remove" sem forçar. Para outro arquivo, escreva o caminho por extenso, sem variável.${handoffStatusNote(run)}`;

const filteredAnswerReason ='BACO: rode o "baco harness-answer", o "baco harness-run wait" e o "baco review-task --start --wait" sozinhos e sem filtro, lendo a saída inteira (sem "| head", "| tail", "| grep", "| cut" e sem "> arquivo"; "2>&1" pode). As linhas deles dizem o que fazer em seguida: na Ratoeira, quais conversas concluir com os links prontos; numa cota esgotada, a próxima conta; numa negação, a retomada. Cortar a saída já deixou conversas abertas numa entrega real.';

function escapeRegExp(s) {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchBashPattern(pattern, cmd) {
  const trimmed = cmd.trim();
  if (pattern.endsWith(':*')) {
    const base = pattern.slice(0, -2);
    return new RegExp(`^${escapeRegExp(base)}(?:\\s[\\s\\S]*)?$`).test(trimmed);
  }
  const re = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('[\\s\\S]*')}$`);
  return re.test(trimmed);
}

function matchFilePattern(pattern, candidates) {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const re = new RegExp(`^${norm.split('*').map(escapeRegExp).join('[\\s\\S]*')}$`);
  return candidates.some((c) => re.test(c));
}

function readAskRules(root, home = homedir(), env = process.env) {
  const userDir = env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : join(home, '.claude');
  const files = [join(root, '.claude', 'settings.local.json'), join(root, '.claude', 'settings.json'), join(userDir, 'settings.json')];
  const rules = [];
  for (const f of files) {
    try {
      const askList = JSON.parse(readFileSync(f, 'utf8'))?.permissions?.ask;
      if (Array.isArray(askList)) {
        for (const r of askList) if (typeof r === 'string' && r.trim() && !rules.includes(r.trim())) rules.push(r.trim());
      }
    } catch { /* fail open */ }
  }
  return rules;
}

// Leading `VAR=value` assignments (quoted or bare) of one command, removed: Claude Code matches ask
// and deny rules past any of them (an account prefix such as `HOME='...' antigravity ...`).
const LEADING_ASSIGNMENTS = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"]*)\s+)+/;
const withoutAssignments = (s) => s.trim().replace(LEADING_ASSIGNMENTS, '');

export function findMatchingAskRule(root, cwd, tool, { command, filePath }, home = homedir(), env = process.env) {
  const rules = readAskRules(root, home, env);
  if (!rules.length) return null;
  const raw = tool === 'Bash' && command ? [command.trim(), ...splitShellSegments(command).segments] : [];
  const segments = [...new Set(raw.flatMap((s) => [s, withoutAssignments(s)]))];
  const fileCandidates = [];
  if (CLAUDE_EDIT_TOOLS.has(tool) && filePath) {
    const abs = resolve(cwd || root, filePath).replace(/\\/g, '/');
    const rel = relative(root, abs).replace(/\\/g, '/');
    fileCandidates.push(abs, filePath.replace(/\\/g, '/'));
    if (rel && !rel.startsWith('..')) fileCandidates.push(rel);
  }
  for (const rule of rules) {
    if (rule === tool) return rule;
    const m = /^([A-Za-z0-9_]+)\(([\s\S]+)\)$/.exec(rule);
    if (!m || m[1] !== tool) continue;
    if (tool === 'Bash' && segments.some((s) => matchBashPattern(m[2], s))) return rule;
    if (CLAUDE_EDIT_TOOLS.has(tool) && fileCandidates.length && matchFilePattern(m[2], fileCandidates)) return rule;
  }
  return null;
}

function isClaudeConfigPath(filePath, cwd, root, home = homedir(), env = process.env) {
  if (!filePath) return false;
  const target = resolve(cwd || root, filePath).replace(/\\/g, '/');
  if (/(?:^|\/)\.claude(?:\/|$)/.test(target)) return true;
  if (env.CLAUDE_CONFIG_DIR) {
    const cfg = resolve(env.CLAUDE_CONFIG_DIR).replace(/\\/g, '/').replace(/\/+$/, '');
    if (target === cfg || target.startsWith(`${cfg}/`)) return true;
  }
  const userClaude = resolve(home, '.claude').replace(/\\/g, '/').replace(/\/+$/, '');
  return target === userClaude || target.startsWith(`${userClaude}/`);
}

// The host's own memory (Claude Code's auto memory, `<config>/projects/<project>/memory/`): what is
// written there only this host sees, in this account. A conductor's lesson belongs to the project.
function isHostMemoryPath(filePath, cwd, root, home = homedir(), env = process.env) {
  if (!filePath) return false;
  const target = resolve(cwd || root, filePath).replace(/\\/g, '/');
  const bases = [env.CLAUDE_CONFIG_DIR, join(home, '.claude')].filter(Boolean).map((b) => resolve(b).replace(/\\/g, '/').replace(/\/+$/, ''));
  return bases.some((b) => target.startsWith(`${b}/projects/`) && /\/projects\/[^/]+\/memory(?:\/|$)/.test(target.slice(b.length)));
}

// The running autonomous delivery this session conducts, or null. With `includeHandoff`, also
// matches `Situação: parado para conversa nova` so a new conductor that recorded its link but
// forgot to flip Situação to `rodando` stays protected from human permission prompts.
export function conductedDelivery(cwd, session, { includeHandoff = false, anyStatus = false } = {}) {
  if (!cwd || !session) return null;
  const root = projectRoot(cwd);
  if (!root) return null;
  const stateDir = join(mainCheckout(root) ?? root, STATE_DIR);
  if (existsSync(stateDir)) {
    for (const f of readdirSync(stateDir)) {
      const m = /^(ENT-\d{3})\.json$/.exec(f);
      if (!m) continue;
      let st;
      try { st = readState(root, m[1]); } catch { continue; }
      if (!st || !isConductor(st.conductor?.session_id, session)) continue;
      const running = st.status === 'running';
      const handoff = st.status === 'handoff';
      const matches = running || (includeHandoff && handoff) || (anyStatus && st.status !== 'done');
      if (!matches) continue;
      return { kind: 'delivery', id: m[1], root, handoffPending: !running, fromState: true };
    }
  }
  const base = join(root, docsRoot(root), 'entregas');
  if (!existsSync(base)) return null;
  for (const d of readdirSync(base, { withFileTypes: true })) {
    const m = /^(ENT-\d{3})-/.exec(d.name);
    if (!m || !d.isDirectory()) continue;
    const file = join(base, d.name, 'progresso.md');
    if (!existsSync(file)) continue;
    const info = parseRetomada(readFileSync(file, 'utf8'));
    if (!matchesStatus(info, includeHandoff, anyStatus) || !isConductor(info.conductor, session)) continue;
    if (!anyStatus && localFinish(root, m[1], file)) continue;
    return { kind: 'delivery', id: m[1], root, handoffPending: !isRunning(info) };
  }
  return null;
}

// The stage outside a delivery (a spec, the architecture, ...) whose autonomous stretch this session
// conducts, or null. Its state is `.baco/logs/retomada/<etapa>.md` in the main checkout, with the same
// `## Retomada` fields as progresso.md (template retomada-etapa.md; dispatch.md, section 4).
export function conductedStage(cwd, session, { includeHandoff = false, anyStatus = false } = {}) {
  if (!cwd || !session) return null;
  const root = projectRoot(cwd);
  if (!root) return null;
  const base = join(root, '.baco', 'logs', 'retomada');
  if (!existsSync(base)) return null;
  for (const d of readdirSync(base, { withFileTypes: true })) {
    if (!d.isFile() || !d.name.endsWith('.md')) continue;
    const info = parseRetomada(readFileSync(join(base, d.name), 'utf8'));
    if (!matchesStatus(info, includeHandoff, anyStatus) || !isConductor(info.conductor, session)) continue;
    return { kind: 'stage', id: d.name.slice(0, -3), file: `.baco/logs/retomada/${d.name}`, root, handoffPending: !isRunning(info) };
  }
  return null;
}

export const conductedRun = (cwd, session, opts) => conductedDelivery(cwd, session, opts) ?? conductedStage(cwd, session, opts);

// Every run state of the project: each delivery's progresso.md, then each stage file.
function runStates(root) {
  const out = [];
  const deliveries = join(root, docsRoot(root), 'entregas');
  if (existsSync(deliveries)) {
    for (const d of readdirSync(deliveries, { withFileTypes: true })) {
      const m = /^(ENT-\d{3})-/.exec(d.name);
      const file = join(deliveries, d.name, 'progresso.md');
      if (m && d.isDirectory() && existsSync(file)) out.push({ kind: 'delivery', id: m[1], path: file, file: relative(root, file) });
    }
  }
  const stages = join(root, '.baco', 'logs', 'retomada');
  if (existsSync(stages)) {
    for (const d of readdirSync(stages, { withFileTypes: true })) {
      if (d.isFile() && d.name.endsWith('.md')) out.push({ kind: 'stage', id: d.name.slice(0, -3), path: join(stages, d.name), file: `.baco/logs/retomada/${d.name}` });
    }
  }
  return out;
}

// The run this session conducted and handed over at a switch, or null: the session is named in
// `Trocas de conversa` or after the first conversation of `Conversa condutora` ("(antes: ...)"), and
// the conductor is now another conversation. Any situation counts, `fim` included: the work belongs to
// the conversation the chain ended in. The caller checks first that this session conducts no run.
export function handedOverRun(cwd, session) {
  if (!cwd || !session) return null;
  const root = projectRoot(cwd);
  if (!root) return null;
  const id = session.toLowerCase();
  const stateDir = join(mainCheckout(root) ?? root, STATE_DIR);
  if (existsSync(stateDir)) {
    for (const f of readdirSync(stateDir)) {
      const m = /^(ENT-\d{3})\.json$/.exec(f);
      if (!m) continue;
      let st;
      try { st = readState(root, m[1]); } catch { continue; }
      if (!st?.conductor?.session_id || isConductor(st.conductor.session_id, session)) continue;
      const handovers = Array.isArray(st.conductor.handovers) ? st.conductor.handovers.map((h) => (typeof h === 'string' ? h : JSON.stringify(h))).join('\n') : '';
      if (handovers.toLowerCase().includes(id)) return { kind: 'delivery', id: m[1], file: `${STATE_DIR}/${f}`, root };
    }
  }
  for (const st of runStates(root)) {
    let info;
    try { info = parseRetomada(readFileSync(st.path, 'utf8')); } catch { continue; }
    if (!info.conductor || isConductor(info.conductor, session)) continue;
    if (`${info.conductor}\n${info.handovers ?? ''}`.toLowerCase().includes(id)) return { kind: st.kind, id: st.id, file: st.file, root };
  }
  return null;
}

// How the current turn of the main conversation started, read from the end of its transcript:
// `{ byPerson, concluded, key }`, or null when the transcript is missing, unreadable, or the turn's
// start is not within its last TURN_TAIL_BYTES. `concluded`: this conversation called the Ratoeira's
// `conversa` with `acao: "concluir"` and no `link` since the turn started.
// - Claude Code: a turn starts with a user line that carries `turnOrigin` (`human`, `sdk`,
//   `task_notification`, `peer` for a subagent's hand-back, `scheduled`); a message from another
//   Ratoeira conversation comes as `human` text that starts with `<ratoeira-conversa` (after the
//   Ratoeira's own leading blocks or sender prefix, RATOEIRA_MESSAGE).
// - Antigravity: a turn starts with a USER_INPUT step (the person) or a system `[Message]` (a
//   background task that finished, a subagent, another conversation); a tool call is a
//   PLANNER_RESPONSE with `tool_calls`, whose arguments are JSON-encoded strings.
const TURN_TAIL_BYTES = 8 * 1024 * 1024;
const TAIL_CHUNK = 256 * 1024;
const NOT_PERSON = new Set(['task_notification', 'peer', 'scheduled']);
// The Ratoeira may put, before `<ratoeira-conversa`, a sender prefix `[Name]: ` and whole
// `<ratoeira-avisos>...</ratoeira-avisos>` or `<ratoeira-delegou>...</ratoeira-delegou>` blocks, in any
// order; anything else before it (the person's own words) makes it the person's message.
const RATOEIRA_MESSAGE = /^\s*(?:\[[^\]\n]{1,120}\]:\s*|<(ratoeira-avisos|ratoeira-delegou)\b[^>]*>[\s\S]*?<\/\1>\s*)*<ratoeira-conversa\b/;
// Antigravity wraps what arrives in `<USER_REQUEST>`; the same test applies inside it.
const isRatoeiraMessage = (text) => RATOEIRA_MESSAGE.test(String(text ?? '').replace(/^\s*<USER_REQUEST>/, ''));
const isConversaTool = (name) => typeof name === 'string' && /(?:^|_)conversa$/.test(name);
const unquote = (v) => {
  if (typeof v !== 'string') return v;
  try { const p = JSON.parse(v); return typeof p === 'string' ? p : v; } catch { return v; }
};
const hasNonEmptyTarget = (v) => {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  const u = unquote(v);
  if (typeof u === 'string') {
    const t = u.trim();
    if (!t) return false;
    try {
      const parsed = JSON.parse(t);
      if (Array.isArray(parsed)) return parsed.length > 0;
    } catch { /* plain string */ }
    return true;
  }
  return Boolean(u);
};
const parseCampos = (raw) => {
  if (raw === undefined || raw === null) return { ok: true, obj: null };
  if (typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, obj: raw };
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return { ok: true, obj: null };
    try {
      const p = JSON.parse(t);
      return p && typeof p === 'object' && !Array.isArray(p) ? { ok: true, obj: p } : { ok: false, obj: null };
    } catch {
      return { ok: false, obj: null };
    }
  }
  return { ok: false, obj: null };
};
const concludesItself = (args) => {
  if (!args || unquote(args.acao) !== 'concluir') return false;
  if (hasNonEmptyTarget(args.link) || hasNonEmptyTarget(args.links)) return false;
  const campos = parseCampos(args.campos);
  if (!campos.ok) return false;
  if (campos.obj && (hasNonEmptyTarget(campos.obj.link) || hasNonEmptyTarget(campos.obj.links))) return false;
  return true;
};
const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') : '');

function turnEvent(line) {
  if (line.includes('"response_item"') && (line.includes('"user"') || line.includes('concluir'))) {
    const e = JSON.parse(line);
    const p = e?.payload;
    if (e?.type === 'response_item' && p?.type === 'message' && p.role === 'user') {
      return { start: true, byPerson: !isRatoeiraMessage(textOf(p.content)), key: String(p.id ?? e.timestamp ?? '') };
    }
    if (e?.type === 'response_item' && p?.type === 'function_call' && isConversaTool(p.name)) {
      const args = typeof p.arguments === 'string' ? JSON.parse(p.arguments) : p.arguments;
      if (concludesItself(args)) return { concluded: true };
    }
  }
  if (line.includes('"task_started"')) {
    const e = JSON.parse(line);
    // Do not infer a wake from any prior turn when Codex hasn't logged a user message.
    if (e?.type === 'event_msg' && e.payload?.type === 'task_started') return { start: true, byPerson: true, key: e.payload.turn_id };
  }
  if (line.includes('"turnOrigin"')) {
    const e = JSON.parse(line);
    if (e?.type === 'user' && typeof e.turnOrigin === 'string' && !e.isSidechain) {
      const byPerson = !NOT_PERSON.has(e.turnOrigin) && !isRatoeiraMessage(textOf(e.message?.content));
      return { start: true, byPerson, key: String(e.uuid ?? e.promptId ?? '') };
    }
  }
  if (line.includes('"USER_INPUT"') || line.includes('"SYSTEM_MESSAGE"')) {
    const e = JSON.parse(line);
    const content = String(e?.content ?? '');
    if (e?.type === 'USER_INPUT') return { start: true, byPerson: !isRatoeiraMessage(content), key: `step-${e.step_index}` };
    if (e?.type === 'SYSTEM_MESSAGE' && /\[Message\] timestamp=/.test(content)) return { start: true, byPerson: false, key: `step-${e.step_index}` };
  }
  if (line.includes('concluir')) {
    const e = JSON.parse(line);
    if (e?.type === 'assistant' && !e.isSidechain && Array.isArray(e.message?.content)) {
      if (e.message.content.some((c) => c?.type === 'tool_use' && isConversaTool(c.name) && concludesItself(c.input))) return { concluded: true };
    }
    if (e?.type === 'PLANNER_RESPONSE' && Array.isArray(e.tool_calls)) {
      if (e.tool_calls.some((c) => isConversaTool(c?.name) && concludesItself(c.args))) return { concluded: true };
    }
  }
  return null;
}

export function currentTurn(transcript) {
  if (!transcript || !existsSync(transcript)) return null;
  let fd;
  try {
    fd = openSync(transcript, 'r');
    const size = fstatSync(fd).size;
    let pos = size;
    let rest = Buffer.alloc(0);
    let concluded = false;
    while (pos > 0 && size - pos < TURN_TAIL_BYTES) {
      const len = Math.min(TAIL_CHUNK, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, pos);
      const data = Buffer.concat([buf, rest]);
      const cut = pos > 0 ? data.indexOf(0x0a) : -1;
      if (pos > 0 && cut < 0) { rest = data; continue; }
      rest = cut >= 0 ? data.subarray(0, cut) : Buffer.alloc(0);
      const lines = (cut >= 0 ? data.subarray(cut + 1) : data).toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim()) continue;
        let ev;
        try { ev = turnEvent(lines[i]); } catch { ev = null; }
        if (ev?.concluded) concluded = true;
        if (ev?.start) return { byPerson: ev.byPerson, concluded, key: ev.key };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// A previous conductor woken by something other than the person (a background command that ended, a
// subagent's result, a scheduled wake-up, another conversation's message), in the Ratoeira, where it
// concludes itself; null otherwise, and whenever the transcript does not tell.
function wokenPreviousConductor(hook) {
  if (!inRatoeira()) return null;
  const run = handedOverRun(hook.cwd, hook.session);
  if (!run) return null;
  const turn = currentTurn(hook.transcript);
  if (!turn || turn.byPerson) return null;
  return { run, turn };
}

// Progress of the run: the tips of the delivery branch and of its task branches; for a stage, the
// tips of the document branches (`docs/*`) and the current commit.
function progressKey(run) {
  try {
    if (run.kind === 'stage') {
      return `${git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/docs'], run.root)}\n${git(['rev-parse', 'HEAD'], run.root)}`;
    }
    return git(['for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/baco/${run.id}`, `refs/heads/baco/${run.id}-*`], run.root);
  } catch {
    return '';
  }
}

const askReason = (id) => `BACO, execução autônoma: esta conversa conduz a ${id}, e uma pergunta aqui travaria a entrega inteira até a pessoa responder (pode ser a noite toda). Não pergunte. Decida pela sua recomendação e siga. Registre a decisão em "Decisões registradas" do progresso.md como "decidido pelo agente, conferir no fim", com a alternativa e o que muda, e ponha a pergunta em "## Esperando a pessoa": a pessoa confere tudo numa lista só, no fim, antes da junção. Ação sem volta (migração destrutiva, apagar dado, publicar em produção) e junção na principal não se fazem: ficam na fila do fim, e o resto segue.`;

const stopReason = (id) => `BACO, execução autônoma: a ${id} está rodando (progresso.md, Situação: rodando) e esta conversa é a condutora. Não encerre a resposta: siga para o próximo passo da "## Retomada". Se há chamada em segundo plano (teste, subagente, outra ferramenta de IA), espere por ela aqui, em primeiro plano, em trechos de até 9 minutos. Dúvida não para a entrega: decida pela sua recomendação, registre como "decidido pelo agente, conferir no fim" e siga. Para encerrar de verdade, mude antes a Situação na "## Retomada": "parado para conversa nova" na troca de conversa, "fim" quando a entrega estiver pronta para testar, "parado por pergunta" só quando nada mais pode andar sem a pessoa (ação sem volta ou junção na principal), ou "parado a pedido" quando a pessoa pediu para parar.`;

const stageAskReason = (run) => `BACO, etapa autônoma: esta conversa conduz a etapa ${run.id} sozinha até a aprovação (estado em ${run.file}), e uma pergunta aqui pararia a etapa até a pessoa responder. Não pergunte. Decida pela sua recomendação o que é técnico, de texto, de cobertura ou de detalhe, registre em "Decisões do agente" de ${run.file} como "decidido pelo agente, conferir no fim", com a alternativa, e ponha a dúvida de produto em "Perguntas para a pessoa", com a sua recomendação: a pessoa confere tudo numa mensagem só, na parada de aprovação. Só a parte afetada por um caso crítico espera; o resto da etapa segue.`;

const stageStopReason = (run) => `BACO, etapa autônoma: a etapa ${run.id} está rodando (${run.file}, Situação: rodando) e esta conversa é a condutora. Não encerre a resposta: siga para o próximo passo da "## Retomada" desse arquivo. Se há chamada em segundo plano (revisor, auditor, outra ferramenta de IA), espere por ela aqui, em primeiro plano, em trechos de até 9 minutos. Dúvida não para a etapa: decida pela sua recomendação, registre como "decidido pelo agente, conferir no fim" e siga. Para encerrar de verdade, mude antes a Situação: "parado para conversa nova" na troca de conversa, "parado na aprovação" quando chegar à parada de aprovação com a mensagem única, "parado por pergunta" só quando nada mais da etapa pode andar sem a pessoa, ou "parado a pedido" quando a pessoa pediu para parar.`;

const chainedHarnessReason = (harness) => `BACO: toda chamada de outra ferramenta de IA (${harness}) deve rodar sozinha no comando, no máximo com "cd <pasta> &&" antes. Encadear com ";", "&&" depois da chamada, "||", "|", quebra de linha ou laço ("for"/"while") quebra a caixa do Claude Code e pode disparar uma regra permissions.ask (como "antigravity *--agent*") que trava o trabalho esperando confirmação humana. Separe o ${harness} e os demais comandos (como "baco harness-answer" e "baco cost add") em chamadas separadas.`;

const chainedGitPushReason = 'BACO: "git push" deve rodar sozinho no comando (no máximo com "cd <pasta> &&" antes), sem "&&", ";", "||", "|", quebra de linha ou laço. Encadear "git push" com outro comando (como "gh pr create --base main" ou "git status") faz regras permissions.ask (como "git push*main*") casarem por acidente e travarem a execução autônoma esperando confirmação humana. Rode o "git push" numa chamada separada.';

const handoffStatusNote = (run) => (run.handoffPending ? ' Além disso, a Situação na "## Retomada" ainda está "parado para conversa nova": atualize antes para "rodando" para manter os ganchos e o vigia ativos.' : '');

const askRuleReason = (run, rule) => `BACO, execução autônoma (${run.id}): esta ação casa com a regra "${rule}" em permissions.ask e abriria um pedido de confirmação humana que travaria o trabalho sem ninguém olhando. Não mude a regra nem tente contornar. Se o casamento foi acidental (por exemplo comando encadeado ou flag extra), reescreva o comando para não casar com "${rule}". Se a ação realmente precisa da confirmação da pessoa, não a rode agora: registre em "## Esperando a pessoa" / "## Retomada" e siga com o que pode andar.${handoffStatusNote(run)}`;

const claudeConfigEditReason = (run) => `BACO, execução autônoma (${run.id}): editar arquivos em .claude/ sempre abre pedido de confirmação humana no Claude Code, mesmo no modo sem confirmações, o que travaria o trabalho sem ninguém olhando. Não edite .claude/ durante a execução autônoma: registre a permissão ou ajuste faltante em "## Pendências" e "## Retomada" e siga com o que pode andar.${handoffStatusNote(run)}`;

const hostMemoryReason = (run) => `BACO, execução autônoma (${run.id}): não grave na memória própria da ferramenta. Ela fica fora do projeto, só esta ferramenta, nesta conta, a enxerga, e as outras ferramentas (Antigravity, Codex) e os próximos condutores nunca a leem. Lição da entrega vai para "## Lições aprendidas" do progresso.md (fase 9) ou para "## Pendências"; regra que vale para o futuro vira proposta no resumo do fim. Siga sem gravar a memória.`;

const runLabel = (run) => (run.kind === 'stage' ? `a etapa ${run.id}` : `a ${run.id}`);
const wokenRule = (run) => `Esta conversa já passou ${runLabel(run)} para outra conversa numa troca (veja "Conversa condutora" e "Trocas de conversa" em ${run.file}) e foi acordada depois, pelo fim de um comando em segundo plano, pelo resultado de um subagente ou por uma mensagem de outra conversa. O trabalho é da conversa nova: aqui não leia arquivo, não rode comando, não escreva relatório nem mande mensagem. Diga em uma linha onde o trabalho segue, marque esta conversa como concluída de novo (ferramenta "conversa" da Ratoeira, ação "concluir", sem "link") e encerre.`;
const wokenStopReason = (run) => `BACO: ${wokenRule(run)}`;
const wokenToolReason = (run) => `BACO: chamada recusada. ${wokenRule(run)}`;

// Whether this Stop may still be blocked, counting blocks without progress and blocks in the last hour.
function mayBlockStop(session, key, now = Date.now()) {
  const file = sessionStateFile(session, '-autonomy-stop');
  let st = {};
  try { st = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first time */ }
  const times = (Array.isArray(st.times) ? st.times : []).filter((t) => Number.isFinite(t) && now - t < HOUR_MS);
  const blocks = st.key === key && Number.isInteger(st.blocks) ? st.blocks : 0;
  if (blocks >= STOP_BLOCK_LIMIT || times.length >= STOP_HOURLY_LIMIT) return false;
  try {
    mkdirSync(hookStateDir(), { recursive: true });
    writeFileSync(file, JSON.stringify({ key, blocks: blocks + 1, times: [...times, now] }));
  } catch { /* state that cannot be saved still blocks this time */ }
  return true;
}

// `hook` is the normalized input of host.mjs. Returns { pre } or { stop } for either host, or null.
function approvalText(hook) {
  const raw = hook.raw ?? {};
  if (hook.event === 'PreToolUse') return JSON.stringify(raw.tool_input ?? raw.toolCall?.args ?? {}).replace(/\\n/g, '\n');
  if (raw.last_assistant_message || raw.lastAssistantMessage) return raw.last_assistant_message ?? raw.lastAssistantMessage;
  if (!hook.transcript || !existsSync(hook.transcript)) return '';
  const fd = openSync(hook.transcript, 'r');
  try {
    const size = fstatSync(fd).size, buf = Buffer.alloc(Math.min(size, 128 * 1024));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    for (const line of buf.toString().split('\n').reverse()) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'USER_INPUT' || e.message?.role === 'user' || e.payload?.role === 'user') break;
      if (e.type === 'PLANNER_RESPONSE') return e.content ?? e.text ?? '';
      if (e.type === 'assistant' || e.payload?.role === 'assistant') {
        const content = e.message?.content ?? e.payload?.content;
        return Array.isArray(content) ? content.map(c => c.text).join('\n') : content ?? '';
      }
    }
  } finally { closeSync(fd); }
  return '';
}

export function decide(hook) {
  if (!(hook.host in ASK_TOOL)) return ALLOW;
  if (hook.host === 'codex' && hook.event === 'PreToolUse' && (hook.tool === 'Bash' || hook.patchPaths) && !hook.subagent()) {
    const woken = wokenPreviousConductor(hook);
    if (woken) return { pre: { deny: true, reason: wokenToolReason(woken.run) } };
  }
  if (hook.event === 'PreToolUse' && hook.tool === SHELL_TOOL[hook.host] && hook.command) {
    const root = projectRoot(hook.cwd);
    if (!root) return ALLOW;
    const chained = findChainedHarness(hook.command);
    if (chained) return { pre: { deny: true, reason: chainedHarnessReason(chained) } };
    if (findFilteredHarnessAnswer(hook.command)) return { pre: { deny: true, reason: filteredAnswerReason } };
    if (hook.host === 'claude') {
      const run = conductedRun(hook.cwd, hook.session, { includeHandoff: true });
      if (run) {
        const matched = findMatchingAskRule(run.root, hook.cwd, 'Bash', { command: hook.command });
        if (matched) return { pre: { deny: true, reason: askRuleReason(run, matched) } };
        if (findRmWithVariable(hook.command)) return { pre: { deny: true, reason: rmVariableReason(run) } };
        if (CARD_MODES.has(hook.permissionMode)) {
          const prog = findCardProneCommand(hook.command);
          if (prog) return { pre: { deny: true, reason: cardProneReason(run, prog, hook.permissionMode) } };
        }
      } else {
        const woken = hook.subagent() ? null : wokenPreviousConductor(hook);
        if (woken) return { pre: { deny: true, reason: wokenToolReason(woken.run) } };
      }
    }
    if (findChainedGitPush(hook.command)) return { pre: { deny: true, reason: chainedGitPushReason } };
    return ALLOW;
  }
  if (hook.event === 'PreToolUse' && hook.host === 'claude' && CLAUDE_EDIT_TOOLS.has(hook.tool) && hook.filePath) {
    // The host memory stays closed to a conductor of an autonomous run even after its Situação left
    // `rodando`: the wrap-up still runs with nobody watching, and the write would become a card.
    const root = projectRoot(hook.cwd);
    if (root && isHostMemoryPath(hook.filePath, hook.cwd, root)) {
      const owner = conductedRun(hook.cwd, hook.session, { anyStatus: true });
      if (owner) return { pre: { deny: true, reason: hostMemoryReason(owner) } };
    }
    const run = conductedRun(hook.cwd, hook.session, { includeHandoff: true });
    if (!run) {
      const woken = hook.subagent() ? null : wokenPreviousConductor(hook);
      return woken ? { pre: { deny: true, reason: wokenToolReason(woken.run) } } : ALLOW;
    }
    if (isClaudeConfigPath(hook.filePath, hook.cwd, run.root)) return { pre: { deny: true, reason: claudeConfigEditReason(run) } };
    const matched = findMatchingAskRule(run.root, hook.cwd, hook.tool, { filePath: hook.filePath });
    if (matched) return { pre: { deny: true, reason: askRuleReason(run, matched) } };
    return ALLOW;
  }
  if (hook.subagent()) return ALLOW;
  const isAsk = hook.event === 'PreToolUse' && ASK_TOOL[hook.host].test(hook.tool);
  const isStop = hook.event === 'Stop';
  if (!isAsk && !isStop) return ALLOW;
  if (isStop && hook.host === 'antigravity' && hook.terminationReason && hook.terminationReason !== 'NO_TOOL_CALL') return ALLOW;
  if (!hook.stopHookActive && projectRoot(hook.cwd)) {
    const text = String(approvalText(hook));
    if (/\b(plano|ENT-\d+)\b/i.test(text) && /(?:\baprova\b|aprovar|aprovad[oa]["'”’]|aprovação|approve\b)/i.test(text)
        && !validTables(text)) {
      const reason = 'Use baco plan-summary ENT-NNN e inclua as duas tabelas com ferramenta, modelo completo e esforço.';
      return isAsk ? { pre: { deny: true, reason } } : { stop: { block: true, reason } };
    }
  }
  const run = conductedRun(hook.cwd, hook.session);
  if (!run) {
    if (!isStop || hook.stopHookActive) return ALLOW;
    // A conductor that is not conducting while its run goes on: the switch is under way (its own
    // `parado para conversa nova`), or it handed over and is woken now. Only the second is blocked, once
    // per wake-up, and not when it already concluded itself in this turn.
    if (conductedRun(hook.cwd, hook.session, { includeHandoff: true })) return ALLOW;
    const woken = wokenPreviousConductor(hook);
    if (!woken || woken.turn.concluded) return ALLOW;
    if (!mayBlockStop(hook.session, `troca:${woken.run.kind}:${woken.run.id}:${woken.turn.key}`)) return ALLOW;
    return { stop: { block: true, reason: wokenStopReason(woken.run) } };
  }
  const stage = run.kind === 'stage';
  if (isAsk) return { pre: { deny: true, reason: stage ? stageAskReason(run) : askReason(run.id) } };
  if (!mayBlockStop(hook.session, progressKey(run))) return ALLOW;
  const calls = stage ? [] : activeCalls(run.root, run.id);
  if (calls.length) {
    const ids = calls.map(c => '--id ' + c.id).join(' ');
    const age = Math.max(...calls.map(c => c.elapsed));
    return { stop: { block: true, reason: `BACO: há chamadas em andamento na ${run.id} há até ${age} s. Execute agora baco harness-run wait --max 540 ${ids}. Ao retornar, trate os resultados e confira o que continua ativo. Não responda apenas que está aguardando.` } };
  }
  return { stop: { block: true, reason: stage ? stageStopReason(run) : stopReason(run.id) } };
}

function formatAnswer(hook, result) {
  if (hook.event === 'PreToolUse') return preToolAnswer(hook.host, result?.pre ?? { deny: false });
  if (hook.event === 'Stop') return stopAnswer(hook.host, result?.stop ?? { block: false });
  // Unknown event or unreadable input: `decision: "allow"` fails open for both PreToolUse and Stop in Antigravity.
  return preToolAnswer(hook.host, { deny: false });
}

if (isMainModule(import.meta.url)) {
  let hook = readHookInput(null);
  let result = ALLOW;
  try {
    hook = readHookInput(JSON.parse(readFileSync(0, 'utf8')));
    result = decide(hook);
  } catch (err) {
    if (err?.message) process.stderr.write(`baco autonomy-guard: ${err.message} (permitido)\n`);
  }
  process.stdout.write(formatAnswer(hook, result));
  process.exit(0);
}
