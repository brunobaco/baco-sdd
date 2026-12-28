import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { classifyResponse, summarizeConductor } from '../skills/baco-sdd/scripts/extensions/cost/lib/conductor-types.mjs';
import { compareEffective } from '../skills/baco-sdd/scripts/extensions/cost/lib/effective.mjs';
import { encodeProjectDir, measureUsage } from '../skills/baco-sdd/scripts/extensions/cost/lib/usage.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

// Every transcript below is fictitious and hand-made, in the shape of each host's session file.
const put = (path, lines) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
};
const tmp = (t) => {
  const d = mkdtempSync(join(tmpdir(), 'baco-types-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const call = async (dir, ...argv) => {
  const out = { stdout: '', stderr: '' };
  const code = await main([...argv, '--cwd', dir], { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } });
  return { code, ...out };
};
const SINCE = Date.parse('2026-03-10T00:00:00Z'), UNTIL = Date.parse('2026-03-11T00:00:00Z');

test('classifyResponse: the type comes from the tool calls, strongest first', () => {
  const sh = (command) => ({ name: 'Bash', command });
  assert.equal(classifyResponse([]), 'other');
  assert.equal(classifyResponse([sh('sleep 60')]), 'wait');
  assert.equal(classifyResponse([sh('sleep 5 && baco harness-run wait --max 0')]), 'wait');
  assert.equal(classifyResponse([sh('baco ci-wait --run 1 --max 600')]), 'wait');
  assert.equal(classifyResponse([{ name: 'TodoWrite' }]), 'tasks');
  assert.equal(classifyResponse([{ name: 'TaskUpdate' }, sh('sleep 1')]), 'tasks');
  assert.equal(classifyResponse([sh('baco cost add ENT-001 --phase 6')]), 'engine');
  assert.equal(classifyResponse([sh('baco harness-run start --agent x')]), 'other_ai');
  assert.equal(classifyResponse([sh('codex exec -m m "x"')]), 'other_ai');
  assert.equal(classifyResponse([{ name: 'Agent' }]), 'other_ai');
  assert.equal(classifyResponse([{ name: 'Read' }, sh('git status && ls')]), 'read');
  assert.equal(classifyResponse([{ name: 'Edit', paths: ['docs/entregas/ENT-001-a/progresso.md'] }]), 'record_edit');
  assert.equal(classifyResponse([{ name: 'Edit', paths: ['docs/entregas/ENT-001-a/progresso.md', 'src/a.js'] }]), 'code_edit');
  assert.equal(classifyResponse([{ name: 'apply_patch', paths: ['src/a.js'] }, { name: 'TodoWrite' }, sh('sleep 2')]), 'code_edit');
  assert.equal(classifyResponse([sh('npm test')]), 'other');
  assert.equal(classifyResponse([sh('echo "x" > docs/entregas/ENT-001-a/progresso.md')]), 'record_edit');
  assert.equal(classifyResponse([{ name: 'write_stdin', waitOnly: true }]), 'wait');
});

test('summarizeConductor: the parts add up to the total, with a phase column and a coverage', () => {
  const rs = [
    { calls: [{ name: 'Read' }], tokens: 10, at: 1000 },
    { calls: [], tokens: 5, at: 2000 },
    { calls: [{ name: 'Bash', command: 'sleep 3' }], tokens: 7, at: 9000 },
  ];
  const s = summarizeConductor(rs, (at) => (at < 5000 ? '4' : null));
  assert.deepEqual(s.total, { responses: 3, tokens: 22 });
  assert.equal(Object.values(s.byType).reduce((a, x) => a + x.tokens, 0), 22);
  assert.deepEqual(s.byPhase['4'].read, { responses: 1, tokens: 10 });
  assert.deepEqual(s.byPhase[''].wait, { responses: 1, tokens: 7 });
  assert.deepEqual(s.coverage, { responses: 3, classified: 2, unknownPhase: 1, share: 0.667 });
});

const toolUse = (name, input, id) => ({ type: 'tool_use', id: id ?? `tu-${name}`, name, input });
const cl = (id, content, ts, out = 10) => ({
  type: 'assistant', isSidechain: false, timestamp: ts, requestId: `req-${id}`,
  message: { id, model: 'modelo-forte', role: 'assistant', content, usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: out } },
});

