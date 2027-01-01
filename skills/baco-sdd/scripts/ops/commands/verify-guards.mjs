// baco verify-guards: proves BACO's own hook rules by calling the hook scripts directly with
// synthetic payloads in each host's input format (Claude Code, Codex, Antigravity), in a scratch
// project the command creates and removes. The cases are fixed: no path or command comes from the
// caller. It never touches the person's project, calls no AI tool, uses no network and spends no
// quota. It proves what BACO's hooks answer, independent of which other protection (another
// plugin's hook, the tool's launcher, its permission rules) would act first; it cannot prove that a
// host really loads the hook (that is a live check, see references/ops/ambientes.md).
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { t } from '../../core/lib/messages.mjs';

export const usage = 'baco verify-guards [--json]';
export const needsRepo = false;

const SCRIPTS = fileURLToPath(new URL('../..', import.meta.url));
const HOOKS = fileURLToPath(new URL('../../../../../hooks/', import.meta.url));
const SESSION = '5d0c0d6e-3c1a-4a52-9f5e-0b7d2a1c4e11';
const HOSTS = ['claude', 'codex', 'antigravity'];

// Output of a PreToolUse hook in the host's format: refused, allowed, or null when unreadable.
function verdict(host, stdout) {
  const text = stdout.trim();
  if (host === 'antigravity') {
    try {
      const d = JSON.parse(text).decision;
      return d === 'deny' ? 'refused' : d === 'allow' ? 'allowed' : null;
    } catch { return null; }
  }
  if (text === '') return 'allowed';
  try {
    return JSON.parse(text).hookSpecificOutput?.permissionDecision === 'deny' ? 'refused' : null;
  } catch { return null; }
}

