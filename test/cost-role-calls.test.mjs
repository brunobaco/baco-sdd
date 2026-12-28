import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { measureUsage } from '../skills/baco-sdd/scripts/extensions/cost/lib/usage.mjs';
import { readRoleCalls, runConversations, runTokens } from '../skills/baco-sdd/scripts/ops/lib/rolecalls.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

// A role call that `baco harness-run` starts on Claude Code (`claude -p`) or Codex (`codex exec`)
// has no role inside its transcript. The measure names it from the run's state file, so its tokens
// go to the role and never to `avulsa`, `exec` or the conductor. Every id, model and number below is
// invented; the shapes follow the session files of each tool.

const put = (path, lines) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
};
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'baco-roles-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
const call = async (dir, ...argv) => {
  const { out, io } = capture();
  const code = await main([...argv, '--cwd', dir], io);
  return { code, ...out };
};

const SINCE = Date.parse('2026-03-10T00:00:00Z');
const UNTIL = Date.parse('2026-03-11T00:00:00Z');
const WINDOW = ['--since', '2026-03-10T00:00:00Z', '--until', '2026-03-11T00:00:00Z'];
const U = (n) => `0199aaaa-0000-7000-8000-00000000000${n}`;

const claudeLine = (id, input, ts = '2026-03-10T12:00:00.000Z', model = 'claude-opus-9') => ({
  type: 'assistant', timestamp: ts, requestId: `req-${id}`, entrypoint: 'baco-sdd',
  message: { id, model, role: 'assistant', content: [{ type: 'text', text: 'x' }],
    usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } },
});
const usage = (input, output) => ({ input_tokens: input, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: output });
const codexSession = (dir, id, cwd, source, input, { effort = 'high', ts = '2026-03-10T12:00:00.000Z' } = {}) => put(
  join(dir, '2026', '03', '10', `rollout-2026-03-10T12-00-00-${id}.jsonl`), [
    { timestamp: ts, type: 'session_meta', payload: { id, cwd, source } },
    { timestamp: ts, type: 'turn_context', payload: { model: 'modelo-codex', effort } },
    { timestamp: ts, type: 'token_usage_record', payload: { response_id: `resp-${id}`, usage: usage(input, 1) } },
  ]);

// Claude Code: a role call and an unrelated session of the same tool.
function claudeDir(base) {
  const dir = join(base, 'claude');
  put(join(dir, 'sid-impl.jsonl'), [claudeLine('m-impl-1', 100), claudeLine('m-impl-2', 200)]);
  put(join(dir, 'sid-solta.jsonl'), [claudeLine('m-solta', 7)]);
  return dir;
}

// Codex: a reviewer's two attempts (the first named only by its attempt log), a subagent the second
// spawned with no role of its own, one it spawned with a role, and an exec no run started.
function codexDir(base, root) {
  const dir = join(base, 'codex');
  codexSession(dir, U(1), root, 'exec', 1000);
  codexSession(dir, U(2), root, 'exec', 2000);
  codexSession(dir, U(3), root, { subagent: { thread_spawn: { parent_thread_id: U(2), depth: 1 } } }, 300);
  codexSession(dir, U(4), root, { subagent: { thread_spawn: { parent_thread_id: U(2), depth: 1, agent_role: 'baco-acceptance-validator' } } }, 40);
  codexSession(dir, U(9), root, 'exec', 5);
  return dir;
}

const roleMap = () => new Map([
  ['claude-code:sid-impl', { agent: 'implementer-risky', harness: 'claude-code', model: 'opus', effort: 'high' }],
  [`codex:${U(1)}`, { agent: 'task-reviewer', harness: 'codex', model: 'modelo-codex', effort: 'high' }],
  [`codex:${U(2)}`, { agent: 'task-reviewer', harness: 'codex', model: 'modelo-codex', effort: 'high' }],
]);

