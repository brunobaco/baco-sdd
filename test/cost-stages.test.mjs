import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { measureUsage } from '../skills/baco-sdd/scripts/extensions/cost/lib/usage.mjs';
import { citedDeliveries, citeText, recordedConversations } from '../skills/baco-sdd/scripts/extensions/cost/lib/stages.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

// `cost measure ENT-NNN` keeps the conversations of another stage that ran in the same project
// folder out of the delivery's total. Every id, model and number below is invented.

const put = (path, lines) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
};
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'baco-stages-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const call = async (dir, ...argv) => {
  const out = { stdout: '', stderr: '' };
  const code = await main([...argv, '--cwd', dir], { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } });
  return { code, ...out };
};

const ENT = 'docs/entregas/ENT-001-a';
const SINCE = Date.parse('2026-03-10T00:00:00Z');
const UNTIL = Date.parse('2026-03-11T00:00:00Z');
const WINDOW = ['--since', '2026-03-10T00:00:00Z', '--until', '2026-03-11T00:00:00Z'];
const AT = '2026-03-10T12:00:00.000Z';
const U = (n) => `0199bbbb-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;

const progress = (ids) => [
  '# Progresso', '', '## Retomada', '',
  `- **Conversa condutora:** [ACME - ENT-001 02](/portal/?chat=claude%3A${ids[0]}&de=x), sessão \`claude-code:${ids[0]}\``,
  '- **Trocas de conversa:**',
  ...ids.slice(1).map((id) => `  - 2026-03-10 09:00, conversa anterior \`claude:${id}\`, conversa nova "ENT-001 02"`),
  '', '## Outra seção', '', `Conversa de outra etapa citada em texto: ${U(99)}`, '',
].join('\n');

const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const claudeLine = (id, input, { content = [{ type: 'text', text: 'x' }], effort, ts = AT, model = 'modelo-forte' } = {}) => ({
  type: 'assistant', timestamp: ts, requestId: `req-${id}`, ...(effort ? { effort, perTurnEffort: effort } : {}),
  message: { id, model, role: 'assistant', content, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } },
});
const subagent = (dir, session, name, lines, meta) => {
  put(join(dir, session, 'subagents', `agent-${name}.jsonl`), lines);
  writeFileSync(join(dir, session, 'subagents', `agent-${name}.meta.json`), JSON.stringify(meta));
};

// Four main conversations in the same folder: the recorded one (cites nothing), one that works on
// ENT-001 by its commands, one that writes a spec for ENT-002, and one that only reads documents
// naming ENT-001 (the text read never counts).
function claudeFixture(base) {
  const dir = join(base, 'claude');
  put(join(dir, `${U(1)}.jsonl`), [claudeLine('a1', 100)]);
  subagent(dir, U(1), 'a', [claudeLine('a2', 10)], { agentType: 'baco:implementer-standard' });
  put(join(dir, `${U(2)}.jsonl`), [
    claudeLine('b1', 200, { content: [bash('t1', 'baco progress ENT-001'), bash('t2', 'git log baco/ENT-001')] }),
    claudeLine('b2', 0, { content: [{ type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: `${ENT}/progresso.md`, old_string: 'ENT-002', new_string: 'ENT-002 ENT-002 ENT-002' } }] }),
  ]);
  put(join(dir, `${U(3)}.jsonl`), [
    claudeLine('c1', 3000, { content: [bash('t4', 'cat docs/entregas/ENT-002-b/plano.md'), bash('t5', 'ls docs/entregas/ENT-001-a docs/entregas/ENT-002-b'), bash('t6', 'baco progress ENT-002')] }),
  ]);
  subagent(dir, U(3), 'c', [claudeLine('c2', 500)], { agentType: 'baco:cold-reader' });
  put(join(dir, `${U(4)}.jsonl`), [
    claudeLine('d1', 4000, { content: [bash('t7', 'cat docs/notas.md')] }),
    { type: 'user', timestamp: AT, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't7', content: 'ENT-001 ENT-001 ENT-001 ENT-001' }] } },
  ]);
  return dir;
}

const repo = (ids, files = {}) => makeRepo({
  '.gitignore': '.baco/logs/\n',
  [`${ENT}/plano.md`]: '# p\n',
  [`${ENT}/progresso.md`]: progress(ids),
  ...files,
});