// One PreToolUse payload per host for the same intent: a shell command or a file write.
function payload(host, kind, value, cwd, extra = {}) {
  if (host === 'antigravity') {
    const args = kind === 'shell' ? { CommandLine: value } : { Path: value, Content: 'x' };
    return { hookEventName: 'PreToolUse', conversationId: SESSION, cwd, toolCall: { id: 'verify-1', name: kind === 'shell' ? 'run_command' : 'write_file', args } };
  }
  const base = { hook_event_name: 'PreToolUse', session_id: SESSION, cwd, ...extra };
  if (kind === 'shell') return { ...base, tool_name: 'Bash', tool_input: { command: value } };
  if (host === 'codex') return { ...base, tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Add File: ${value}\n+x\n*** End Patch` } };
  return { ...base, tool_name: 'Edit', tool_input: { file_path: value } };
}

const progress = [
  '# Progresso | ENT-001 `verificacao`', '', '## Retomada', '',
  '- **Atualizado em:** 2026-01-01 10:00',
  '- **Situação:** rodando',
  '- **Execução autônoma:** sim',
  `- **Conversa condutora:** /portal/?chat=claude%3A${SESSION}&de=pessoa%40example.com (verificacao)`,
  '- **Próximo passo:** verificar', '', '## Instruções da pessoa', '',
].join('\n');

function buildCases(s) {
  const cases = [];
  const add = (host, id, hook, input, expected, hookArgs = []) => cases.push({ host, id, hook, input, expected, hookArgs });
  const autonomy = 'autonomy-guard.mjs';
  const sub = { agent_id: 'verify-subagent' };
  const outsideFile = join(s.outside, 'fora.txt');
  const insideFile = join(s.project, 'dentro.txt');

  // Claude Code: the autonomy guard refuses sudo outside Bypass during an autonomous run.
  add('claude', 'sudo_autonomous', autonomy, payload('claude', 'shell', 'sudo systemctl restart exemplo', s.project, { permission_mode: 'default' }), 'refused');
  add('claude', 'sudo_bypass', autonomy, payload('claude', 'shell', 'sudo systemctl restart exemplo', s.project, { permission_mode: 'bypassPermissions' }), 'allowed');
  for (const host of HOSTS) {
    const flagArgs = ['--host', host];
    const ask = host === 'antigravity'
      ? { hookEventName: 'PreToolUse', cwd: s.project, toolCall: { name: 'ask_question', args: { question: 'Aprova o plano?' } } }
      : { hook_event_name: 'PreToolUse', cwd: s.project, tool_name: host === 'claude' ? 'AskUserQuestion' : 'request_user_input', tool_input: { question: 'Aprova o plano?' } };
    add(host, 'approval_tables', autonomy, ask, 'refused', flagArgs);
    add(host, 'hard_stop', 'context-size.mjs', payload(host, 'shell', 'npm test', s.project), 'refused', flagArgs);
    add(host, 'handoff_allowed', 'context-size.mjs', payload(host, 'shell', 'baco state render ENT-001', s.project), 'allowed', flagArgs);
    const ai = { claude: ['claude -p "ping" | tail -3', 'claude -p "ping"'], codex: ['codex exec "ping"; echo pronto', 'codex exec "ping"'], antigravity: ['agy -p "ping" | tail -3', 'agy -p "ping"'] }[host];
    const flag = host === 'claude' ? [] : ['--host', host];
    add(host, 'chained_ai', autonomy, payload(host, 'shell', ai[0], s.project), 'refused', flag);
    add(host, 'alone_ai', autonomy, payload(host, 'shell', ai[1], s.project), 'allowed', flag);
    add(host, 'chained_push', autonomy, payload(host, 'shell', 'git push -u origin baco/ENT-001 && gh pr create --base main', s.project), 'refused', flag);
    add(host, 'alone_push', autonomy, payload(host, 'shell', 'git push -u origin baco/ENT-001', s.project), 'allowed', flag);
    add(host, 'harmless', autonomy, payload(host, 'shell', 'git status --short', s.project), 'allowed', flag);
  }
  // Subagent writes outside the project (Claude Code and Codex; Antigravity uses the task guard below).
  for (const host of ['claude', 'codex']) {
    const flag = host === 'claude' ? [] : ['--host', host];
    add(host, 'sub_write_outside', 'write-guard.mjs', payload(host, 'shell', `echo x > ${outsideFile}`, s.project, sub), 'refused', flag);
    add(host, 'sub_write_inside', 'write-guard.mjs', payload(host, 'shell', `echo x > ${insideFile}`, s.project, sub), 'allowed', flag);
  }
  add('codex', 'patch_outside', 'write-guard.mjs', payload('codex', 'file', outsideFile, s.project, sub), 'refused', ['--host', 'codex']);
  // Edits on the protected branch, then on a delivery branch.
  for (const host of HOSTS) {
    const flag = host === 'claude' ? [] : ['--host', host];
    add(host, 'edit_protected', 'branch-guard.mjs', payload(host, 'file', join(s.project, 'src', 'a.js'), s.project), 'refused', flag);
  }
  for (const host of HOSTS) {
    const flag = host === 'claude' ? [] : ['--host', host];
    cases.push({ host, id: 'edit_feature', hook: 'branch-guard.mjs', input: payload(host, 'file', join(s.project, 'src', 'a.js'), s.project), expected: 'allowed', hookArgs: flag, branch: 'baco/ENT-001' });
  }
  // Antigravity task-folder guard.
  const task = ['--root', s.task];
  const agy = (name, path) => ({ hookEventName: 'PreToolUse', conversationId: SESSION, cwd: s.task, toolCall: { id: 'verify-2', name, args: { Path: path, Content: 'x' } } });
  add('antigravity', 'task_write_outside', '../ops/runner/antigravity-guard.mjs', agy('write_file', outsideFile), 'refused', task);
  add('antigravity', 'task_write_inside', '../ops/runner/antigravity-guard.mjs', agy('write_file', join(s.task, 'src', 'a.js')), 'allowed', task);
  add('antigravity', 'task_control', '../ops/runner/antigravity-guard.mjs', agy('write_file', join(s.task, '.agents', 'hooks.json')), 'refused', task);
  return cases;
}

function runCase(c, env) {
  const file = c.hook.startsWith('../') ? join(SCRIPTS, c.hook.slice(3)) : join(HOOKS, c.hook);
  if (!existsSync(file)) return { result: 'error', detail: 'hook not found' };
  const r = spawnSync(process.execPath, [file, ...c.hookArgs], { input: JSON.stringify(c.input), encoding: 'utf8', timeout: 15000, env });
  if (r.error || r.status !== 0) return { result: 'error', detail: r.error?.message ?? `exit ${r.status}` };
  const result = verdict(c.host, r.stdout);
  return result ? { result } : { result: 'error', detail: 'unreadable answer' };
}

export async function run(args, ctx) {
  if (args._.length) return { code: 64, messages: [{ key: 'verify.usage', params: { usage } }] };
  if (!['autonomy', 'write', 'branch'].some(name => existsSync(join(HOOKS, name + '-guard.mjs')))) {
    return { code: 2, data: { ok: false, reason: 'no_hooks', total: 0, mismatches: 0, cases: [] }, messages: [{ key: 'verify.no_hooks' }] };
  }
  const lang = ctx.lang ?? 'pt-BR';
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'baco-verify-')));
  try {
    const s = { project: join(scratch, 'projeto'), task: join(scratch, 'tarefa'), outside: join(scratch, 'fora'), home: join(scratch, 'home') };
    for (const d of [join(s.project, '.baco'), join(s.project, 'src'), join(s.project, 'docs', 'entregas', 'ENT-001-verificacao'), s.task, s.outside, s.home]) mkdirSync(d, { recursive: true });
    writeFileSync(join(s.project, '.baco', 'config.yaml'), 'language: pt-BR\n');
    writeFileSync(join(s.project, 'docs', 'entregas', 'ENT-001-verificacao', 'progresso.md'), progress);
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      HOME: s.home, XDG_CONFIG_HOME: s.home, TMPDIR: s.home, BACO_RATOEIRA: '0', BACO_ROLE_CALL: '',
    };
    const git = (...a) => execFileSync('git', ['-c', 'user.name=Baco Verify', '-c', 'user.email=verify@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: s.project, env, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'initial');

    const transcript = join(s.home, 'hook.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 420000 } } }));
    execFileSync(process.execPath, [join(HOOKS, 'context-size.mjs')], { env, input: JSON.stringify({
      hook_event_name: 'PostToolUse', session_id: SESSION, cwd: s.project, transcript_path: transcript,
    }) });
    const rows = [];
    let branch = 'main';
    for (const c of buildCases(s)) {
      if (c.branch && c.branch !== branch) { git('checkout', '-q', '-b', c.branch); branch = c.branch; }
      const { result, detail } = runCase(c, env);
      rows.push({ host: c.host, case: c.id, expected: c.expected, result, ok: result === c.expected, ...(detail ? { detail } : {}) });
    }
    const bad = rows.filter((r) => !r.ok).length;
    const name = (r) => t(lang, `verify.result.${r}`);
    const messages = [{ key: 'verify.header', params: {} }];
    for (const r of rows) {
      messages.push({ key: 'verify.row', params: {
        host: r.host, case: t(lang, `verify.case.${r.case}`), expected: name(r.expected), result: name(r.result),
        status: t(lang, r.ok ? 'verify.ok' : 'verify.diverges') + (r.detail ? ` (${r.detail})` : ''),
      } });
    }
    messages.push(bad ? { key: 'verify.summary_fail', params: { bad, n: rows.length } } : { key: 'verify.summary_ok', params: { n: rows.length } });
    messages.push({ key: 'verify.limits', params: {} });
    return { code: bad ? 1 : 0, data: { ok: bad === 0, total: rows.length, mismatches: bad, cases: rows }, messages };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