test('Claude Code transcripts: types per response, a response written on two lines counted once with all its calls', (t) => {
  const base = tmp(t);
  const proj = join(base, 'claude');
  const T = (m) => `2026-03-10T12:${String(m).padStart(2, '0')}:00.000Z`;
  put(join(proj, 's1.jsonl'), [
    cl('m1', [{ type: 'text', text: 'x' }], T(1)),
    cl('m1', [toolUse('TodoWrite', { todos: [] })], T(1)),
    cl('m2', [toolUse('Bash', { command: 'sleep 60' })], T(2)),
    cl('m3', [toolUse('Bash', { command: 'baco cost add ENT-001 --phase 6' })], T(3)),
    cl('m4', [toolUse('Edit', { file_path: '/p/docs/entregas/ENT-001-a/progresso.md' })], T(4)),
    cl('m5', [toolUse('Edit', { file_path: '/p/src/a.js' })], T(5)),
    cl('m6', [toolUse('Read', { file_path: '/p/src/a.js' })], T(6)),
    cl('m7', [toolUse('Bash', { command: 'codex exec -m m "tarefa"' })], T(7)),
    cl('m8', [{ type: 'text', text: 'so texto' }], T(8)),
  ]);
  const d = measureUsage({ claudeDirs: [proj], codexDirs: [], toolLedger: null, since: SINCE, until: UNTIL, sessions: null, roots: ['/p'], conductorHarness: 'claude-code',
    phaseAt: (at) => (at <= Date.parse(T(4)) ? '5' : at <= Date.parse(T(8)) ? '6' : null) });
  const c = d.conductorTypes;
  assert.deepEqual(Object.fromEntries(Object.entries(c.byType).map(([k, v]) => [k, v.responses])),
    { tasks: 1, wait: 1, engine: 1, record_edit: 1, code_edit: 1, read: 1, other_ai: 1, other: 1 });
  assert.equal(c.total.responses, 8);
  assert.equal(c.total.tokens, d.conductor.total, 'sum of the parts is the measured conductor total');
  assert.equal(Object.values(c.byType).reduce((a, x) => a + x.tokens, 0), d.conductor.total);
  assert.deepEqual(Object.keys(c.byPhase).sort(), ['5', '6']);
  assert.equal(c.byPhase['5'].tasks.responses, 1);
  assert.equal(c.coverage.unknownPhase, 0);
});

test('Codex transcripts: shell, apply_patch, update_plan and stdin polling, plus the effort of each turn', (t) => {
  const base = tmp(t);
  const day = join(base, 'codex', '2026', '03', '10');
  const u = (n) => ({ input_tokens: n, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, total_tokens: n + 5 });
  const item = (ts, payload) => ({ timestamp: ts, type: 'response_item', payload });
  const rec = (ts, id, n) => ({ timestamp: ts, type: 'token_usage_record', payload: { response_id: id, usage: u(n) } });
  put(join(day, 'rollout-2026-03-10T12-00-00-aaaa.jsonl'), [
    { timestamp: '2026-03-10T12:00:00.000Z', type: 'session_meta', payload: { id: 'aaaa', cwd: '/p', source: 'vscode' } },
    { timestamp: '2026-03-10T12:00:01.000Z', type: 'turn_context', payload: { model: 'modelo-codex', effort: 'high' } },
    item('2026-03-10T12:00:02.000Z', { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'sleep 30' }) }),
    rec('2026-03-10T12:00:03.000Z', 'r1', 100),
    item('2026-03-10T12:00:04.000Z', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: '*** Begin Patch\n*** Update File: src/x.js\n@@\n*** End Patch' }),
    rec('2026-03-10T12:00:05.000Z', 'r2', 200),
    item('2026-03-10T12:00:06.000Z', { type: 'function_call', name: 'update_plan', call_id: 'c3', arguments: '{}' }),
    rec('2026-03-10T12:00:07.000Z', 'r3', 300),
    item('2026-03-10T12:00:08.000Z', { type: 'function_call', name: 'shell', call_id: 'c4', arguments: JSON.stringify({ command: ['bash', '-lc', 'baco trace --delivery ENT-001'] }) }),
    rec('2026-03-10T12:00:09.000Z', 'r4', 400),
    item('2026-03-10T12:00:10.000Z', { type: 'function_call', name: 'write_stdin', call_id: 'c5', arguments: JSON.stringify({ chars: '' }) }),
    rec('2026-03-10T12:00:11.000Z', 'r5', 500),
  ]);
  put(join(day, 'rollout-2026-03-10T12-10-00-bbbb.jsonl'), [
    { timestamp: '2026-03-10T12:10:00.000Z', type: 'session_meta', payload: { id: 'bbbb', cwd: '/p', source: 'exec' } },
    { timestamp: '2026-03-10T12:10:01.000Z', type: 'turn_context', payload: { model: 'modelo-codex-leve', collaboration_mode: { settings: { reasoning_effort: 'low' } } } },
    rec('2026-03-10T12:10:02.000Z', 'r6', 50),
  ]);
  const d = measureUsage({ claudeDirs: [], codexDirs: [join(base, 'codex')], toolLedger: null, since: SINCE, until: UNTIL, sessions: null, roots: ['/p'], conductorHarness: 'codex' });
  const c = d.conductorTypes;
  assert.deepEqual(Object.fromEntries(Object.entries(c.byType).map(([k, v]) => [k, v.responses])), { wait: 2, code_edit: 1, tasks: 1, engine: 1 });
  assert.equal(c.total.tokens, d.conductor.total);
  assert.deepEqual(d.effective.map((e) => [e.harness, e.who, e.model, e.effort]), [['codex', 'exec', 'modelo-codex-leve', 'low']]);
});