const measureArgs = (claude, extra = []) => ['cost', 'measure', 'ENT-001', ...WINDOW, '--claude-dir', claude, '--no-codex', '--no-antigravity', '--no-opencode', ...extra];

test('helpers: recorded ids come only from the two Retomada lines; written text does not count as a citation', () => {
  const ids = recordedConversations(progress([U(1), U(2)]));
  assert.deepEqual([...ids].sort(), [U(1), U(2)]);
  const heredoc = citeText({ command: "cat > a.md <<'EOF'\nENT-002 ENT-002\nEOF\nls ENT-001" });
  assert.deepEqual([...citedDeliveries([heredoc])], [['ENT-001', 1]]);
  const patch = citeText({ cite: 'await tools.apply_patch(`*** Begin Patch\n*** Update File: docs/entregas/ENT-001-a/plano.md\n+ENT-002\n+ENT-002\n*** End Patch`)' });
  assert.deepEqual([...citedDeliveries([patch])], [['ENT-001', 1]]);
});

test('measure ENT: only the conversations of the delivery are in the total; the others are shown apart', async (t) => {
  const claude = claudeFixture(tmp(t));
  const dir = await repo([U(1)]);
  const r = await call(dir, ...measureArgs(claude, ['--json']));
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const d = JSON.parse(r.stdout);
  assert.equal(d.separation, 'separated');
  assert.equal(d.total.total, 100 + 10 + 200);
  assert.equal(d.conductor.responses, 3);
  assert.equal(d.conductorSessions.length, 2);
  assert.deepEqual(d.outside.rows.map((x) => [x.harness, x.who, x.responses, x.total]), [
    ['claude-code', 'baco:cold-reader', 1, 500],
    ['claude-code', 'condutor', 2, 7000],
  ]);
  assert.equal(d.outside.total.total, 7500);
  assert.ok(!r.stdout.includes('0199bbbb'), 'no conversation id leaves the engine');

  const w = await call(dir, ...measureArgs(claude, ['--write']));
  assert.equal(w.code, 0, w.stderr);
  assert.match(w.stdout, /Outras etapas no mesmo período \(não entram no total\)/);
  const md = readFileSync(join(dir, ENT, 'custo.md'), 'utf8');
  assert.match(md, /## Outras etapas no mesmo período \(não entram no total\)/);
  assert.match(md, /\| entrega \| claude-code \| condutor \| 2 \| 7000 \|/);
  assert.ok(!md.includes('0199bbbb'));
  // Measuring again replaces the rows of the stage, and nobody sums the part left out.
  await call(dir, ...measureArgs(claude, ['--write']));
  assert.equal(readFileSync(join(dir, ENT, 'custo.md'), 'utf8').match(/\| 7000 \|/g).length, 1);
  const summary = JSON.parse((await call(dir, 'cost', 'summary', 'ENT-001', '--json')).stdout);
  assert.equal(summary.measured.total.total, 310);
  const all = JSON.parse((await call(dir, 'cost', 'summary', '--json')).stdout);
  assert.equal(all.measured.total.total, 310);
  const history = JSON.parse((await call(dir, 'cost', 'history', '--json')).stdout);
  assert.equal(history.total.tokens.total, 310);
});

test('measure ENT: with no main conversation recognized it measures everything and says so', async (t) => {
  const base = tmp(t);
  const claude = join(base, 'claude');
  put(join(claude, `${U(5)}.jsonl`), [claudeLine('e1', 7)]);
  put(join(claude, `${U(6)}.jsonl`), [claudeLine('f1', 8, { content: [bash('t1', 'ls ENT-002')] })]);
  const dir = await repo([U(1)]);
  const r = await call(dir, ...measureArgs(claude, ['--json']));
  const d = JSON.parse(r.stdout);
  assert.equal(d.total.total, 15);
  assert.equal(d.separation, 'not-separated');
  assert.equal(d.outside.total.total, 0);
  const text = await call(dir, ...measureArgs(claude));
  assert.match(text.stdout, /não consegui separar/i);
});

const byWho = (rows) => rows.map((x) => [x.who, x.responses, x.total]).sort();

test('measure ENT: sessions chosen by hand with --session are measured as chosen, with no separation', async (t) => {
  const claude = claudeFixture(tmp(t));
  const dir = await repo([U(1)]);
  const d = JSON.parse((await call(dir, ...measureArgs(claude, ['--session', U(3), '--json']))).stdout);
  assert.equal(d.separation, 'off');
  assert.equal(d.total.total, 3000 + 500);
  assert.deepEqual(byWho(d.rows), [['baco:cold-reader', 1, 500], ['condutor', 1, 3000]]);
  assert.equal(d.outside.total.total, 0);
});

test('measure ENT: a --conductor-session conversation is the delivery\'s with its subagents; the others are still separated', async (t) => {
  const claude = claudeFixture(tmp(t));
  const dir = await repo([U(1)]);
  const d = JSON.parse((await call(dir, ...measureArgs(claude, ['--conductor-session', `claude-code:${U(3)}`, '--json']))).stdout);
  assert.equal(d.separation, 'separated');
  assert.equal(d.total.total, 100 + 10 + 200 + 3000 + 500);
  assert.deepEqual(byWho(d.rows), [
    ['avulsa', 3, 300], ['baco:cold-reader', 1, 500], ['baco:implementer-standard', 1, 10], ['condutor', 1, 3000],
  ]);
  assert.deepEqual(byWho(d.outside.rows), [['avulsa', 1, 4000]]);
});

const usage = (input) => ({ input_tokens: input, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 });
const codexSession = (dir, id, cwd, source, input, items = []) => put(
  join(dir, '2026', '03', '10', `rollout-2026-03-10T12-00-00-${id}.jsonl`), [
    { timestamp: AT, type: 'session_meta', payload: { id, cwd, source } },
    { timestamp: AT, type: 'turn_context', payload: { model: 'modelo-codex', effort: 'high' } },
    ...items.map((payload) => ({ timestamp: AT, type: 'response_item', payload })),
    { timestamp: AT, type: 'token_usage_record', payload: { response_id: `resp-${id}`, usage: usage(input) } },
  ]);
const execJs = (id, cmd) => ({ type: 'custom_tool_call', call_id: id, name: 'exec', input: `text(await tools.exec_command({cmd:\`${cmd}\`}))` });

const runState = (root, id, extra) => put(join(root, '.baco', 'logs', 'harness-run', `${id}.json`), [JSON.stringify({
  id, tool: 'codex', agent: 'spec-auditor', harness: 'codex', model: 'modelo-codex', effort: 'alto', ...extra,
})]);

test('measure ENT: Codex conversations and harness-run calls go to their own stage', async (t) => {
  const base = tmp(t);
  const dir = await repo([U(1)]);
  const sessions = join(base, 'codex');
  const spawned = (parent) => ({ subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } });
  codexSession(sessions, U(10), dir, 'cli', 1, [execJs('x1', 'baco progress ENT-001; ls docs/entregas/ENT-001-a; git log baco/ENT-001')]);
  codexSession(sessions, U(11), dir, spawned(U(10)), 2);
  codexSession(sessions, U(12), dir, 'cli', 1000, [execJs('x2', 'ls specs')]);
  codexSession(sessions, U(13), dir, spawned(U(12)), 2000);
  // Runs: by the delivery in the state, by the answer path, of another delivery, of no delivery.
  codexSession(sessions, U(14), dir, 'exec', 4);
  codexSession(sessions, U(15), dir, 'exec', 8);
  codexSession(sessions, U(16), dir, 'exec', 4000);
  codexSession(sessions, U(17), dir, 'exec', 8000);
  runState(dir, 'run-a', { conversation: U(14), ent: 'ENT-001' });
  runState(dir, 'run-b', { conversation: U(15), ent: null, answer: join(dir, ENT, 'revisao', 'r.md'), prompt: 'Leia' });
  runState(dir, 'run-c', { conversation: U(16), ent: 'ENT-002', answer: join(dir, ENT, 'revisao', 'r2.md') });
  runState(dir, 'run-d', { conversation: U(17), ent: null, answer: join(dir, '.baco', 'logs', 'spec.md'), prompt: 'Audite a spec' });
  // Named only in the prompt: in passing (its commands read specs), or for real.
  codexSession(sessions, U(20), dir, 'exec', 32000, [execJs('x4', 'cat specs/a.md')]);
  codexSession(sessions, U(21), dir, 'exec', 32, [execJs('x5', `cat ${ENT}/aceite.md`)]);
  codexSession(sessions, U(22), dir, 'exec', 64);
  codexSession(sessions, U(23), dir, 'exec', 128, [execJs('x6', 'cat specs/a.md')]);
  runState(dir, 'run-h', { conversation: U(23), answer: join(dir, '.baco', 'logs', 'ent001', 'aceite.md'), prompt: 'Valide' });
  runState(dir, 'run-e', { conversation: U(20), answer: join(dir, '.baco', 'logs', 'a.md'), prompt: 'Audite a spec. A ENT-001 segue em outra branch.' });
  runState(dir, 'run-f', { conversation: U(21), answer: join(dir, '.baco', 'logs', 'b.md'), prompt: 'Valide o aceite da ENT-001' });
  runState(dir, 'run-g', { conversation: U(22), answer: join(dir, '.baco', 'logs', 'c.md'), prompt: 'Valide o aceite da ENT-001' });
  // Plain `codex exec` calls, read by their own commands.
  codexSession(sessions, U(18), dir, 'exec', 16, [execJs('x3', `cat ${ENT}/plano.md`)]);
  codexSession(sessions, U(19), dir, 'exec', 16000);

  const r = await call(dir, 'cost', 'measure', 'ENT-001', ...WINDOW, '--claude-dir', join(dir, 'docs'), '--codex-dir', sessions,
    '--no-antigravity', '--no-opencode', '--conductor-harness', 'codex', '--json');
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const d = JSON.parse(r.stdout);
  assert.equal(d.total.total, 1 + 2 + 4 + 8 + 16 + 32 + 64 + 128);
  assert.equal(d.outside.total.total, 1000 + 2000 + 4000 + 8000 + 16000 + 32000);
});

