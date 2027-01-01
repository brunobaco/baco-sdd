import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, commit } from './helpers/tmprepo.mjs';
import { SKILL_ROOT } from './helpers/content.mjs';

// autonomy-guard: while a delivery runs autonomously, the conversation recorded as its conductor
// may not ask a blocking question (AskUserQuestion) nor end its turn; any other conversation, a
// subagent, or a delivery that is not running is left alone.

const REPO = join(SKILL_ROOT, '..', '..');
const HOOK = join(REPO, 'hooks', 'autonomy-guard.mjs');
const temps = [];
const track = (d) => { temps.push(d); return d; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const tmp = () => track(mkdtempSync(join(tmpdir(), 'baco-auto-')));

const CONDUCTOR = '8e82e283-4420-4b7a-a812-36c40c824f9b';
const OTHER = '7151cf53-4f52-4d64-bd8f-caf08a6f0176';
const PROGRESS = 'docs/entregas/ENT-004-exemplo/progresso.md';

const progress = (status, { autonomous = 'sim', conductor = `/portal/?chat=claude%3A${CONDUCTOR}&de=pessoa%40example.com` } = {}) => [
  '# Progresso | ENT-004 `exemplo`', '', '## Retomada', '',
  '- **Atualizado em:** 2026-11-27 11:45',
  `- **Situação:** ${status}`,
  `- **Execução autônoma:** ${autonomous}`,
  `- **Conversa condutora:** ${conductor} (OBT - Construção ENT-004 04)`,
  '- **Próximo passo:** conferir a INT-02', '', '## Instruções da pessoa', '',
].join('\n');

const repoWith = async (status, opts) => track(await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n', [PROGRESS]: progress(status, opts) }));

const run = (input, stateDir) => spawnSync(process.execPath, [HOOK], {
  input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
  env: { ...process.env, TMPDIR: stateDir, HOME: stateDir },
});
const ask = (cwd, session = CONDUCTOR, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: session, cwd, tool_name: 'AskUserQuestion', tool_input: { questions: [] }, ...extra });
const bash = (cwd, command, session = CONDUCTOR, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: session, cwd, tool_name: 'Bash', tool_input: { command }, ...extra });
const editFile = (cwd, filePath, session = CONDUCTOR, extra = {}) => ({ hook_event_name: 'PreToolUse', session_id: session, cwd, tool_name: 'Edit', tool_input: { file_path: filePath }, ...extra });
const stop = (cwd, session = CONDUCTOR, extra = {}) => ({ hook_event_name: 'Stop', session_id: session, cwd, stop_hook_active: false, ...extra });
const json = (r) => (r.stdout ? JSON.parse(r.stdout) : null);

test('Stop directs the conductor to wait only for its own active calls, with a deadline', async () => {
  const repo = await repoWith('rodando');
  const dir = join(repo, '.baco', 'logs', 'harness-run');
  mkdirSync(dir, { recursive: true });
  for (const [id, ent, status] of [['one', 'ENT-004', 'running'], ['two', 'ENT-005', 'running'], ['three', 'ENT-004', 'done']]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ id, ent, status, startedAt: new Date().toISOString() }));
  }
  const answer = json(run(stop(repo), tmp()));
  assert.match(answer.reason, /harness-run wait --max 540 --id one/);
  assert.doesNotMatch(answer.reason, /--id (two|three)/);
});