test('usage: role calls of Claude Code and Codex count under their role, never as avulsa, exec or conductor', (t) => {
  const base = tmp(t);
  const root = join(base, 'proj');
  const claude = claudeDir(base), codex = codexDir(base, root);
  const opts = { claudeDirs: [claude], codexDirs: [codex], since: SINCE, until: UNTIL, sessions: null, roots: [root], roleCalls: roleMap() };
  for (const conductorHarness of ['antigravity', 'claude-code', 'codex']) {
    const d = measureUsage({ ...opts, conductorHarness });
    const who = (h, w) => d.rows.find((r) => r.harness === h && r.who === w);
    assert.equal(who('claude-code', 'implementer-risky').total, 302, conductorHarness);
    assert.equal(who('claude-code', 'implementer-risky').responses, 2);
    // Both attempts of the reviewer and the subagent it spawned without a role.
    assert.equal(who('codex', 'task-reviewer').total, 1001 + 2001 + 301, conductorHarness);
    assert.equal(who('codex', 'baco-acceptance-validator').total, 41, 'a subagent with its own role keeps it');
    assert.equal(who('codex', 'exec').total, 6, 'an exec no run started is still exec');
    // The unrelated Claude session: the conductor only when Claude Code conducts.
    assert.equal(who('claude-code', conductorHarness === 'claude-code' ? 'condutor' : 'avulsa').total, 8, conductorHarness);
    assert.ok(!d.conductorSessions.some((s) => s.total === 302), 'a role call is never a conductor session');
    const impl = d.effective.find((e) => e.who === 'implementer-risky');
    assert.equal(impl.effort, 'high', 'Claude Code names no effort: the run\'s effort is used');
  }
  // A session named as the conductor stays the conductor, even when a run recorded it.
  const named = measureUsage({ ...opts, conductorSessions: new Set(['claude-code:sid-impl']) });
  assert.equal(named.conductor.total, 302);
});

