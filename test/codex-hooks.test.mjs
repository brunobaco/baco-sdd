import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo } from './helpers/tmprepo.mjs';
import { SKILL_ROOT } from './helpers/content.mjs';
import { readHookInput } from '../hooks/host.mjs';
import { maybeSyncBoard } from '../hooks/board-sync.mjs';

const session = '4c06427b-44eb-4157-b303-cc99732800b9';
const repo = (t, config = 'language: pt-BR\n', files = {}) => makeRepo({ '.baco/config.yaml': config, ...files }, t);
function run(name, cwd, fields, env = {}) {
  const input = JSON.stringify({ session_id: session, cwd, hook_event_name: 'PreToolUse', ...fields });
  const output = execFileSync(process.execPath, [join(SKILL_ROOT, '../../hooks', name + '.mjs'), '--host', 'codex'], {
    input, encoding: 'utf8', env: { ...process.env, HOME: cwd, TMPDIR: cwd, BACO_RATOEIRA: '1', BACO_ROLE_CALL: '', ...env },
  });
  return output.trim() ? JSON.parse(output) : {};
}
const patch = (body) => ({ tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch` } });

test('Codex previous conductor concludes an automatic wake once and respects a human turn', async (t) => {
  const cwd = await repo(t, undefined, { 'docs/entregas/ENT-007-item/progresso.md': [
    '## Retomada', '- **Situação:** rodando', '- **Execução autônoma:** sim',
    '- **Conversa condutora:** /portal/?chat=codex%3A9ccb233b-b90e-4981-be5a-bdd786bc43cd',
    `- **Trocas de conversa:** /portal/?chat=codex%3A${session}`, '',
  ].join('\n') });
  const transcript_path = join(cwd, 'rollout.jsonl');
  const guard = fields => run('autonomy-guard', cwd, { transcript_path, ...fields });
  const stop = { hook_event_name: 'Stop' };
  const item = payload => JSON.stringify({ type: 'response_item', payload }) + '\n';
  const wake = item({ type: 'message', role: 'user', content: [{ text: '<ratoeira-conversa>ok' }] });
  writeFileSync(transcript_path, wake);
  assert.equal(guard(patch('*** Delete File: x')).hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(guard({ tool_name: 'Bash', tool_input: { command: 'pwd' } }).hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(guard(stop).reason, /concluir/);
  assert.deepEqual(guard({ ...stop, stop_hook_active: true }), {});
  writeFileSync(transcript_path, wake + item({ type: 'function_call', name: 'mcp__ratoeira__conversa', arguments: '{"acao":"concluir"}' }));
  assert.deepEqual(guard(stop), {});
  writeFileSync(transcript_path, wake + item({ type: 'message', role: 'user', content: [{ text: 'Confira o andamento.' }] }));
  assert.deepEqual(guard(stop), {});
});

test('Codex runs review-task --start alone and keeps its output whole; without --start it is an ordinary command', async (t) => {
  const cwd = await repo(t);
  const B = 'node /x/skills/baco-sdd/scripts/baco.mjs';
  const guard = (command) => run('autonomy-guard', cwd, { tool_name: 'Bash', tool_input: { command } });
  for (const [command, reason] of [
    [`${B} review-task ENT-001 T-001 --start && git status`, /sozinha/], [`${B} review-task ENT-001 T-001 --start ; echo ok`, /sozinha/],
    [`${B} review-task ENT-001 T-001 --start --wait | tail -5`, /review-task/],
  ]) {
    const out = guard(command).hookSpecificOutput;
    assert.equal(out?.permissionDecision, 'deny', command);
    assert.match(out.permissionDecisionReason, reason);
  }
  for (const command of [`cd app && ${B} review-task ENT-001 T-001 --start --wait`, `${B} review-task ENT-001 T-001 --json | head -3`]) assert.deepEqual(guard(command), {}, command);
});

test('Codex autonomy blocks chained calls, questions and premature turns only in the relevant session', async (t) => {
  const cwd = await repo(t, undefined, { 'docs/entregas/ENT-007-item/progresso.md': [
    '## Retomada', '- **Situação:** rodando', '- **Execução autônoma:** sim',
    `- **Conversa condutora:** /portal/?chat=codex%3A${session}`, '',
  ].join('\n') });
  const guard = fields => run('autonomy-guard', cwd, fields);
  for (const tool_name of ['request_user_input', 'functions.request_user_input_async', 'message_user']) {
    assert.equal(guard({ tool_name }).hookSpecificOutput?.permissionDecision, 'deny');
    assert.deepEqual(guard({ tool_name, agent_id: 'child' }), {});
    assert.deepEqual(guard({ tool_name, session_id: 'other' }), {});
  }
  assert.equal(guard({ tool_name: 'Bash', tool_input: { command: 'claude -p test | tail' } }).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(guard({ tool_name: 'Bash', tool_input: { command: 'baco harness-run wait' } }), {});
  const stop = { hook_event_name: 'Stop' };
  assert.deepEqual(guard({ ...stop, agent_id: 'child' }), {});
  assert.deepEqual(guard({ ...stop, session_id: 'other' }), {});
  assert.equal(guard(stop).decision, 'block');
  assert.equal(guard({ ...stop, stop_hook_active: true }).decision, 'block');
  assert.equal(guard({ ...stop, stop_hook_active: true }).decision, 'block');
  assert.deepEqual(guard({ ...stop, stop_hook_active: true }), {});
});

test('Codex board sync schedules each changed progress file once, including shell output', async (t) => {
  const cwd = await repo(t, 'tracker: [files, github]\ngithub:\n  project:\n    owner: example\n    number: 1\n');
  const calls = [];
  const sync = fields => maybeSyncBoard(readHookInput({ cwd, hook_event_name: 'PostToolUse', ...fields }, ['--host', 'codex']), {
    spawnFn: (_, args) => { calls.push(args[2]); },
  });
  const files = patch('*** Update File: readme\n*** Update File: docs/entregas/ENT-002-a/progresso.md\n*** Update File: docs/entregas/ENT-003-b/progresso.md');
  sync({ ...files, agent_id: 'child' });
  assert.deepEqual(calls, []);
  sync(files);
  sync({ tool_name: 'Bash', tool_input: { command: 'cat docs/entregas/ENT-004-c/progresso.md' } });
  sync({ tool_name: 'Bash', tool_input: { command: 'echo x >> docs/entregas/ENT-005-d/progresso.md' } });
  assert.deepEqual(calls, ['ENT-002', 'ENT-003', 'ENT-005']);
});

test('Codex handoff uses the newest request, caps the configured threshold and resets on compaction', async (t) => {
  const cwd = await repo(t, 'context:\n  handoff_at: 1000\n  by_tool:\n    codex: 120000\n');
  const transcript_path = join(cwd, 'rollout.jsonl');
  const fields = { hook_event_name: 'PostToolUse', transcript_path };
  const usage = input_tokens => ({ input_tokens, cached_input_tokens: 45000, output_tokens: 100 });
  const count = (n, window) => ({ type: 'event_msg', payload: { type: 'token_count', info: {
    last_token_usage: usage(n), total_token_usage: usage(900000), model_context_window: window,
  } } });
  const record = n => ({ type: 'token_usage_record', payload: { usage: usage(n), thread_token_usage: usage(900000) } });
  const write = (...rows) => writeFileSync(transcript_path, rows.map(r => JSON.stringify(r)).join('\n') + '\n{');
  write(count(69999, 100000));
  assert.deepEqual(run('context-size', cwd, fields), {});
  write(count(69999, 100000), record(71000));
  assert.deepEqual(run('context-size', cwd, { ...fields, agent_id: 'child' }), {});
  const first = run('context-size', cwd, fields).hookSpecificOutput;
  assert.equal(first.hookEventName, 'PostToolUse');
  assert.match(first.additionalContext, /71000.*70000.*Codex/);
  assert.deepEqual(run('context-size', cwd, fields), {});
  write(count(71000, 100000), { type: 'compacted', payload: {} });
  assert.deepEqual(run('context-size', cwd, fields), {});
  write(count(121000, 258400));
  assert.match(run('context-size', cwd, fields).hookSpecificOutput.additionalContext, /121000.*120000/);
});

test('Codex SessionStart routes a compacted project and excludes spawned threads with a parent session id', async (t) => {
  const cwd = await repo(t);
  const transcript_path = join(cwd, 'rollout.jsonl');
  const fields = { hook_event_name: 'SessionStart', source: 'compact', transcript_path };
  const context = run('baco-context', cwd, fields).hookSpecificOutput;
  assert.equal(context.hookEventName, 'SessionStart');
  assert.match(context.additionalContext, /Retomada/);
  assert.deepEqual(run('baco-context', cwd, { ...fields, agent_id: 'child' }), {});
  writeFileSync(transcript_path, JSON.stringify({ type: 'session_meta', payload: { source: 'exec' } }));
  assert.deepEqual(run('baco-context', cwd, fields, { BACO_ROLE_CALL: '1' }), {});
  assert.ok(run('baco-context', cwd, fields).hookSpecificOutput);
  writeFileSync(transcript_path, JSON.stringify({ type: 'session_meta', payload: { source: { subagent: { thread_spawn: { parent_thread_id: session } } } } }));
  assert.deepEqual(run('baco-context', cwd, fields), {});
});

test('Codex subagent writes stay inside the BACO project for both shell redirections and patches', async (t) => {
  const cwd = await repo(t);
  for (const fields of [
    patch('*** Update File: notes\n*** Move to: ../outside'),
    { tool_name: 'Bash', tool_input: { command: 'echo x > ../outside' } },
  ]) {
    assert.equal(run('write-guard', cwd, { ...fields, agent_id: 'child' }).hookSpecificOutput?.permissionDecision, 'deny');
    assert.deepEqual(run('write-guard', cwd, fields), {});
  }
  assert.deepEqual(run('write-guard', cwd, { ...patch('*** Add File: notes\n+text > ../outside'), agent_id: 'child' }), {});
});

test('Codex rejects the entire patch if any target is on a protected branch', async (t) => {
  const cwd = await repo(t);
  for (const change of ['*** Delete File: src/old', '*** Update File: src/a file', '*** Add File: src/b',
    '*** Update File: .baco/logs/x\n*** Move to: src/destination']) {
    const reply = run('branch-guard', cwd, patch('*** Add File: .baco/logs/ok\n+x\n' + change));
    assert.equal(reply.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(reply.hookSpecificOutput.permissionDecisionReason, /main/);
  }
  assert.deepEqual(run('branch-guard', cwd, patch('*** Add File: .baco/logs/ok\n+*** Delete File: src/ignored')), {});
});