test('hooks.json registers autonomy-guard for AskUserQuestion, Bash, Edit|Write|NotebookEdit and Stop', () => {
  const hooks = JSON.parse(readFileSync(join(REPO, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const cmd = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/autonomy-guard.mjs"';
  for (const matcher of ['AskUserQuestion', 'Bash', 'Edit|Write|NotebookEdit']) {
    const pre = hooks.PreToolUse.find((e) => e.matcher === matcher);
    assert.ok(pre, `a PreToolUse entry for ${matcher}`);
    assert.ok(pre.hooks.some((h) => h.command === cmd && h.timeout <= 10), `autonomy-guard registered on ${matcher}`);
  }
  assert.ok(Array.isArray(hooks.Stop) && hooks.Stop.some((e) => e.hooks.some((h) => h.command === cmd && h.timeout <= 10)));
});

test('conductor of a running autonomous delivery: AskUserQuestion is denied with the decide-and-go-on rule', async () => {
  const repo = await repoWith('rodando');
  const r = run(ask(repo), tmp());
  assert.equal(r.status, 0);
  const out = json(r).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /ENT-004/);
  assert.match(out.permissionDecisionReason, /decidido pelo agente, conferir no fim/);
  assert.match(out.permissionDecisionReason, /Esperando a pessoa/);
});

test('another conversation in the same project may ask', async () => {
  const repo = await repoWith('rodando');
  assert.equal(run(ask(repo, OTHER), tmp()).stdout, '');
});

test('a delivery that is not running, or not autonomous, does not block the question', async () => {
  for (const [status, autonomous] of [['fim', 'sim'], ['parado para conversa nova', 'sim'], ['rodando', 'não']]) {
    const repo = await repoWith(status, { autonomous });
    assert.equal(run(ask(repo), tmp()).stdout, '', `${status} / ${autonomous}`);
  }
});

test('conductor of a running delivery: Stop is blocked and told how to end legitimately', async () => {
  const repo = await repoWith('rodando');
  const r = run(stop(repo), tmp());
  assert.equal(r.status, 0);
  const out = json(r);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /ENT-004/);
  assert.match(out.reason, /segundo plano/);
  // The situations named are the ones of the progresso.md template.
  for (const s of ['parado para conversa nova', 'fim', 'parado por pergunta', 'parado a pedido']) assert.match(out.reason, new RegExp(`"${s}"`));
});

test('Stop is allowed once the conductor changed the situation, and for any other conversation', async () => {
  const repo = await repoWith('rodando');
  assert.equal(run(stop(repo, OTHER), tmp()).stdout, '');
  writeFileSync(join(repo, PROGRESS), progress('parado para conversa nova'));
  assert.equal(run(stop(repo), tmp()).stdout, '');
});

test('Stop gives up after three blocks without a new commit; touching progresso.md is not progress, a commit is', async () => {
  const repo = await repoWith('rodando');
  execFileSync('git', ['branch', 'baco/ENT-004'], { cwd: repo });
  const state = tmp();
  const file = join(repo, PROGRESS);
  assert.equal(json(run(stop(repo), state)).decision, 'block');
  for (let i = 0; i < 2; i++) {
    utimesSync(file, new Date(1000000 * (i + 2)), new Date(1000000 * (i + 2)));
    assert.equal(json(run(stop(repo, CONDUCTOR, { stop_hook_active: true }), state)).decision, 'block');
  }
  utimesSync(file, new Date(9000000), new Date(9000000));
  assert.equal(run(stop(repo, CONDUCTOR, { stop_hook_active: true }), state).stdout, '', 'the fourth stop goes through even with progresso.md touched');
  commit(repo, { 'src/x.js': 'x\n' }, 'ENT-004 T-001: construção');
  execFileSync('git', ['branch', '-f', 'baco/ENT-004-T-001'], { cwd: repo });
  assert.equal(json(run(stop(repo, CONDUCTOR, { stop_hook_active: true }), state)).decision, 'block', 'a new commit on a delivery branch: blocks again');
});

test('Stop gives up after ten blocks in one hour, even with commits in between', async () => {
  const repo = await repoWith('rodando');
  const state = tmp();
  const file = join(state, `baco-context-size-${process.getuid()}`, `${CONDUCTOR}-autonomy-stop.json`);
  mkdirSync(join(state, `baco-context-size-${process.getuid()}`), { recursive: true });
  const now = Date.now();
  writeFileSync(file, JSON.stringify({ key: 'outro', blocks: 0, times: Array.from({ length: 10 }, (_, i) => now - i * 60000) }));
  assert.equal(run(stop(repo), state).stdout, '');
  writeFileSync(file, JSON.stringify({ key: 'outro', blocks: 0, times: Array.from({ length: 10 }, (_, i) => now - 3600000 - i * 60000) }));
  assert.equal(json(run(stop(repo), state)).decision, 'block', 'blocks older than an hour do not count');
});

test('only the first conversation named in "Conversa condutora" is the conductor', async () => {
  const repo = await repoWith('rodando', { conductor: `/portal/?chat=claude%3A${OTHER}&de=x (antes: /portal/?chat=claude%3A${CONDUCTOR}&de=x)` });
  assert.equal(run(stop(repo), tmp()).stdout, '', 'the old conductor ends freely');
  assert.equal(json(run(stop(repo, OTHER), tmp())).decision, 'block');
});

test('a BACO project in a subfolder of a larger repository is found, also from a worktree', async () => {
  const repo = track(await makeRepo({ 'app/.baco/config.yaml': 'language: pt-BR\n', 'app/src/a.js': '', [`app/${PROGRESS}`]: progress('rodando') }));
  assert.equal(json(run(ask(join(repo, 'app')), tmp())).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(json(run(ask(join(repo, 'app', 'src')), tmp())).hookSpecificOutput.permissionDecision, 'deny', 'from a folder below the project');
  const wt = join(repo, 'wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'baco/ENT-004-T-002', wt], { cwd: repo });
  writeFileSync(join(wt, 'app', PROGRESS), progress('fim'));
  assert.equal(json(run(ask(join(wt, 'app')), tmp())).hookSpecificOutput.permissionDecision, 'deny');
});

test('inside a subagent the hook stays silent', async () => {
  const repo = await repoWith('rodando');
  assert.equal(run(ask(repo, CONDUCTOR, { agent_id: 'a1' }), tmp()).stdout, '');
});

test('from a task worktree, the main checkout progresso.md decides', async () => {
  const repo = await repoWith('rodando');
  const wt = join(repo, '.worktrees', 'ENT-004-T-001');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'baco/ENT-004-T-001', wt], { cwd: repo });
  // The task branch carries an old copy of progresso.md; the conductor writes the main checkout.
  writeFileSync(join(wt, PROGRESS), progress('pronta para testar'));
  assert.equal(json(run(ask(wt), tmp())).hookSpecificOutput.permissionDecision, 'deny');
});

test('outside a BACO project, or with garbage input, the hook allows and exits 0', () => {
  const plain = tmp();
  for (const input of [ask(plain), stop(plain), 'não é json', '']) {
    const r = run(input, tmp());
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

// A stage outside a delivery (phase 2, for example) keeps its resume state in
// .baco/logs/retomada/<etapa>.md, with the same `## Retomada` fields. While its autonomous stretch
// runs (after discovery, up to the approval gate), the same guard applies.
const STAGE = '.baco/logs/retomada/spec-pedidos.md';
const stage = (status, { autonomous = 'sim', conductor = `/portal/?chat=claude%3A${CONDUCTOR}&de=pessoa%40example.com` } = {}) => [
  '# Etapa | spec-pedidos', '', '## Retomada', '',
  '- **Atualizado em:** 2026-12-03 10:00',
  '- **Etapa:** fase 2 (Especificação), evoluir',
  `- **Situação:** ${status}`,
  `- **Execução autônoma:** ${autonomous}`,
  `- **Conversa condutora:** ${conductor}`,
  '- **Próximo passo:** rodar o leitor frio', '',
].join('\n');
const stageRepo = async (status, opts) => track(await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n', [STAGE]: stage(status, opts) }));

test('stage outside a delivery, running its autonomous stretch: the conductor may not ask nor end, and is told the stage rules', async () => {
  const repo = await stageRepo('rodando');
  const denied = json(run(ask(repo), tmp())).hookSpecificOutput;
  assert.equal(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, /spec-pedidos/);
  assert.match(denied.permissionDecisionReason, /decidido pelo agente, conferir no fim/);
  assert.match(denied.permissionDecisionReason, /\.baco\/logs\/retomada\/spec-pedidos\.md/);
  const blocked = json(run(stop(repo), tmp()));
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /spec-pedidos/);
  assert.match(blocked.reason, /segundo plano/, 'a role running in the background is waited for in the foreground');
  for (const s of ['parado para conversa nova', 'parado na aprovação', 'parado por pergunta', 'parado a pedido']) assert.match(blocked.reason, new RegExp(`"${s}"`));
});

test('stage: another conversation, a stage not running, a stage in discovery (not autonomous) and a subagent are left alone', async () => {
  const repo = await stageRepo('rodando');
  assert.equal(run(ask(repo, OTHER), tmp()).stdout, '');
  assert.equal(run(stop(repo, OTHER), tmp()).stdout, '');
  assert.equal(run(ask(repo, CONDUCTOR, { agent_id: 'a1' }), tmp()).stdout, '');
  for (const [status, autonomous] of [['parado na aprovação', 'sim'], ['parado para conversa nova', 'sim'], ['fim', 'sim'], ['rodando', 'não']]) {
    writeFileSync(join(repo, STAGE), stage(status, { autonomous }));
    assert.equal(run(ask(repo), tmp()).stdout, '', `${status} / ${autonomous}`);
    assert.equal(run(stop(repo), tmp()).stdout, '', `${status} / ${autonomous}`);
  }
});

test('stage: Stop gives up after three blocks without a new commit; a commit on a docs branch is progress', async () => {
  const repo = await stageRepo('rodando');
  execFileSync('git', ['branch', 'docs/spec-pedidos'], { cwd: repo });
  const state = tmp();
  for (let i = 0; i < 3; i++) assert.equal(json(run(stop(repo, CONDUCTOR, { stop_hook_active: i > 0 }), state)).decision, 'block');
  assert.equal(run(stop(repo, CONDUCTOR, { stop_hook_active: true }), state).stdout, '', 'the fourth stop goes through');
  commit(repo, { 'docs/specs/spec-pedidos.md': 'x\n' }, 'docs: spec de pedidos');
  execFileSync('git', ['branch', '-f', 'docs/spec-pedidos'], { cwd: repo });
  assert.equal(json(run(stop(repo, CONDUCTOR, { stop_hook_active: true }), state)).decision, 'block', 'a new commit on the docs branch: blocks again');
});

test('stage: from a task worktree the main checkout stage file decides', async () => {
  const repo = await stageRepo('rodando');
  const wt = join(repo, '.worktrees', 'copia');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'docs/copia', wt], { cwd: repo });
  rmSync(join(wt, STAGE), { force: true });
  assert.equal(json(run(ask(wt), tmp())).hookSpecificOutput.permissionDecision, 'deny');
});

// Antigravity CLI (checked live on 1.5.15): PreToolUse on `ask_question` expects `decision: "deny"`
// or `decision: "allow"` (never empty); Stop expects `decision: "continue"` with `reason`, or `{}`
// to let the turn end, and sends `terminationReason`.
const runAgy = (input, stateDir) => spawnSync(process.execPath, [HOOK, '--host', 'antigravity'], {
  input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
  env: { ...process.env, TMPDIR: stateDir, HOME: stateDir },
});
const agyTranscript = (firstLine) => {
  const file = join(tmp(), 'transcript_full.jsonl');
  writeFileSync(file, `${JSON.stringify(firstLine)}\n`);
  return file;
};
const AGY_MAIN = () => agyTranscript({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nexecutar\n</USER_REQUEST>' });
const AGY_SUB = () => agyTranscript({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-28T10:00:00Z sender=${CONDUCTOR} priority=MESSAGE_PRIORITY_HIGH content=tarefa\n</SYSTEM_MESSAGE>` });
const agyAsk = (cwd, session = CONDUCTOR, transcriptPath = AGY_MAIN()) => ({
  hookEventName: 'PreToolUse', conversationId: session, cwd, transcriptPath,
  toolCall: { id: 'call-1', name: 'ask_question', args: { questions: [] } },
});
const agyStop = (cwd, session = CONDUCTOR, extra = {}, transcriptPath = AGY_MAIN()) => ({
  hookEventName: 'Stop', conversationId: session, cwd, transcriptPath,
  terminationReason: 'NO_TOOL_CALL', continuationActive: false, executionNum: 0, ...extra,
});
const AGY_CONDUCTOR = `/portal/?chat=antigravity%3A${CONDUCTOR}&de=pessoa%40example.com`;

test('antigravity: conductor ask_question is denied; other conversations, stopped deliveries and subagents get allow', async () => {
  const repo = await repoWith('rodando', { conductor: AGY_CONDUCTOR });
  const denied = runAgy(agyAsk(repo), tmp());
  assert.equal(denied.status, 0);
  const out = json(denied);
  assert.equal(out.decision, 'deny');
  assert.match(out.reason, /ENT-004/);
  assert.match(out.reason, /decidido pelo agente, conferir no fim/);
  assert.match(out.reason, /Esperando a pessoa/);
  assert.deepEqual(json(runAgy(agyAsk(repo, OTHER), tmp())), { decision: 'allow' });
  assert.deepEqual(json(runAgy(agyAsk(repo, CONDUCTOR, AGY_SUB()), tmp())), { decision: 'allow' });
  const stopped = await repoWith('fim', { conductor: AGY_CONDUCTOR });
  assert.deepEqual(json(runAgy(agyAsk(stopped), tmp())), { decision: 'allow' });
});

test('antigravity: Stop returns continue on NO_TOOL_CALL and {} on non-normal termination, other sessions, subagents or changed status', async () => {
  const repo = await repoWith('rodando', { conductor: AGY_CONDUCTOR });
  const blocked = runAgy(agyStop(repo), tmp());
  assert.equal(blocked.status, 0);
  const out = json(blocked);
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /ENT-004/);
  for (const s of ['parado para conversa nova', 'fim', 'parado por pergunta', 'parado a pedido']) assert.match(out.reason, new RegExp(`"${s}"`));
  for (const reason of ['USER_CANCELED', 'ERROR', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED', 'TERMINAL_CUSTOM_HOOK', 'TERMINAL_STEP_TYPE']) {
    assert.deepEqual(json(runAgy(agyStop(repo, CONDUCTOR, { terminationReason: reason }), tmp())), {}, `must allow Stop on ${reason}`);
  }
  assert.deepEqual(json(runAgy(agyStop(repo, OTHER), tmp())), {});
  assert.deepEqual(json(runAgy(agyStop(repo, CONDUCTOR, {}, AGY_SUB()), tmp())), {});
  writeFileSync(join(repo, PROGRESS), progress('fim', { conductor: AGY_CONDUCTOR }));
  assert.deepEqual(json(runAgy(agyStop(repo), tmp())), {});
});

test('antigravity: Stop respects the three-without-commit loop guard and resets after a commit', async () => {
  const repo = await repoWith('rodando', { conductor: AGY_CONDUCTOR });
  execFileSync('git', ['branch', 'baco/ENT-004'], { cwd: repo });
  const state = tmp();
  for (let i = 0; i < 3; i++) assert.equal(json(runAgy(agyStop(repo, CONDUCTOR, { executionNum: i }), state)).decision, 'continue');
  assert.deepEqual(json(runAgy(agyStop(repo, CONDUCTOR, { executionNum: 3 }), state)), {}, 'fourth stop allowed');
  commit(repo, { 'src/x.js': 'x\n' }, 'ENT-004 T-001: progresso');
  execFileSync('git', ['branch', '-f', 'baco/ENT-004-T-001'], { cwd: repo });
  assert.equal(json(runAgy(agyStop(repo, CONDUCTOR, { executionNum: 4 }), state)).decision, 'continue');
});

test('antigravity: outside a project or with garbage input, fails open in the Antigravity format', () => {
  const plain = tmp();
  assert.deepEqual(json(runAgy(agyAsk(plain), tmp())), { decision: 'allow' });
  assert.deepEqual(json(runAgy(agyStop(plain), tmp())), {});
  for (const bad of ['não é json', '']) {
    const r = runAgy(bad, tmp());
    assert.equal(r.status, 0);
    // `decision: "allow"` fails open for PreToolUse and also allows Stop (only "continue" blocks Stop).
    assert.deepEqual(json(r), { decision: 'allow' });
  }
});

// Chained external AI tool calls break sandbox exceptions and can falsely match permissions.ask rules
// (such as `Bash(antigravity *--agent*)` matching a chained `baco harness-answer ... --agent ...`).
test('chained external harness calls are denied in any BACO project (even before delivery status is rodando)', async () => {
  const repo = await repoWith('fim');
  const badCommands = [
    'antigravity -p "teste" --settings .baco/antigravity/leitura.json --output-format json > a.json; node baco.mjs harness-answer a.json --agent verificacao',
    'antigravity -p "teste" --settings .baco/antigravity/leitura.json && node baco.mjs harness-answer a.json',
    'for i in 1 2; do antigravity -p "teste $i" --settings .baco/antigravity/leitura.json; done',
    'agy -p "teste" --settings a.json\nnode baco.mjs harness-answer a.json',
    'codex exec -m x -s read-only -C . -o out.md "prompt" && node baco.mjs cost add ENT-004',
    'codex exec -m x -s read-only -C . -o out.md "prompt" | tail -n 20',
    'opencode run -m x --dir . --agent plan "prompt" ; echo fim',
    'CLAUDE_CODE_ENTRYPOINT=baco claude -p "prompt" --model haiku && echo ok',
    'echo inicio && antigravity -p "teste" --settings .baco/antigravity/leitura.json',
  ];
  for (const cmd of badCommands) {
    const r = run(bash(repo, cmd), tmp());
    assert.equal(r.status, 0, cmd);
    const out = json(r)?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', `expected deny for: ${cmd}`);
    assert.match(out.permissionDecisionReason, /sozinha|separado/i, cmd);
  }
});

test('standalone external harness calls, cd && call, quoted operators and non-execution info commands are allowed', async () => {
  const repo = await repoWith('rodando');
  const goodCommands = [
    'antigravity -p "Confira o for; cheque a | b && c" --settings .baco/antigravity/leitura.json --model x --output-format json > .baco/logs/out.json',
    'cd .worktrees/T-001 && antigravity -p "Implemente T-001" --settings .agents/baco-construcao.json --model x --mode accept-edits --print-timeout 0 --output-format json < /dev/null',
    'cd .worktrees/T-001 && codex exec -m x -s read-only -C . -o out.md "prompt"',
    'opencode run -m x --dir . --agent plan "prompt" > .baco/logs/out.md',
    'CLAUDE_CODE_ENTRYPOINT=baco claude -p "Rode git rev-parse" --model haiku --effort low --permission-mode dontAsk --tools "Read,Glob,Grep,Bash" --allowedTools "Read,Bash(git rev-parse *)" < /dev/null > .baco/logs/out.md',
    'antigravity models | grep gemini',
    'antigravity --version | head -n 1',
    'grep "antigravity" docs/specs/spec.md | head -n 5',
    'git log --grep="codex exec" | head -n 5',
  ];
  for (const cmd of goodCommands) {
    const r = run(bash(repo, cmd), tmp());
    assert.equal(r.status, 0, cmd);
    assert.equal(r.stdout, '', `expected allow for: ${cmd}`);
  }
});

test('antigravity host: chained external harness call on run_command is denied; standalone and cd && are allowed', async () => {
  const repo = await repoWith('rodando', { conductor: AGY_CONDUCTOR });
  const runCmd = (command) => ({
    hookEventName: 'PreToolUse', conversationId: CONDUCTOR, cwd: repo, transcriptPath: AGY_MAIN(),
    toolCall: { id: 'call-2', name: 'run_command', args: { CommandLine: command } },
  });
  const bad = json(runAgy(runCmd('codex exec -m x -s read-only -C . -o out.md "prompt" && echo done'), tmp()));
  assert.equal(bad.decision, 'deny');
  assert.match(bad.reason, /sozinha|separado/i);
  const good = json(runAgy(runCmd('cd .worktrees/T-001 && codex exec -m x -s read-only -C . -o out.md "prompt"'), tmp()));
  assert.deepEqual(good, { decision: 'allow' });
  // The account prefix of `baco account pick` keeps the call standalone (Antigravity conducting Codex or Claude Code).
  for (const cmd of ["CODEX_HOME='/x/x1' codex exec -m x -s read-only -C . -o out.md \"prompt\"", "CLAUDE_CONFIG_DIR='/x/c1' CLAUDE_CODE_ENTRYPOINT=baco-sdd claude -p \"prompt\" --model haiku < /dev/null"]) {
    assert.deepEqual(json(runAgy(runCmd(cmd), tmp())), { decision: 'allow' }, cmd);
  }
  assert.equal(json(runAgy(runCmd("CODEX_HOME='/x' codex exec -m x \"p\" && echo done"), tmp())).decision, 'deny');
});

test('Claude Code autonomous run: Bash or Edit matching permissions.ask is denied before prompting the human', async () => {
  const repo = await repoWith('rodando');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({
    permissions: {
      ask: [
        'Bash(antigravity *--agent*)',
        'Bash(git switch main*)',
        'Bash(gh pr merge*)',
        'Bash(node *baco.mjs waive-review*)',
        'Edit(secret.txt)',
      ],
    },
  }));
  const state = tmp();
  // Matching Bash rules denied for conductor and subagent of the running session.
  for (const cmd of [
    'git switch main',
    'cd sub && git switch main',
    'gh pr merge 42',
    'node skills/baco-sdd/scripts/baco.mjs waive-review ENT-004 --reason x',
    'antigravity -p "x" --agent foo',
  ]) {
    const r = run(bash(repo, cmd), state);
    const out = json(r)?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', `conductor must be denied on ask match: ${cmd}`);
    assert.match(out.permissionDecisionReason, /permissions\.ask/, cmd);
  }
  const subDenied = json(run(bash(repo, 'git switch main', CONDUCTOR, { agent_id: 'sub-1' }), state))?.hookSpecificOutput;
  assert.equal(subDenied?.permissionDecision, 'deny', 'subagent of running session also denied on ask match');
  // Matching Edit rule denied.
  const editDenied = json(run(editFile(repo, join(repo, 'secret.txt')), state))?.hookSpecificOutput;
  assert.equal(editDenied?.permissionDecision, 'deny');
  assert.match(editDenied.permissionDecisionReason, /Edit\(secret\.txt\)/);
  // Non-matching commands stay allowed.
  assert.equal(run(bash(repo, 'git switch baco/ENT-004'), state).stdout, '');
  assert.equal(run(editFile(repo, join(repo, 'src/ok.js')), state).stdout, '');
  // Another conversation, or when the delivery stops running, is NOT blocked by the ask guard.
  assert.equal(run(bash(repo, 'git switch main', OTHER), state).stdout, '');
  writeFileSync(join(repo, PROGRESS), progress('fim'));
  assert.equal(run(bash(repo, 'git switch main'), state).stdout, '');
});

// Account rotation puts `HOME='...'`, `CODEX_HOME='...'` or `CLAUDE_CONFIG_DIR='...'` before the call.
test('calls with an account prefix count as standalone calls for the three tools; chained ones are still denied', async () => {
  const repo = await repoWith('rodando');
  const good = [
    "HOME='/x/baco-accounts-1000/antigravity-aaa/home' antigravity -p \"Confira\" --settings .baco/antigravity/leitura.json --model x --output-format json > .baco/logs/out.json",
    "cd .worktrees/T-001 && HOME='/x/home' antigravity -p \"Implemente\" --settings .agents/baco-construcao.json --model x --mode accept-edits --print-timeout 0 --output-format json < /dev/null",
    "CODEX_HOME='/x/codex-contas/x1' codex exec -m x -s read-only -C . -o out.md \"prompt\"",
    "CLAUDE_CONFIG_DIR='/x/claude-contas/c1' CLAUDE_CODE_ENTRYPOINT=baco-sdd claude -p \"prompt\" --model haiku < /dev/null > .baco/logs/out.md",
  ];
  for (const cmd of good) {
    const r = run(bash(repo, cmd), tmp());
    assert.equal(r.stdout, '', `expected allow for: ${cmd}`);
  }
  const bad = [
    "HOME='/x/home' antigravity -p \"x\" --settings .baco/antigravity/leitura.json; echo fim",
    "CODEX_HOME='/x' codex exec -m x -s read-only -C . -o out.md \"prompt\" && echo ok",
    "CLAUDE_CONFIG_DIR='/x' claude -p \"prompt\" | tail -n 3",
  ];
  for (const cmd of bad) {
    const out = json(run(bash(repo, cmd), tmp()))?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', `expected deny for: ${cmd}`);
  }
});

test('Claude Code autonomous run: an ask rule matches past a leading variable assignment, as Claude Code does', async () => {
  const repo = await repoWith('rodando');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: ['Bash(antigravity *--agent*)', 'Bash(codex exec *workspace-write*)'] } }));
  const state = tmp();
  for (const cmd of ["HOME='/x/home' antigravity -p \"x\" --agent foo", "CODEX_HOME='/x' codex exec -s workspace-write -C . \"p\""]) {
    const out = json(run(bash(repo, cmd), state))?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /permissions\.ask/, cmd);
  }
  assert.equal(run(bash(repo, "HOME='/x/home' antigravity -p \"x\" --settings .baco/antigravity/leitura.json"), state).stdout, '');
});

test('Claude Code autonomous run: editing .claude/ is denied before Claude Code prompts the human', async () => {
  const repo = await repoWith('rodando');
  const state = tmp();
  const projEdit = json(run(editFile(repo, join(repo, '.claude', 'settings.local.json')), state))?.hookSpecificOutput;
  assert.equal(projEdit?.permissionDecision, 'deny');
  assert.match(projEdit.permissionDecisionReason, /\.claude\//);
  const subEdit = json(run(editFile(repo, join(repo, '.claude', 'settings.json'), CONDUCTOR, { agent_id: 'sub-1' }), state))?.hookSpecificOutput;
  assert.equal(subEdit?.permissionDecision, 'deny');
  const userEdit = json(run(editFile(repo, join(state, '.claude', 'settings.json')), state))?.hookSpecificOutput;
  assert.equal(userEdit?.permissionDecision, 'deny');
  // Allowed when not running autonomously or in another conversation.
  assert.equal(run(editFile(repo, join(repo, '.claude', 'settings.local.json'), OTHER), state).stdout, '');
  writeFileSync(join(repo, PROGRESS), progress('parado por pergunta'));
  assert.equal(run(editFile(repo, join(repo, '.claude', 'settings.local.json')), state).stdout, '');
});

test('Claude Code conductor: the host memory is denied while running and after the run ended, other conversations left alone', async () => {
  const repo = await repoWith('rodando');
  const state = tmp();
  const memory = join(state, '.claude', 'projects', '-x-proj', 'memory', 'licao.md');
  const index = join(state, '.claude', 'projects', '-x-proj', 'memory', 'MEMORY.md');
  const running = json(run(editFile(repo, memory), state))?.hookSpecificOutput;
  assert.equal(running?.permissionDecision, 'deny');
  assert.match(running.permissionDecisionReason, /memória/);
  // The conductor wrote the final Situação and kept writing records: the memory stays closed to it.
  writeFileSync(join(repo, PROGRESS), progress('juntada na develop; pronta para testar'));
  const ended = json(run(editFile(repo, index), state))?.hookSpecificOutput;
  assert.equal(ended?.permissionDecision, 'deny');
  assert.match(ended.permissionDecisionReason, /Lições aprendidas/);
  // The true motive: outside the project, seen only by this tool and account, never read by the
  // other tools or by the next conductors. Not a confirmation card (the Ratoeira allows the write).
  for (const r of [running.permissionDecisionReason, ended.permissionDecisionReason]) {
    assert.match(r, /fora do projeto/);
    assert.match(r, /só esta ferramenta, nesta conta/);
    assert.match(r, /Antigravity, Codex/);
    assert.match(r, /próximos condutores/);
    assert.match(r, /## Pendências/);
    assert.match(r, /proposta no resumo do fim/);
    assert.doesNotMatch(r, /confirmação/);
    assert.doesNotMatch(r, /[–—]/);
  }
  // Once ended, other paths are the person's business again, and other conversations are never touched.
  assert.equal(run(editFile(repo, join(repo, '.claude', 'settings.local.json')), state).stdout, '');
  assert.equal(run(editFile(repo, memory, OTHER), state).stdout, '');
});

test('Claude Code autonomous stage: permissions.ask and .claude/ edits are also blocked while stage runs', async () => {
  const repo = await stageRepo('rodando');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({
    permissions: { ask: ['Bash(git switch develop*)'] },
  }));
  const state = tmp();
  const r = json(run(bash(repo, 'git switch develop'), state))?.hookSpecificOutput;
  assert.equal(r?.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /spec-pedidos/);
  const e = json(run(editFile(repo, join(repo, '.claude', 'settings.local.json')), state))?.hookSpecificOutput;
  assert.equal(e?.permissionDecision, 'deny');
});

test('Claude Code handoff transition (parado para conversa nova): permissions.ask and .claude/ edits stay denied while Stop stays allowed', async () => {
  const repo = await repoWith('parado para conversa nova (2026-12-05 03:56)');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({
    permissions: { ask: ['Bash(git push * develop*)', 'Bash(git switch main*)'] },
  }));
  const state = tmp();
  const chainedPush = 'git push -q -u origin baco/ENT-004 2>&1 | tail -3; gh pr create --draft --base develop --head baco/ENT-004 --title "ENT-004"';
  const r = run(bash(repo, chainedPush), state);
  const out = json(r)?.hookSpecificOutput;
  assert.equal(out?.permissionDecision, 'deny', 'chained git push + --base develop must be denied before human prompt even if Situação was left as parado para conversa nova');
  assert.match(out.permissionDecisionReason, /permissions\.ask/);
  assert.match(out.permissionDecisionReason, /git push \* develop\*/);
  assert.match(out.permissionDecisionReason, /Situação.*rodando/i);

  const e = json(run(editFile(repo, join(repo, '.claude', 'settings.local.json')), state))?.hookSpecificOutput;
  assert.equal(e?.permissionDecision, 'deny');
  assert.match(e.permissionDecisionReason, /Situação.*rodando/i);

  // Editing progresso.md or running a non-ask command stays allowed so the new conductor can flip Situação to rodando.
  assert.equal(run(editFile(repo, join(repo, PROGRESS)), state).stdout, '');
  assert.equal(run(bash(repo, 'git push -q -u origin baco/ENT-004'), state).stdout, '');
  // Stop stays allowed so the outgoing conversation can finish its handoff.
  assert.equal(run(stop(repo), state).stdout, '');

  // Same protection for a stage file left in parado para conversa nova.
  const sRepo = await stageRepo('parado para conversa nova');
  mkdirSync(join(sRepo, '.claude'), { recursive: true });
  writeFileSync(join(sRepo, '.claude', 'settings.local.json'), JSON.stringify({
    permissions: { ask: ['Bash(git push * main*)'] },
  }));
  const sr = json(run(bash(sRepo, 'git push origin docs/x; gh pr create --base main'), state))?.hookSpecificOutput;
  assert.equal(sr?.permissionDecision, 'deny');
  assert.match(sr.permissionDecisionReason, /spec-pedidos/);
});

// `baco harness-answer` tells the conductor what to do next in its own lines (the Ratoeira
// conversation to conclude, the account to switch, the resume to run). A pipe into head, tail, grep
// or cut, or a redirection of its output, hid the conclude line in a real delivery and left three
// conversations open; the guard refuses those forms in any BACO project, for both hosts.
test('harness-answer with its output filtered or redirected is denied; plain, with 2>&1 or with --json is allowed', async () => {
  const repo = track(await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n' }));
  const B = 'node /x/skills/baco-sdd/scripts/baco.mjs';
  const denied = [
    `${B} harness-answer a.json --out a.md --harness antigravity 2>&1 | tail -1`,
    `${B} harness-answer a.json --out a.md | head -1`,
    `cd .worktrees/T-001 && $B harness-answer a.json --out a.md 2>&1 | grep -v x; git status --short`,
    `baco harness-answer a.json --out a.md > .baco/logs/x.txt`,
    `baco harness-answer a.json --out a.md >/dev/null 2>&1`,
    `baco harness-answer a.json --out a.md &> log.txt`,
  ];
  for (const cmd of denied) {
    const out = json(run(bash(repo, cmd, OTHER), tmp()))?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /harness-answer/);
    assert.match(out.permissionDecisionReason, /sem filtro|inteira/);
  }
  const allowed = [
    `${B} harness-answer a.json --out a.md --harness antigravity`,
    `${B} harness-answer a.json --out a.md 2>&1`,
    `cd .worktrees/T-001 && ${B} harness-answer a.json --out a.md --agent task-reviewer`,
    `${B} harness-answer a.json --out a.md --json`,
    `grep -c harness-answer .baco/logs/uso.txt | head -1`,
    `cat references/ambientes.md | grep "harness-answer"`,
  ];
  for (const cmd of allowed) assert.equal(run(bash(repo, cmd, OTHER), tmp()).stdout, '', cmd);
  const runCmd = (command) => ({
    hookEventName: 'PreToolUse', conversationId: CONDUCTOR, cwd: repo, transcriptPath: AGY_MAIN(),
    toolCall: { id: 'call-3', name: 'run_command', args: { CommandLine: command } },
  });
  assert.equal(json(runAgy(runCmd(denied[0]), tmp())).decision, 'deny');
  assert.deepEqual(json(runAgy(runCmd(allowed[0]), tmp())), { decision: 'allow' });
});

// `baco harness-run wait` prints the same kind of next steps (the conversations to conclude, an
// account switched, a resume), and `start` starts an AI call: wait is never filtered, start runs alone.
test('harness-run: wait with its output filtered is denied; start chained with anything is denied; both alone are allowed', async () => {
  const repo = track(await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n' }));
  const B = 'node /x/skills/baco-sdd/scripts/baco.mjs';
  for (const cmd of [`${B} harness-run wait | tail -5`, `${B} harness-run wait --max 540 2>&1 | grep concluir`, `$B harness-run wait > .baco/logs/w.txt`, `${B} harness-run start --calls batch.json --wait > out.txt`]) {
    const out = json(run(bash(repo, cmd, OTHER), tmp()))?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /harness-run wait/);
  }
  for (const cmd of [`${B} harness-run start --calls .baco/logs/c.json && ${B} harness-run wait`, `${B} harness-run start --harness antigravity --prompt "x" ; echo ok`]) {
    const out = json(run(bash(repo, cmd, OTHER), tmp()))?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /sozinha/);
  }
  for (const cmd of [
    `${B} harness-run wait`, `${B} harness-run wait --max 540 --de pessoa%40example.com 2>&1`, `${B} harness-run wait --json`,
    `${B} harness-run start --harness antigravity --agent task-reviewer --model m --prompt "a | b && c" --answer .baco/logs/r.md`,
    `${B} harness-run start --calls .baco/logs/c.json`, `ls .baco/logs/harness-run | head -3`,
  ]) assert.equal(run(bash(repo, cmd, OTHER), tmp()).stdout, '', cmd);
});

// `baco review-task --start` starts the reviewer's call through the same harness-run; without
// `--start` it only writes the request, so it is an ordinary engine command.
test('review-task: --start runs alone, --start --wait keeps its output whole, and without --start nothing is asked of it', async () => {
  const repo = track(await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n' }));
  const B = 'node /x/skills/baco-sdd/scripts/baco.mjs';
  const runCmd = (command) => ({
    hookEventName: 'PreToolUse', conversationId: CONDUCTOR, cwd: repo, transcriptPath: AGY_MAIN(),
    toolCall: { id: 'call-4', name: 'run_command', args: { CommandLine: command } },
  });
  for (const [cmd, reason] of [
    [`${B} review-task ENT-001 T-001 --start --wait > .baco/logs/w.txt`, /review-task/],
    [`$B review-task ENT-001 T-001 --start && git status`, /sozinha/],
    [`${B} review-task ENT-001 T-001 --start ; echo ok`, /sozinha/],
  ]) {
    const out = json(run(bash(repo, cmd, OTHER), tmp()))?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, reason);
    assert.equal(json(runAgy(runCmd(cmd), tmp())).decision, 'deny', cmd);
  }
  for (const cmd of [
    `${B} review-task ENT-001 T-001 --start --wait 2>&1`, `${B} review-task ENT-001 T-001 --note "a | b && c" --start`,
    `cd app && ${B} review-task ENT-001 T-001 --start --wait`, `${B} review-task ENT-001 T-001 && git status`,
    `${B} review-task ENT-001 T-001 --json | head -3`, `${B} review-task ENT-001 T-001 --note "sem --start" | head -3`,
  ]) {
    assert.equal(run(bash(repo, cmd, OTHER), tmp()).stdout, '', cmd);
    assert.deepEqual(json(runAgy(runCmd(cmd), tmp())), { decision: 'allow' }, cmd);
  }
});

// A conversation opened by another one in the Ratoeira starts in auto mode, not in the bypass of the
// conversation that opened it. In one real overnight run an `ssh ... sudo` on a staging server became
// a permission card and the delivery waited 2h13 for it; a loop with `rm "$W/$f"` tripped Claude
// Code's built-in removal check, whose card timed out.
test('Claude Code autonomous run outside bypass: sudo and ssh are denied before they become a permission card', async () => {
  const repo = await repoWith('rodando');
  const state = tmp();
  const prompting = [
    `timeout 60 ssh -o BatchMode=yes staging 'cd /srv/app && sudo -n grep -c X .env'`,
    'sudo systemctl restart app',
    'cd infra && ssh host uptime',
    'git status; sudo -n true',
    'env FOO=1 nice -n 5 sudo ls',
  ];
  for (const mode of ['auto', 'default', 'acceptEdits']) {
    for (const cmd of prompting) {
      const out = json(run(bash(repo, cmd, CONDUCTOR, { permission_mode: mode }), state))?.hookSpecificOutput;
      assert.equal(out?.permissionDecision, 'deny', `${mode}: ${cmd}`);
      assert.match(out.permissionDecisionReason, /Bypass/);
      assert.match(out.permissionDecisionReason, /Esperando a pessoa/);
    }
  }
  const sub = json(run(bash(repo, prompting[0], CONDUCTOR, { permission_mode: 'auto', agent_id: 'sub-1' }), state))?.hookSpecificOutput;
  assert.equal(sub?.permissionDecision, 'deny', 'a subagent runs in the same mode');
  // In bypass (or dontAsk, which never shows a card), with no mode, outside a running delivery or in
  // another conversation, nothing changes.
  for (const extra of [{ permission_mode: 'bypassPermissions' }, { permission_mode: 'dontAsk' }, {}]) {
    assert.equal(run(bash(repo, prompting[0], CONDUCTOR, extra), state).stdout, '', JSON.stringify(extra));
  }
  assert.equal(run(bash(repo, prompting[0], OTHER, { permission_mode: 'auto' }), state).stdout, '');
  // Words that only look like the programs are not them.
  for (const cmd of ['grep -n sudo docs/operacao.md', 'echo "ssh host"', 'git log --grep=ssh', 'ls ~/.ssh']) {
    assert.equal(run(bash(repo, cmd, CONDUCTOR, { permission_mode: 'auto' }), state).stdout, '', cmd);
  }
  writeFileSync(join(repo, PROGRESS), progress('fim'));
  assert.equal(run(bash(repo, prompting[0], CONDUCTOR, { permission_mode: 'auto' }), state).stdout, '');
});

test('Claude Code autonomous run: rm with a variable in its target is denied in any mode; literal paths pass', async () => {
  const repo = await repoWith('rodando');
  const state = tmp();
  for (const cmd of [
    'W=.worktrees/T-001; for f in .bashrc .profile; do [ -f "$W/$f" ] && rm "$W/$f"; done',
    'rm -f "$TARGET"',
    'rm -r ${DIR}/build',
  ]) {
    for (const mode of ['bypassPermissions', 'auto']) {
      const out = json(run(bash(repo, cmd, CONDUCTOR, { permission_mode: mode }), state))?.hookSpecificOutput;
      assert.equal(out?.permissionDecision, 'deny', `${mode}: ${cmd}`);
      assert.match(out.permissionDecisionReason, /worktree-remove/);
    }
  }
  for (const cmd of ['rm .worktrees/T-001/.bashrc', 'rm -f "/tmp/x y.txt"', "grep -c '$W' notes.md", 'echo rm "$X"']) {
    assert.equal(run(bash(repo, cmd, CONDUCTOR, { permission_mode: 'auto' }), state).stdout, '', cmd);
  }
  assert.equal(run(bash(repo, 'rm "$TARGET"', OTHER, { permission_mode: 'auto' }), state).stdout, '');
});

// A conductor that handed its run over at a switch (Ratoeira: abrir, soltar, concluir) and is woken
// afterwards by the end of its own background command, a subagent's result or another conversation's
// message does no work: it concludes itself again and ends. In a real delivery a woken previous
// conductor read the test results, wrote a report and stayed open in the Ratoeira's list.
const OLD_LINK = `/portal/?chat=claude%3A${CONDUCTOR}&de=pessoa%40example.com`;
const NEW_LINK = `/portal/?chat=claude%3A${OTHER}&de=pessoa%40example.com`;
const handedOver = (status = 'rodando', { conductor = NEW_LINK, trocas = `2026-12-08 03:10, conversa anterior ${OLD_LINK}, conversa nova "Construção 05"` } = {}) => progress(status, { conductor })
  .replace('- **Próximo passo:**', `- **Trocas de conversa:** ${trocas}\n- **Próximo passo:**`);
const handedOverRepo = async (status, opts) => track(await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n', [PROGRESS]: handedOver(status, opts) }));
const runIn = (env) => (input, stateDir) => spawnSync(process.execPath, [HOOK], {
  input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, TMPDIR: stateDir, HOME: stateDir, ...env },
});
const inRat = runIn({ BACO_RATOEIRA: '1' });
const outsideRat = runIn({ BACO_RATOEIRA: '0' });

// Claude Code transcript lines: a turn starts with a user line that carries `turnOrigin` (`human`,
// `task_notification`, `peer` for a subagent's hand-back, `scheduled`); tool results carry none.
const ccTranscript = (...entries) => {
  const file = join(tmp(), 'conversa.jsonl');
  writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`);
  return file;
};
const ccTurn = (origin, content, uuid = `turno-${origin}`) => ({ type: 'user', uuid, isSidechain: false, turnOrigin: origin, message: { role: 'user', content } });
const NOTICE = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
const ccCall = (name, input) => ({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input }] } });
const ccResult = { type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } };
const CONCLUDE = ccCall('mcp__ratoeira__conversa', { acao: 'concluir' });
// The switch turn: the person's request, then abrir, soltar and concluir; then a notification wakes it.
const switchTurn = () => [ccTurn('human', 'continuar'), ccCall('mcp__ratoeira__conversa', { acao: 'abrir', titulo: 'Construção 05' }), ccResult, CONCLUDE, ccResult];
const woken = (...rest) => ccTranscript(...switchTurn(), ccTurn('task_notification', NOTICE), ...rest);