test('Antigravity transcripts: tool steps after a planner response, and tool calls named in the response', (t) => {
  const base = tmp(t);
  const dir = join(base, 'antigravity-cli');
  const planner = (idx, ts, extra = {}) => ({ step_index: idx, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 50, output_tokens: 10, ...extra });
  put(join(dir, 'brain', 'agy-main', '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-03-10T12:00:00Z' },
    planner(1, '2026-03-10T12:00:01Z'),
    { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', created_at: '2026-03-10T12:00:02Z', command: 'baco progress ENT-001' },
    planner(3, '2026-03-10T12:00:03Z'),
    { step_index: 4, source: 'MODEL', type: 'VIEW_FILE', status: 'DONE', created_at: '2026-03-10T12:00:04Z' },
    planner(5, '2026-03-10T12:00:05Z', { tool_calls: [{ name: 'task_boundary', args: {} }] }),
    planner(6, '2026-03-10T12:00:06Z'),
  ]);
  const d = measureUsage({ claudeDirs: [], codexDirs: [], antigravityDir: dir, toolLedger: null, since: SINCE, until: UNTIL, sessions: ['agy-main'], roots: [], conductorHarness: 'antigravity' });
  const c = d.conductorTypes;
  assert.deepEqual(Object.fromEntries(Object.entries(c.byType).map(([k, v]) => [k, v.responses])), { engine: 1, read: 1, tasks: 1, other: 1 });
  assert.equal(c.total.tokens, d.conductor.total);
});

test('effective model and effort: compared with the planned runs, differences flagged', () => {
  const effective = [
    { harness: 'codex', who: 'task-reviewer', model: 'modelo-codex-forte', effort: 'high', responses: 2, total: 10 },
    { harness: 'claude-code', who: 'baco:implementer-standard', model: 'claude-sonnet-9', effort: null, responses: 3, total: 20 },
    { harness: 'codex', who: 'exec', model: 'm-leve', effort: 'low', responses: 1, total: 1 },
    { harness: 'claude-code', who: 'baco:final-reviewer', model: 'claude-haiku-9', effort: null, responses: 1, total: 5 },
  ];
  const planned = [
    { agent: 'task-reviewer', model: 'modelo-codex-forte', effort: 'medium', harness: 'codex' },
    { agent: 'implementer-standard', model: 'sonnet', effort: 'medium', harness: 'claude-code' },
    { agent: 'final-reviewer', model: 'opus', effort: 'high', harness: null },
  ];
  assert.deepEqual(compareEffective(effective, planned).map((e) => e.status), ['diferente', 'ok', 'sem-plano', 'diferente']);
});