test('measure ENT: a headless Codex conductor named by --conductor-session separates the other conversations', (t) => {
  const sessions = join(tmp(t), 'codex');
  codexSession(sessions, U(30), '/proj', 'exec', 1);
  codexSession(sessions, U(31), '/proj', 'cli', 1000, [execJs('x1', 'ls specs')]);
  const d = measureUsage({
    claudeDirs: [], codexDirs: [sessions], antigravityDir: null, since: SINCE, until: UNTIL, sessions: null, roots: ['/proj'],
    conductorHarness: 'codex', conductorSessions: new Set([`codex:${U(30)}`]), delivery: { ent: 'ENT-001', recorded: new Set() },
  });
  assert.equal(d.separation, 'separated');
  assert.equal(d.conductor.total, 1);
  assert.equal(d.total.total, 1);
  assert.equal(d.outside.total.total, 1000);
});

test('measure ENT: an Antigravity call recorded by harness-answer is judged by its separate tool steps too', (t) => {
  const base = tmp(t);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text, agent_name text, parent_conversation_id text)');
  const conv = (id, input, command) => {
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(id, JSON.stringify(['file:///proj']), '', '');
    put(join(agy, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: AT, input_tokens: input, output_tokens: 0 },
      { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', created_at: AT, command },
    ]);
  };
  conv('agy-conductor', 1, 'baco progress ENT-001');
  conv('agy-ledger-mine', 2, 'baco progress ENT-001');
  conv('agy-ledger-other', 1000, 'ls specs');
  db.close();
  const ledger = join(base, 'uso.jsonl');
  const row = (id, input) => ({ at: AT, harness: 'antigravity', model: 'm', agent: 'task-reviewer', conversation: id, input, output: 0 });
  put(ledger, [row('agy-ledger-mine', 2), row('agy-ledger-other', 1000)]);
  const d = measureUsage({
    claudeDirs: [], codexDirs: [], antigravityDir: agy, toolLedger: ledger, since: SINCE, until: UNTIL, sessions: null, roots: ['/proj'],
    conductorHarness: 'antigravity', conductorSessions: new Set(['antigravity:agy-conductor']), delivery: { ent: 'ENT-001', recorded: new Set() },
  });
  assert.equal(d.separation, 'separated');
  assert.equal(d.total.total, 1 + 2);
  assert.equal(d.outside.total.total, 1000);
});