test('Ratoeira: a previous conductor woken by a background command is told, once, to leave closure to the successor', async () => {
  const repo = await handedOverRepo('rodando');
  const transcript = woken(ccCall('Bash', { command: 'tail -1 .baco/logs/x.out' }), ccResult);
  const state = tmp();
  const out = json(inRat(stop(repo, CONDUCTOR, { transcript_path: transcript }), state));
  assert.equal(out?.decision, 'block');
  assert.match(out.reason, /ENT-004/);
  assert.match(out.reason, /concluir/);
  assert.match(out.reason, /conversa nova.*pelo link/);
  assert.match(out.reason, /aviso importante/);
  assert.match(out.reason, /não leia arquivo, não rode comando/);
  // The second Stop of the same wake-up passes: the hook cannot see whether the model obeyed.
  assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: transcript, stop_hook_active: true }), state).stdout, '');
  // The new conductor is still the conductor: its Stop keeps the run going.
  assert.match(json(inRat(stop(repo, OTHER), tmp())).reason, /Situação: rodando/);
});

test('Ratoeira: a woken previous conductor that already concluded itself in this turn ends freely', async () => {
  const repo = await handedOverRepo('rodando');
  assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: woken(CONCLUDE, ccResult) }), tmp()).stdout, '');
  // A conclude with a link closes another conversation, not this one.
  const other = woken(ccCall('mcp__ratoeira__conversa', { acao: 'concluir', link: '/portal/?chat=codex%3Aabc&de=x' }), ccResult);
  assert.equal(json(inRat(stop(repo, CONDUCTOR, { transcript_path: other }), tmp())).decision, 'block');
  // The switch turn itself: it concluded before ending, so its Stop passes even once the new conversation took over.
  assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: ccTranscript(...switchTurn()) }), tmp()).stdout, '');
});