test('cost measure ENT --write: types by phase from cost add rows, effective table, parts equal the total, the file is replaced per stage', async (t) => {
  const base = tmp(t);
  const dir = await makeRepo({ 'docs/entregas/ENT-001-a/plano.md': '# Plano\n\n**Início:** 2026-03-10 00:00\n' });
  const proj = join(base, 'claude');
  put(join(proj, 's1.jsonl'), [
    cl('m1', [toolUse('Read', { file_path: '/p/a' })], '2026-03-10T12:01:00.000Z', 20),
    cl('m2', [toolUse('Bash', { command: 'sleep 9' })], '2026-03-10T12:02:00.000Z', 30),
    cl('m3', [{ type: 'text', text: 'oi' }], '2026-03-10T12:03:00.000Z', 40),
  ]);
  put(join(proj, 's1', 'subagents', 'agent-x.jsonl'), [{ ...cl('sa1', [], '2026-03-10T12:05:00.000Z'), isSidechain: true }]);
  writeFileSync(join(proj, 's1', 'subagents', 'agent-x.meta.json'), JSON.stringify({ agentType: 'baco:task-reviewer' }));
  assert.equal((await call(dir, 'cost', 'add', 'ENT-001', '--phase', '6', '--agent', 'task-reviewer', '--model', 'modelo-fraco', '--effort', 'low', '--harness', 'claude-code', '--note', 'T-001')).code, 0);
  const args = ['cost', 'measure', 'ENT-001', '--until', '2026-03-11T00:00:00Z', '--claude-dir', proj, '--no-codex', '--no-antigravity', '--no-opencode', '--write'];
  const r = await call(dir, ...args, '--json');
  assert.equal(r.code, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.conductorTypes.total.tokens, data.conductor.total);
  assert.deepEqual(Object.keys(data.conductorTypes.byPhase), ['6']);
  assert.equal(data.effective[0].status, 'diferente', 'planned modelo-fraco, the transcript says modelo-forte');
  const md = readFileSync(join(dir, 'docs/entregas/ENT-001-a/custo.md'), 'utf8');
  assert.match(md, /## Respostas do condutor por tipo/);
  assert.match(md, /\| entrega \| 6 \| leitura de arquivos \| 1 \| 26 \|/);
  assert.match(md, /\| entrega \| 6 \| só espera \| 1 \| 36 \|/);
  assert.match(md, /## Modelo e esforço efetivos/);
  assert.match(md, /diferente do planejado/);
  // Measuring the stage again replaces its rows instead of adding more.
  await call(dir, ...args);
  const again = readFileSync(join(dir, 'docs/entregas/ENT-001-a/custo.md'), 'utf8');
  assert.equal(again.match(/leitura de arquivos/g).length, 1);
  assert.equal(again.match(/diferente do planejado/g).length, 1);
  // The text output carries the types, the coverage and the gaps.
  const text = await call(dir, 'cost', 'measure', 'ENT-001', '--until', '2026-03-11T00:00:00Z', '--claude-dir', proj, '--no-codex', '--no-antigravity', '--no-opencode');
  assert.match(text.stdout, /Respostas do condutor por tipo/);
  assert.match(text.stdout, /Cobertura: 2 de 3 respostas/);
});

test('cost measure: a conversation in a folder above the project is explained and the flag is suggested', async (t) => {
  const base = tmp(t);
  const dir = await makeRepo({ 'a.txt': 'x\n' });
  const parent = dirname(dir);
  const home = join(base, 'claude-home');
  put(join(home, 'projects', encodeProjectDir(parent), 'sess-pai.jsonl'), [cl('m1', [toolUse('Read', {})], '2026-03-10T12:00:00.000Z')]);
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });
  const r = await call(dir, 'cost', 'measure', '--since', '2026-03-10T00:00:00Z', '--until', '2026-03-11T00:00:00Z', '--no-codex', '--no-antigravity', '--no-opencode');
  assert.equal(r.code, 1);
  assert.match(r.stdout, /numa pasta acima/);
  assert.match(r.stdout, /--conductor-session claude-code:sess-pai/);
  // Naming the session explicitly finds it.
  const ok = await call(dir, 'cost', 'measure', '--conductor-session', 'claude-code:sess-pai', '--claude-dir', join(home, 'projects', encodeProjectDir(parent)), '--no-codex', '--no-antigravity', '--no-opencode', '--since', '2026-03-10T00:00:00Z', '--until', '2026-03-11T00:00:00Z');
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
});