test('measure ENT: Antigravity and OpenCode conversations are separated by their commands, paths and recorded id', (t) => {
  const base = tmp(t);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const agy = join(base, 'agy');
  mkdirSync(agy, { recursive: true });
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id text, workspace_uris text, agent_name text, parent_conversation_id text)');
  const conv = (id, input, toolCalls = [], parent = '') => {
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(id, JSON.stringify(['file:///proj']), '', parent);
    put(join(agy, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: AT, input_tokens: input, output_tokens: 0, tool_calls: toolCalls },
    ]);
  };
  const read = (path) => ({ name: 'read_file', args: { Path: path } });
  conv('agy-mine', 1, [read(`/proj/${ENT}/plano.md`), read(`/proj/${ENT}/progresso.md`), { name: 'run_command', args: { CommandLine: 'baco progress ENT-001' } }]);
  conv('agy-child', 2, [], 'agy-mine');
  conv('agy-other', 1000, [read('/proj/specs/a.md')]);
  conv('agy-other-child', 2000, [], 'agy-other');
  // Recorded by harness-answer: judged by its transcript.
  conv('agy-ledger-mine', 4, [read(`/proj/${ENT}/plano.md`)]);
  conv('agy-ledger-other', 4000, [read('/proj/specs/a.md')]);
  db.close();
  const ledger = join(base, 'uso.jsonl');
  const row = (id, input) => ({ at: AT, harness: 'antigravity', model: 'm', agent: 'task-reviewer', conversation: id, input, output: 0 });
  put(ledger, [row('agy-ledger-mine', 4), row('agy-ledger-other', 4000)]);

  const oc = join(base, 'opencode.db');
  const odb = new DatabaseSync(oc);
  odb.exec('CREATE TABLE session (id text, parent_id text, agent text); CREATE TABLE message (id text, session_id text, time_created integer, data text); CREATE TABLE part (id text, message_id text, session_id text, data text)');
  const session = (id, input, command, parent = null) => {
    odb.prepare('INSERT INTO session VALUES (?, ?, ?)').run(id, parent, parent ? 'explore' : null);
    odb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(`m-${id}`, id, Date.parse(AT), JSON.stringify({ role: 'assistant', path: { cwd: '/proj' }, tokens: { input }, modelID: 'm' }));
    if (command) odb.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run(`p-${id}`, `m-${id}`, id, JSON.stringify({ type: 'tool', tool: 'bash', state: { input: { command } } }));
  };
  session('ses_mine', 8, 'ls ENT-001 && cat ENT-001/plano.md ENT-001/progresso.md');
  session('ses_mine_child', 16, null, 'ses_mine');
  session('ses_recorded', 32, null);
  session('ses_other', 8000, 'ls specs');
  odb.close();

  const d = measureUsage({
    claudeDirs: [], codexDirs: [], antigravityDir: agy, opencodeDb: oc, toolLedger: ledger,
    since: SINCE, until: UNTIL, sessions: null, roots: ['/proj'], conductorHarness: 'antigravity',
    delivery: { ent: 'ENT-001', recorded: new Set(['ses_recorded']) },
  });
  assert.equal(d.separation, 'separated');
  assert.equal(d.total.total, 1 + 2 + 4 + 8 + 16 + 32);
  assert.equal(d.outside.total.total, 1000 + 2000 + 4000 + 8000);
});