test('Ratoeira: a subagent hand-back, a scheduled wake-up or another conversation\'s message also count; the person writing does not', async () => {
  const repo = await handedOverRepo('rodando');
  for (const [origin, content] of [['peer', 'relatório do subagente'], ['scheduled', 'conferir'], ['human', '<ratoeira-conversa de="Construção 05">pronto</ratoeira-conversa>']]) {
    const t = ccTranscript(...switchTurn(), ccTurn(origin, content));
    assert.equal(json(inRat(stop(repo, CONDUCTOR, { transcript_path: t }), tmp()))?.decision, 'block', origin);
  }
  const person = ccTranscript(...switchTurn(), ccTurn('human', 'o que falta?'));
  assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: person }), tmp()).stdout, '', 'the person asked something here');
});

test('Ratoeira: another conversation\'s message is recognized after notice or delegation blocks and a [Name]: prefix, never when buried in the person\'s text', async () => {
  const repo = await handedOverRepo('rodando');
  const MSG = '<ratoeira-conversa de="Construção 05">pronto</ratoeira-conversa>';
  const fromRatoeira = [
    `<ratoeira-avisos>\n- lembrete: revisar o PR\n</ratoeira-avisos>\n${MSG}`,
    `<ratoeira-delegou de="RAIZ - Organização">pedido repassado</ratoeira-delegou>\n\n${MSG}`,
    `<ratoeira-avisos>aviso 1</ratoeira-avisos><ratoeira-delegou>x</ratoeira-delegou> ${MSG}`,
    `[Construção 05]: ${MSG}`,
    `  [Ana]: <ratoeira-avisos>aviso</ratoeira-avisos>\n${MSG}`,
  ];
  for (const content of fromRatoeira) {
    for (const shape of [content, [{ type: 'text', text: content }]]) {
      const t = ccTranscript(...switchTurn(), ccTurn('human', shape));
      assert.equal(json(inRat(stop(repo, CONDUCTOR, { transcript_path: t }), tmp()))?.decision, 'block', content);
    }
  }
  const byPerson = [
    `olha o que chegou: ${MSG}`,
    `[Ana]: veja isto ${MSG}`,
    `<ratoeira-avisos>aviso</ratoeira-avisos>\no que falta? ${MSG}`,
    `<ratoeira-avisos>aviso sem fim\n${MSG}`,
    '<ratoeira-avisos>aviso</ratoeira-avisos>\no que falta?',
  ];
  for (const content of byPerson) {
    const t = ccTranscript(...switchTurn(), ccTurn('human', content));
    assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: t }), tmp()).stdout, '', content);
  }
});