test('usage: an Antigravity role call with no harness-answer line is its role, not the conductor; its unnamed subagent follows it', (t) => {
  const base = tmp(t);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const dir = join(base, 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL,
    agent_name text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '', last_modified_time text NOT NULL DEFAULT '');`);
  const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris, agent_name, parent_conversation_id) VALUES (?, ?, ?, ?)');
  const uri = JSON.stringify(['file:///proj']);
  ins.run('agy-main', uri, '', '');
  ins.run('agy-role', uri, '', '');
  ins.run('agy-role-child', uri, '', 'agy-role');
  db.close();
  const step = (input) => ({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-03-10T12:00:00Z', model: 'gemini-x', input_tokens: input, cache_read_tokens: 0, output_tokens: 1 });
  for (const [id, input] of [['agy-main', 1000], ['agy-role', 50], ['agy-role-child', 20]]) {
    put(join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [step(input)]);
  }
  const roleCalls = new Map([['antigravity:agy-role', { agent: 'implementer-standard', harness: 'antigravity', model: 'gemini-x', effort: 'medium' }]]);
  const d = measureUsage({ claudeDirs: [], codexDirs: [], antigravityDir: dir, since: SINCE, until: UNTIL, sessions: null, roots: ['/proj'], conductorHarness: 'antigravity', roleCalls });
  assert.equal(d.conductor.total, 1001);
  assert.equal(d.rows.find((r) => r.who === 'implementer-standard').total, 51 + 21);
  assert.equal(d.conductorSessions.length, 1);
});

test('rolecalls: a run names every attempt, from its state and its attempt files; account folders come along', (t) => {
  const base = tmp(t);
  const runs = join(base, '.baco', 'logs', 'harness-run');
  put(join(runs, 'r1.json'), [{ id: 'r1', tool: 'codex', agent: 'task-reviewer', harness: 'codex', model: 'modelo-codex', effort: 'alto', conversation: U(2), accountEnv: { CODEX_HOME: join(base, 'conta-b') } }]);
  put(join(runs, 'r1', '1.log'), ['OpenAI Codex', `session id: ${U(1)}`]);
  put(join(runs, 'r1', '2.log'), [`session id: ${U(2)}`]);
  put(join(runs, 'r2.json'), [{ id: 'r2', tool: 'claude-code', agent: 'implementer-risky', model: 'opus', effort: 'alto', sessionId: 'sid-b', conversations: ['sid-a', 'sid-b'], folder: '/proj/.worktrees/T-001', accountEnv: { CLAUDE_CONFIG_DIR: join(base, 'conta-c') } }]);
  put(join(runs, 'r3.json'), [{ id: 'r3', tool: 'antigravity', agent: 'implementer-standard', conversation: null }]);
  put(join(runs, 'r3', '1.json'), [{ conversation_id: U(5), status: 'ERROR' }]);
  put(join(runs, 'quebrado.json'), ['{nao e json']);
  put(join(runs, 'outro.json'), [{ id: 'nome-diferente', tool: 'codex', agent: 'x' }]);
  const { calls, claudeHomes, codexHomes } = readRoleCalls(base);
  assert.deepEqual([...calls.keys()].sort(), [`antigravity:${U(5)}`, `codex:${U(1)}`, `codex:${U(2)}`, 'claude-code:sid-a', 'claude-code:sid-b'].sort());
  assert.deepEqual(calls.get(`codex:${U(1)}`), { agent: 'task-reviewer', harness: 'codex', model: 'modelo-codex', effort: 'high', ent: null, cites: { paths: new Map(), prompt: new Map() } });
  assert.deepEqual([...codexHomes], [join(base, 'conta-b')]);
  assert.deepEqual([...claudeHomes.get(join(base, 'conta-c'))], ['/proj/.worktrees/T-001']);
  assert.deepEqual(runConversations({ tool: 'codex', conversation: U(2) }, join(runs, 'r1')).sort(), [U(1), U(2)]);
});

test('rolecalls: the tokens of a finished Claude Code or Codex run come from its transcripts; none found is null', (t) => {
  const base = tmp(t);
  const folder = '/proj/.worktrees/T-001';
  const config = join(base, 'conta-claude');
  put(join(config, 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'), 'sid-a.jsonl'), [claudeLine('m-1', 100), claudeLine('m-2', 200)]);
  const claude = { tool: 'claude-code', sessionId: 'sid-a', folder, accountEnv: { CLAUDE_CONFIG_DIR: config } };
  assert.equal(runTokens(claude, {}), 302);
  assert.equal(runTokens({ ...claude, sessionId: 'sid-nenhuma' }, {}), null);
  const codexHome = join(base, 'conta-codex');
  codexSession(join(codexHome, 'sessions'), U(2), '/proj', 'exec', 2000);
  codexSession(join(codexHome, 'sessions'), U(3), '/proj', { subagent: { thread_spawn: { parent_thread_id: U(2) } } }, 300);
  const codex = { tool: 'codex', conversation: U(2), startedAt: '2026-03-10T11:59:00.000Z', accountEnv: {} };
  assert.equal(runTokens(codex, { CODEX_HOME: codexHome }, Date.parse('2026-03-10T12:05:00.000Z')), 2001 + 301);
  assert.equal(runTokens({ tool: 'antigravity', conversation: 'x' }, {}), null, 'Antigravity reports its own usage');
});

test('cost measure: reads the harness-run states of the main checkout, its account folders, and compares the roles with the plan', async (t) => {
  const base = tmp(t);
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n', 'docs/entregas/ENT-001-a/plano.md': '# p\n' }, t);
  const claude = claudeDir(base), codex = codexDir(base, dir);
  const runs = join(dir, '.baco', 'logs', 'harness-run');
  put(join(runs, 'r1.json'), [{ id: 'r1', tool: 'codex', agent: 'task-reviewer', harness: 'codex', model: 'modelo-codex', effort: 'alto', conversation: U(2) }]);
  put(join(runs, 'r1', '1.log'), [`session id: ${U(1)}`]);
  put(join(runs, 'r2.json'), [{ id: 'r2', tool: 'claude-code', agent: 'implementer-risky', harness: 'claude-code', model: 'opus', effort: 'alto', sessionId: 'sid-impl', folder: dir }]);
  for (const [agent, model, harness] of [['task-reviewer', 'modelo-codex', 'codex'], ['implementer-risky', 'opus', 'claude-code']]) {
    assert.equal((await call(dir, 'cost', 'add', 'ENT-001', '--phase', '6', '--agent', agent, '--model', model, '--effort', 'high', '--note', 'T-001', '--harness', harness)).code, 0);
  }
  const r = await call(dir, 'cost', 'measure', 'ENT-001', ...WINDOW, '--claude-dir', claude, '--codex-dir', codex,
    '--conductor-harness', 'antigravity', '--no-antigravity', '--no-opencode', '--json');
  assert.equal(r.code, 0, r.stderr);
  const d = JSON.parse(r.stdout);
  assert.deepEqual(d.rows.map((x) => [x.harness, x.who, x.total]), [
    ['claude-code', 'avulsa', 8], ['claude-code', 'implementer-risky', 302],
    ['codex', 'baco-acceptance-validator', 41], ['codex', 'exec', 6], ['codex', 'task-reviewer', 1001 + 2001 + 301],
  ]);
  assert.equal(d.sources.roleCalls, 3, 'three conversations named by a run');
  const status = Object.fromEntries(d.effective.map((e) => [e.who, e.status]));
  assert.equal(status['task-reviewer'], 'ok');
  assert.equal(status['implementer-risky'], 'ok');
  const text = await call(dir, 'cost', 'measure', 'ENT-001', ...WINDOW, '--claude-dir', claude, '--codex-dir', codex,
    '--conductor-harness', 'antigravity', '--no-antigravity', '--no-opencode');
  assert.match(text.stdout, /3 conversa\(s\) de chamadas do baco harness-run/);

  // Without --claude-dir and --codex-dir: the account folders a run used are read too, once each.
  const home = join(base, 'home-vazio');
  const accountCodex = join(base, 'conta-codex');
  const accountClaude = join(base, 'conta-claude');
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  mkdirSync(join(home, '.codex', 'sessions'), { recursive: true });
  codexSession(join(accountCodex, 'sessions'), U(7), join(base, 'outro'), 'exec', 70);
  put(join(accountClaude, 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'), 'sid-conta.jsonl'), [claudeLine('m-conta', 90)]);
  put(join(runs, 'r4.json'), [{ id: 'r4', tool: 'codex', agent: 'pr-reviewer', model: 'modelo-codex', effort: 'alto', conversation: U(7), accountEnv: { CODEX_HOME: accountCodex } }]);
  put(join(runs, 'r5.json'), [{ id: 'r5', tool: 'claude-code', agent: 'implementer-standard', model: 'sonnet', effort: 'medio', sessionId: 'sid-conta', folder: dir, accountEnv: { CLAUDE_CONFIG_DIR: accountClaude } }]);
  const saved = { c: process.env.CLAUDE_CONFIG_DIR, x: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  process.env.CODEX_HOME = join(home, '.codex');
  t.after(() => {
    for (const [k, v] of [['CLAUDE_CONFIG_DIR', saved.c], ['CODEX_HOME', saved.x]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const acc = JSON.parse((await call(dir, 'cost', 'measure', ...WINDOW, '--conductor-harness', 'antigravity', '--no-antigravity', '--no-opencode', '--json')).stdout);
  assert.deepEqual(acc.rows.map((x) => [x.harness, x.who, x.total]), [['claude-code', 'implementer-standard', 91], ['codex', 'pr-reviewer', 71]],
    'a session outside the project counts when a run of the project names it');
});