test('measure: Claude Code effort comes from the transcript line, else from the run state or subagent meta; old transcripts stay empty', (t) => {
  const base = tmp(t);
  const claude = join(base, 'claude');
  put(join(claude, `${U(1)}.jsonl`), [claudeLine('m1', 1)]);
  subagent(claude, U(1), 'a', [claudeLine('s1', 2, { effort: 'low' })], { agentType: 'from-line' });
  subagent(claude, U(1), 'b', [claudeLine('s2', 3)], { agentType: 'from-meta', effort: 'medium', model: 'opus' });
  subagent(claude, U(1), 'c', [claudeLine('s3', 4)], { agentType: 'old' });
  put(join(claude, `${U(2)}.jsonl`), [claudeLine('m2', 5, { effort: 'max' })]);
  put(join(claude, `${U(3)}.jsonl`), [claudeLine('m3', 6)]);
  const d = measureUsage({
    claudeDirs: [claude], codexDirs: [], antigravityDir: null, since: SINCE, until: UNTIL, sessions: null, roots: [],
    roleCalls: new Map([[`claude-code:${U(2)}`, { agent: 'line-and-state', effort: 'high' }], [`claude-code:${U(3)}`, { agent: 'state-only', effort: 'high' }]]),
  });
  const efforts = Object.fromEntries(d.effective.map((e) => [e.who, e.effort]));
  assert.deepEqual(efforts, { 'from-line': 'low', 'from-meta': 'medium', old: null, 'line-and-state': 'max', 'state-only': 'high' });
});