test('a previous conductor is found through "Trocas de conversa" or "(antes: ...)", in any situation, also for a stage', async () => {
  const t = () => woken();
  const viaTrocas = await handedOverRepo('fim');
  assert.equal(json(inRat(stop(viaTrocas, CONDUCTOR, { transcript_path: t() }), tmp())).decision, 'block');
  const viaAntes = await handedOverRepo('parado por pergunta', { conductor: `${NEW_LINK} (antes: ${OLD_LINK})`, trocas: 'nenhuma' });
  assert.equal(json(inRat(stop(viaAntes, CONDUCTOR, { transcript_path: t() }), tmp())).decision, 'block');
  const stageFile = stage('rodando', { conductor: NEW_LINK }).replace('- **Próximo passo:**', `- **Trocas de conversa:** 2026-12-08 03:10, conversa anterior ${OLD_LINK}\n- **Próximo passo:**`);
  const sRepo = track(await makeRepo({ '.baco/config.yaml': 'language: pt-BR\n', [STAGE]: stageFile }));
  assert.match(json(inRat(stop(sRepo, CONDUCTOR, { transcript_path: t() }), tmp())).reason, /spec-pedidos/);
  // A conversation never named in the run, and a run whose conductor is still this conversation, are left alone.
  assert.equal(inRat(stop(viaTrocas, '0f0e0d0c-0b0a-4909-8807-060504030201', { transcript_path: t() }), tmp()).stdout, '');
  const own = await handedOverRepo('parado para conversa nova', { conductor: OLD_LINK, trocas: `2026-12-08 03:10, conversa anterior ${OLD_LINK}` });
  assert.equal(inRat(stop(own, CONDUCTOR, { transcript_path: t() }), tmp()).stdout, '', 'the switch is still under way');
});

test('a previous conductor: outside the Ratoeira, without a readable transcript, or in a subagent, nothing is blocked', async () => {
  const repo = await handedOverRepo('rodando');
  assert.equal(outsideRat(stop(repo, CONDUCTOR, { transcript_path: woken() }), tmp()).stdout, '');
  assert.equal(inRat(stop(repo, CONDUCTOR), tmp()).stdout, '');
  assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: join(tmp(), 'nao-existe.jsonl') }), tmp()).stdout, '');
  assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: woken(), agent_id: 'a1' }), tmp()).stdout, '');
  assert.equal(inRat(bash(repo, 'tail -1 .baco/logs/x.out', CONDUCTOR, { transcript_path: woken(), agent_id: 'a1' }), tmp()).stdout, '');
});

test('Ratoeira: each wake-up gets its own single block, within the hourly limit', async () => {
  const repo = await handedOverRepo('rodando');
  const state = tmp();
  for (let i = 0; i < 3; i++) {
    const t = ccTranscript(...switchTurn(), ccTurn('task_notification', NOTICE, `aviso-${i}`));
    assert.equal(json(inRat(stop(repo, CONDUCTOR, { transcript_path: t }), state)).decision, 'block', `wake-up ${i}`);
    assert.equal(inRat(stop(repo, CONDUCTOR, { transcript_path: t, stop_hook_active: true }), state).stdout, '');
  }
});

test('Claude Code, Ratoeira: a woken previous conductor may not run a command or edit a file', async () => {
  const repo = await handedOverRepo('rodando');
  const state = tmp();
  const t = woken();
  for (const input of [bash(repo, 'tail -1 .baco/logs/x.out', CONDUCTOR, { transcript_path: t }), editFile(repo, join(repo, 'relatorio.md'), CONDUCTOR, { transcript_path: t })]) {
    const out = json(inRat(input, state))?.hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', input.tool_name);
    assert.match(out.permissionDecisionReason, /concluir/);
    assert.match(out.permissionDecisionReason, /ENT-004/);
  }
  // The person writing to it, outside the Ratoeira, and the new conductor are left alone.
  const person = ccTranscript(...switchTurn(), ccTurn('human', 'o que falta?'));
  assert.equal(inRat(bash(repo, 'git log -1', CONDUCTOR, { transcript_path: person }), state).stdout, '');
  assert.equal(outsideRat(bash(repo, 'git log -1', CONDUCTOR, { transcript_path: t }), state).stdout, '');
  assert.equal(inRat(bash(repo, 'git log -1', OTHER, { transcript_path: t }), state).stdout, '');
});

// Antigravity: a background command's end comes back as a system message `[Message] ... Task id
// "<id>/task-N" finished with result`; a tool call is a PLANNER_RESPONSE with `tool_calls`, whose
// arguments are JSON-encoded strings.
const agyLines = (...entries) => {
  const file = join(tmp(), 'transcript_full.jsonl');
  writeFileSync(file, `${entries.map((e, i) => JSON.stringify({ step_index: i, status: 'DONE', ...e })).join('\n')}\n`);
  return file;
};
const AGY_OLD = `/portal/?chat=antigravity%3A${CONDUCTOR}&de=pessoa%40example.com`;
const AGY_NEW = `/portal/?chat=antigravity%3A${OTHER}&de=pessoa%40example.com`;
const agyRequest = (text) => ({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const agyConclude = { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_ratoeira_conversa', args: { acao: '"concluir"' } }] };
const agyTaskDone = { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T03:20:00Z sender=${CONDUCTOR}/task-7 priority=MESSAGE_PRIORITY_HIGH content=Task id "${CONDUCTOR}/task-7" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>` };
const agyRunAt = (env) => (input, stateDir) => spawnSync(process.execPath, [HOOK, '--host', 'antigravity'], {
  input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, TMPDIR: stateDir, HOME: stateDir, ...env },
});

test('antigravity, Ratoeira: a previous conductor woken by a finished background command is told once to leave closure to the successor', async () => {
  const repo = await handedOverRepo('rodando', { conductor: AGY_NEW, trocas: `2026-12-08 03:10, conversa anterior ${AGY_OLD}` });
  const agy = agyRunAt({ BACO_RATOEIRA: '1' });
  const wokenT = agyLines(agyRequest('continuar'), agyConclude, agyTaskDone);
  const out = json(agy(agyStop(repo, CONDUCTOR, {}, wokenT), tmp()));
  assert.equal(out.decision, 'continue');
  assert.match(out.reason, /concluir/);
  assert.deepEqual(json(agy(agyStop(repo, CONDUCTOR, { continuationActive: true }, wokenT), tmp())), {}, 'second Stop passes');
  assert.deepEqual(json(agy(agyStop(repo, CONDUCTOR, {}, agyLines(agyRequest('continuar'), agyTaskDone, agyConclude)), tmp())), {}, 'already concluded');
  assert.deepEqual(json(agy(agyStop(repo, CONDUCTOR, {}, agyLines(agyRequest('continuar'), agyConclude, agyRequest('o que falta?'))), tmp())), {}, 'the person wrote');
  assert.deepEqual(json(agyRunAt({ BACO_RATOEIRA: '0' })(agyStop(repo, CONDUCTOR, {}, wokenT), tmp())), {}, 'outside the Ratoeira');
  // The command guard stays in Claude Code, where the turn's origin is a field of the transcript.
  const cmd = { hookEventName: 'PreToolUse', conversationId: CONDUCTOR, cwd: repo, transcriptPath: wokenT, toolCall: { id: 'c1', name: 'run_command', args: { CommandLine: 'tail -1 x.out' } } };
  assert.deepEqual(json(agy(cmd, tmp())), { decision: 'allow' });
});

test('antigravity, Ratoeira: another conversation\'s message is recognized with leading notice blocks or a [Name]: prefix, not when buried in the person\'s text', async () => {
  const repo = await handedOverRepo('rodando', { conductor: AGY_NEW, trocas: `2026-12-08 03:10, conversa anterior ${AGY_OLD}` });
  const agy = agyRunAt({ BACO_RATOEIRA: '1' });
  const MSG = '<ratoeira-conversa de="Construção 05">pronto</ratoeira-conversa>';
  for (const text of [MSG, `<ratoeira-avisos>aviso</ratoeira-avisos>\n${MSG}`, `<ratoeira-delegou>x</ratoeira-delegou>\n${MSG}`, `[Construção 05]: ${MSG}`]) {
    const t = agyLines(agyRequest('continuar'), agyConclude, agyRequest(text));
    assert.equal(json(agy(agyStop(repo, CONDUCTOR, {}, t), tmp())).decision, 'continue', text);
  }
  for (const text of [`olha o que chegou: ${MSG}`, `[Ana]: veja isto ${MSG}`]) {
    const t = agyLines(agyRequest('continuar'), agyConclude, agyRequest(text));
    assert.deepEqual(json(agy(agyStop(repo, CONDUCTOR, {}, t), tmp())), {}, text);
  }
});

test('chained git push is denied across all three hosts; standalone and cd && git push are allowed', async () => {
  const repo = await repoWith('fim');
  const bad = [
    'git push -u origin baco/ENT-004 && gh pr create --base main --title "x"',
    'git push origin baco/ENT-004; git status',
    'git push origin baco/ENT-004 | cat',
    'git status && git push origin baco/ENT-004',
  ];
  const good = [
    'git push -u origin baco/ENT-004',
    'cd .worktrees/T-001 && git push -u origin baco/ENT-004',
    'git -C . push origin baco/ENT-004',
    'git log --grep="git push && main" -n 1',
  ];
  for (const cmd of bad) {
    assert.equal(json(run(bash(repo, cmd), tmp()))?.hookSpecificOutput?.permissionDecision, 'deny', `claude deny: ${cmd}`);
    const codex = spawnSync(process.execPath, [HOOK, '--host', 'codex'], { input: JSON.stringify(bash(repo, cmd)), encoding: 'utf8', env: { ...process.env, TMPDIR: tmp(), HOME: tmp() } });
    assert.equal(json(codex)?.hookSpecificOutput?.permissionDecision, 'deny', `codex deny: ${cmd}`);
    const agyCmd = { hookEventName: 'PreToolUse', conversationId: CONDUCTOR, cwd: repo, toolCall: { id: 'p1', name: 'run_command', args: { CommandLine: cmd } } };
    assert.equal(json(runAgy(agyCmd, tmp())).decision, 'deny', `antigravity deny: ${cmd}`);
  }
  for (const cmd of good) {
    assert.equal(run(bash(repo, cmd), tmp()).stdout, '', `claude allow: ${cmd}`);
    const codex = spawnSync(process.execPath, [HOOK, '--host', 'codex'], { input: JSON.stringify(bash(repo, cmd)), encoding: 'utf8', env: { ...process.env, TMPDIR: tmp(), HOME: tmp() } });
    assert.equal(codex.stdout, '', `codex allow: ${cmd}`);
    const agyCmd = { hookEventName: 'PreToolUse', conversationId: CONDUCTOR, cwd: repo, toolCall: { id: 'p2', name: 'run_command', args: { CommandLine: cmd } } };
    assert.deepEqual(json(runAgy(agyCmd, tmp())), { decision: 'allow' }, `antigravity allow: ${cmd}`);
  }
});

test('Ratoeira: concluding another conversation via Antigravity campos or batch links across all three hosts does not count as self-conclusion', async () => {
  // Antigravity: Base 0.23.1+ wraps link/links inside `campos` (JSON string or object).
  const agyRepo = await handedOverRepo('rodando', { conductor: AGY_NEW, trocas: `2026-12-08 03:10, conversa anterior ${AGY_OLD}` });
  const agy = agyRunAt({ BACO_RATOEIRA: '1' });
  const agyCall = (args) => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_ratoeira_conversa', args }] });
  for (const args of [
    { acao: '"concluir"', campos: '{"link":"/portal/?chat=codex%3Aabc&de=x"}' },
    { acao: '"concluir"', campos: '{"links":["/portal/?chat=codex%3Aabc&de=x"]}' },
    { acao: '"concluir"', campos: { link: '/portal/?chat=codex%3Aabc&de=x' } },
    { acao: '"concluir"', campos: { links: ['/portal/?chat=codex%3Aabc&de=x'] } },
    { acao: '"concluir"', campos: 'invalid-json-with-link' },
  ]) {
    const t = agyLines(agyRequest('continuar'), agyTaskDone, agyCall(args));
    assert.equal(json(agy(agyStop(agyRepo, CONDUCTOR, {}, t), tmp())).decision, 'continue', JSON.stringify(args));
  }
  // Empty campos object with acao "concluir" IS self-conclusion.
  const agySelf = agyLines(agyRequest('continuar'), agyTaskDone, agyCall({ acao: '"concluir"', campos: '{}' }));
  assert.deepEqual(json(agy(agyStop(agyRepo, CONDUCTOR, {}, agySelf), tmp())), {}, 'antigravity empty campos concludes itself');

  // Claude Code: batch conclude with `links` array closes other conversations, not itself.
  const ccRepo = await handedOverRepo('rodando');
  const ccBatch = woken(ccCall('mcp__ratoeira__conversa', { acao: 'concluir', links: ['/portal/?chat=codex%3Aabc&de=x'] }), ccResult);
  assert.equal(json(inRat(stop(ccRepo, CONDUCTOR, { transcript_path: ccBatch }), tmp())).decision, 'block', 'claude batch links');
  const ccCampos = woken(ccCall('mcp__ratoeira__conversa', { acao: 'concluir', campos: { link: '/portal/?chat=codex%3Aabc&de=x' } }), ccResult);
  assert.equal(json(inRat(stop(ccRepo, CONDUCTOR, { transcript_path: ccCampos }), tmp())).decision, 'block', 'claude campos link');

  // Codex: function_call batch `links` does not conclude itself; bare concluir does.
  const CODEX_OLD = `/portal/?chat=codex%3A${CONDUCTOR}&de=pessoa%40example.com`;
  const CODEX_NEW = `/portal/?chat=codex%3A${OTHER}&de=pessoa%40example.com`;
  const cxRepo = await handedOverRepo('rodando', { conductor: CODEX_NEW, trocas: `2026-12-08 03:10, conversa anterior ${CODEX_OLD}` });
  const cxTranscript = (...lines) => {
    const file = join(tmp(), 'codex-rollout.jsonl');
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    return file;
  };
  const cxWake = { type: 'response_item', timestamp: '2026-12-08T03:20:00Z', payload: { type: 'message', role: 'user', id: 'u1', content: '<ratoeira-conversa de="Construção 05">pronto</ratoeira-conversa>' } };
  const cxFn = (argumentsObj) => ({ type: 'response_item', payload: { type: 'function_call', name: 'mcp__ratoeira__conversa', arguments: JSON.stringify(argumentsObj) } });
  const cxRun = (tPath) => spawnSync(process.execPath, [HOOK, '--host', 'codex'], {
    input: JSON.stringify(stop(cxRepo, CONDUCTOR, { transcript_path: tPath })), encoding: 'utf8',
    env: { ...process.env, TMPDIR: tmp(), HOME: tmp(), BACO_RATOEIRA: '1' },
  });
  assert.equal(json(cxRun(cxTranscript(cxWake, cxFn({ acao: 'concluir', links: ['/portal/?chat=codex%3Aabc&de=x'] })))).decision, 'block', 'codex batch links');
  assert.deepEqual(json(cxRun(cxTranscript(cxWake, cxFn({ acao: 'concluir' })))), {}, 'codex self conclude');
});
