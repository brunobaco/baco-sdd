import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';
import { SKILL_ROOT } from './helpers/content.mjs';
import { withRules } from '../skills/baco-sdd/scripts/ops/lib/harnessprompt.mjs';

// `baco harness-run start|wait`: one call to another AI tool costs the conductor two responses. The
// engine picks the account, prepares the task folder, checks the read rules, starts the tool in the
// background and, in `wait`, reads the answer, resumes a denial, switches a spent account, cleans
// the task folder, records the cost and lists the Ratoeira conversations to conclude. The tools
// here are fakes on the PATH: no real AI call is ever made.

// The engine raises a --max below the floor to the default wait; these tests need the short waits.
process.env.BACO_MIN_WAIT_SECONDS = '0';

const temps = [];
const tmp = (p = 'baco-hrun-') => { const d = mkdtempSync(join(tmpdir(), p)); temps.push(d); return d; };
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });

const READ_TEMPLATE = readFileSync(join(SKILL_ROOT, 'templates', 'antigravity', 'leitura.json'), 'utf8');
const FAKE = tmp('baco-hrun-bin-');
const CALLS = join(FAKE, 'calls.jsonl');
const SESSION = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

// Each fake logs its arguments, folder, HOME and entrypoint, then answers by the words in its prompt:
// DEMORA (answers after 1.5 s), LENTA (after 5 s), NEGA (one denial), NEGA_SEMPRE (denies every resume too),
// COTA_A1 (out of quota only on account a1), COTA (out of quota).
const header = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (require('path').basename(process.argv[1]) === 'codex' && process.env.BACO_ROLE_CALL !== '1') {
  throw new Error('Codex role call missing the non-conductor marker');
}
if (args[0] === 'usage') {
  // The quota command: not a call, so it is not logged. The answer, if any, comes from a file per account folder.
  const file = ${JSON.stringify(FAKE)} + '/usage-' + require('path').basename(require('path').dirname(process.env.HOME || 'x')) + '.json';
  if (!fs.existsSync(file)) process.exit(1);
  process.stdout.write(fs.readFileSync(file, 'utf8'));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify({ bin: require('path').basename(process.argv[1]), args, cwd: process.cwd(), home: process.env.HOME, entry: process.env.CLAUDE_CODE_ENTRYPOINT || null, role: process.env.BACO_ROLE_CALL || null }) + '\\n');
const at = (f) => (args.indexOf(f) === -1 ? null : args[args.indexOf(f) + 1]);
const p = at('-p') || args[args.length - 1] || '';
const late = (f) => setTimeout(f, /LENTA/.test(p) ? 5000 : /DEMORA/.test(p) ? 1500 : 50);
`;
const AGY = `${header}
if (/ERRO_MODELO/.test(p)) { process.stderr.write('Unknown model: quota-example'); process.exit(1); }
if (/SALDO/.test(p) && process.env.HOME.includes('antigravity-a1')) { process.stdout.write('Resets in 30m'); process.exit(1); }
const resumed = at('--conversation');
const conv = resumed || (/NEGA_SEMPRE/.test(p) ? 'negasempre-' : 'conv-') + Math.random().toString(16).slice(2, 10);
const out = (o) => process.stdout.write(JSON.stringify({ conversation_id: conv, status: 'SUCCESS', response: '', duration_seconds: 3, num_turns: 1,
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, ...o }));
process.stderr.write('a log line of the tool\\n');
late(() => {
  if ((resumed && resumed.startsWith('negasempre')) || (!resumed && /NEGA/.test(p))) return out({ denied_actions: [{ action: 'command' }] });
  if (/COTA_A1/.test(p) && String(process.env.HOME).includes('antigravity-a1')) return out({ status: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota exceeded' });
  out({ response: 'RESPOSTA ' + p });
});
`;
const CODEX = `${header}
if (/SALDO/.test(p) && process.env.CODEX_HOME.endsWith('a1')) { process.stderr.write('Your workspace is out of credits'); process.exit(1); }
if (/ERRO_ESFORCO/.test(p)) { process.stderr.write("Unsupported value: 'reasoning.effort' is not supported with this model."); process.exit(1); }
if (/SEM_LOGIN/.test(p)) { process.stderr.write('401 Unauthorized: cannot read quota'); process.exit(1); }
process.stderr.write('OpenAI Codex\\n--------\\nsession id: ${SESSION}\\n--------\\n');
late(() => {
  if (/COTA/.test(p)) { process.stderr.write("ERROR: You've hit your usage limit.\\n"); process.exit(1); }
  fs.writeFileSync(at('-o'), 'RESPOSTA CODEX ' + p);
});
`;
const CLAUDE = `${header}
if (/SEMANAL/.test(p)) {
  process.stderr.write('Warning: this sign-in ends between two dates. Run claude auth login before then.\\n');
  process.stdout.write("You've hit your weekly limit");
  process.exit(1);
}
if (/SALDO/.test(p) && process.env.CLAUDE_CONFIG_DIR.endsWith('a1')) { process.stdout.write('Your credit balance is too low to access the Anthropic API.'); process.exit(1); }
if (/SESSAO/.test(p) && process.env.CLAUDE_CONFIG_DIR.endsWith('a1')) { process.stdout.write("You've hit your session limit · resets 3am (UTC)"); process.exit(1); }
if (/ERRO_MODELO/.test(p)) { process.stdout.write('There is an issue with the selected model. It may not exist or you may not have access to it.'); process.exit(1); }
late(() => {
  if (/COTA/.test(p)) { process.stderr.write('Claude AI usage limit reached\\n'); process.exit(1); }
  process.stdout.write(args.includes('--no-session-persistence') ? JSON.stringify({ type: 'result', is_error: /FALHA_JSON/.test(p), result: 'RESPOSTA CLAUDE ' + p,
    usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 7 }, num_turns: 1 }) : 'RESPOSTA CLAUDE ' + p);
});
`;

before(() => {
  for (const [name, body] of [['agy', AGY], ['codex', CODEX], ['claude', CLAUDE]]) {
    writeFileSync(join(FAKE, name), body);
    chmodSync(join(FAKE, name), 0o755);
  }
  process.env.PATH = `${FAKE}${delimiter}${process.env.PATH}`;
  process.env.BACO_HOME = tmp('baco-hrun-home-');
  process.env.BACO_RATOEIRA = '0';
  // The suite may itself run inside Claude Code, which marks its shell: the conductor is set per test.
  delete process.env.CLAUDECODE;
});

const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const resetCalls = () => rmSync(CALLS, { force: true });

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
const baco = async (dir, args, { json = true } = {}) => {
  const c = capture();
  const code = await main([...args, ...(json ? ['--json'] : []), '--cwd', dir], c.io);
  return { code, data: json && c.out.stdout ? JSON.parse(c.out.stdout) : null, text: c.out.stdout + c.out.stderr };
};

const CONFIG = [
  'language: pt-BR',
  'harnesses:',
  '  antigravity:',
  '    models: { forte: gemini-x-high }',
  '  codex:',
  '    models: { forte: modelo-codex }',
  '  claude-code:',
  '    models: { forte: opus }',
  '  opencode:',
  '    models: { forte: algum/modelo }',
  '',
].join('\n');

const project = (files = {}) => makeRepo({
  '.gitignore': '.baco/logs/\n.baco/local.env\n.worktrees/\n',
  '.baco/config.yaml': CONFIG,
  '.baco/antigravity/leitura.json': READ_TEMPLATE,
  'docs/entregas/ENT-001-exemplo/progresso.md': '# Progresso\n',
  ...files,
});

// `over` may hold its own `--prompt`, which then replaces the default one.
const reader = (over = []) => ['harness-run', 'start', '--harness', 'antigravity', '--agent', 'task-reviewer', '--model', 'gemini-x-high',
  ...(over.includes('--prompt') ? [] : ['--prompt', 'Leia o pedido']), '--answer', '.baco/logs/resposta.md', ...over];
const wait = (dir, extra = []) => baco(dir, ['harness-run', 'wait', '--max', '20', ...extra]);
// Every call of a project, to its end: one still starting would write in the log of calls of the next test.
const waitAll = async (dir) => {
  const ids = readdirSync(join(dir, '.baco', 'logs', 'harness-run')).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
  const w = await wait(dir, ['--all', ...ids.flatMap((id) => ['--id', id])]);
  assert.equal(w.code, 0, w.text);
  assert.equal(w.data.finished.length, ids.length);
};

test('harness-run start without --ent records the delivery from the answer path or the folder branch, with no cost row', async () => {
  resetCalls();
  const dir = await project();
  const state = (r) => JSON.parse(readFileSync(join(dir, '.baco', 'logs', 'harness-run', `${r.data.runs[0].id}.json`), 'utf8'));
  const none = await baco(dir, reader());
  assert.equal(state(none).delivery, null);
  const byAnswer = await baco(dir, reader().map((a) => (a === '.baco/logs/resposta.md' ? '.baco/logs/ENT-007/resposta.md' : a)));
  assert.equal(byAnswer.code, 0, byAnswer.text);
  assert.equal(state(byAnswer).delivery, 'ENT-007');
  execFileSync('git', ['checkout', '-q', '-b', 'baco/ENT-001-T-002'], { cwd: dir });
  const byBranch = await baco(dir, reader());
  assert.equal(state(byBranch).delivery, 'ENT-001');
  assert.equal(state(byBranch).ent, null);

  const delivery = async (agent, prompt = 'Leia o pedido') => {
    const r = await baco(dir, reader(['--prompt', prompt]).map((a) => (a === 'task-reviewer' ? agent : a)));
    assert.equal(r.code, 0, r.text);
    return state(r).delivery;
  };
  // In a task folder: a role of several phases gets it, a role of the spec or architecture never.
  assert.equal(await delivery('simplifier'), 'ENT-001');
  for (const agent of ['spec-auditor', 'cold-reader', 'architect', 'devils-advocate']) {
    assert.equal(await delivery(agent, 'Valide a ENT-001'), null, agent);
  }
  // In the main folder on the delivery's branch, another stage may be running beside it.
  execFileSync('git', ['checkout', '-q', '-b', 'baco/ENT-001'], { cwd: dir });
  for (const agent of ['implementer-standard', 'task-reviewer', 'final-reviewer', 'pr-reviewer', 'acceptance-validator', 'writer', 'ci-triage']) {
    assert.equal(await delivery(agent), 'ENT-001', agent);
  }
  assert.equal(await delivery('spec-auditor'), null);
  assert.equal(await delivery('simplifier'), null);
  assert.equal(await delivery('simplifier', 'Simplifique o diff da ENT-001'), 'ENT-001');
  assert.equal(await delivery('locator', 'Ache o trecho da ENT-002; a ENT-001 segue'), null);
  await waitAll(dir);
});

test('harness-run start: an Antigravity reviewer starts in the background with the prescribed arguments and returns at once', async () => {
  resetCalls();
  const dir = await project();
  const t0 = Date.now();
  const r = await baco(dir, reader(['--prompt', 'Leia LENTA']));
  assert.equal(r.code, 0, r.text);
  assert.ok(Date.now() - t0 < 4500, 'start does not wait for the tool');
  assert.equal(r.data.runs.length, 1);
  const run = r.data.runs[0];
  assert.match(run.id, /^[A-Za-z0-9._-]+$/);
  assert.equal(run.account, 'padrao');
  const state = JSON.parse(readFileSync(join(dir, '.baco', 'logs', 'harness-run', `${run.id}.json`), 'utf8'));
  assert.equal(state.status, 'running');
  const w = await wait(dir);
  assert.equal(w.code, 0, w.text);
  const [call] = calls();
  // The engine puts the read rules line before the conductor's prompt (Antigravity only).
  assert.deepEqual(call.args, ['-p', withRules('reader', 'Leia LENTA'), '--settings', '.baco/antigravity/leitura.json', '--model', 'gemini-x-high', '--output-format', 'json']);
  assert.ok(call.args[1].startsWith('Você só lê: use suas ferramentas de ler e buscar arquivos'));
  assert.equal(call.cwd, dir);
  assert.equal(w.data.finished.length, 1);
  const f = w.data.finished[0];
  assert.equal(f.outcome, 'written');
  assert.equal(f.answer, join(dir, '.baco', 'logs', 'resposta.md'));
  assert.equal(readFileSync(f.answer, 'utf8'), `RESPOSTA ${withRules('reader', 'Leia LENTA')}`);
  assert.equal(f.tokens, 15);
  assert.deepEqual(w.data.running, []);
  assert.deepEqual(w.data.conclude, []);
  // The usage is in the ledger of harness-answer, for baco cost measure.
  const ledger = readFileSync(join(dir, '.baco', 'logs', 'uso-ferramentas.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(ledger[0].agent, 'task-reviewer');
  assert.equal(ledger[0].account, 'padrao');
  // Nothing left: a second wait says so at once.
  const again = await wait(dir);
  assert.equal(again.code, 0);
  assert.deepEqual(again.data.finished, []);
  assert.match((await baco(dir, ['harness-run', 'wait', '--max', '1'], { json: false })).text, /nenhuma chamada/i);
});

test('harness-run start: refuses a read-rules file that differs from the template, and starts nothing', async () => {
  resetCalls();
  const dir = await project({ '.baco/antigravity/leitura.json': '{"permissions":{"allow":["command(*)"]}}\n' });
  const r = await baco(dir, reader());
  assert.equal(r.code, 1);
  assert.match(r.text, /leitura\.json/);
  const missing = await project({ '.baco/antigravity/leitura.json': null });
  assert.equal((await baco(missing, reader())).code, 1);
  assert.deepEqual(calls(), []);
  assert.ok(!existsSync(join(dir, '.baco', 'logs', 'harness-run')) || readdirSync(join(dir, '.baco', 'logs', 'harness-run')).length === 0);
});

// A command the call's rules deny ends an Antigravity call with no answer, and the same brief may go
// to the role's reserve on another tool: start refuses, for every tool, a prompt that asks for sed,
// for npx (a reader runs none; an implementer only npx --no) or for a path outside the call's folder.
test('harness-run start: refuses a prompt that asks for a denied command or a path outside the folder, on every tool, and calls nothing', async () => {
  resetCalls();
  const dir = await project();
  const cases = [
    [reader(['--prompt', "Rode sed -n '1,40p' src/a.js e revise"]), 'hrun.prompt_sed'],
    [reader(['--prompt', 'Leia /etc/outro/AGENTS.md antes de revisar']), 'hrun.prompt_outside'],
    [reader(['--prompt', 'Leia ../AGENTS.md antes de revisar']), 'hrun.prompt_outside'],
    [reader(['--prompt', 'Rode npx vitest run e revise']), 'hrun.prompt_npx'],
    [['harness-run', 'start', '--harness', 'codex', '--agent', 'pr-reviewer', '--model', 'modelo-codex', '--effort', 'alto',
      '--prompt', "Rode sed -n '1,40p' a.js", '--answer', '.baco/logs/pr.md'], 'hrun.prompt_sed'],
    [['harness-run', 'start', '--harness', 'claude-code', '--agent', 'pr-reviewer', '--model', 'sonnet', '--effort', 'medio',
      '--prompt', 'Leia ~/notas/AGENTS.md', '--answer', '.baco/logs/rev.md'], 'hrun.prompt_outside'],
  ];
  for (const [args, key] of cases) {
    const r = await baco(dir, args);
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.text}`);
    assert.deepEqual(r.data.refused.map((x) => x.key), [key]);
    assert.deepEqual(r.data.runs, []);
  }
  const text = (await baco(dir, reader(['--prompt', 'Leia /etc/outro/AGENTS.md']), { json: false })).text;
  assert.match(text, /\/etc\/outro\/AGENTS\.md/);
  assert.match(text, /nada foi chamado/);
  assert.deepEqual(calls(), [], 'nothing was called');
  // A path inside the folder goes through.
  const ok = await baco(dir, reader(['--prompt', `Leia ${join(dir, '.baco', 'logs', 'pedido.md')} e siga`]));
  assert.equal(ok.code, 0, ok.text);
  await wait(dir);
});

test('harness-run: refuses when .baco/logs/ is not git-ignored, an unknown tool, and nested Claude Code implementation', async () => {
  const notIgnored = await project({ '.gitignore': '.worktrees/\n' });
  const a = await baco(notIgnored, reader());
  assert.equal(a.code, 1);
  assert.equal(a.data.refused[0].key, 'hrun.not_ignored');
  assert.match((await baco(notIgnored, reader(), { json: false })).text, /gitignore/);
  const dir = await project();
  const open = await baco(dir, ['harness-run', 'start', '--harness', 'opencode', '--agent', 'pr-reviewer', '--model', 'algum/modelo', '--prompt', 'x', '--answer', '.baco/logs/r.md']);
  assert.equal(open.code, 1);
  assert.match(open.text, /opencode/);
  // Only nested Claude Code implementation needs a native subagent.
  const on = await project({ '.baco/config.yaml': CONFIG.replace('    models: { forte: modelo-codex }', '    models: { forte: modelo-codex }\n    implementers: true')
    .replace('    models: { forte: opus }', '    models: { forte: opus }\n    implementers: true') });
  process.env.CLAUDECODE = '1';
  try {
    for (const [harness, model] of [['codex', 'modelo-codex'], ['claude-code', 'opus']]) {
      const r = await baco(on, ['harness-run', 'start', '--harness', harness, '--agent', 'implementer-standard', '--model', model, '--effort', 'medio',
        '--prompt', 'x', '--answer', '.baco/logs/r.md', '--task', on]);
      assert.equal(r.code, 1, harness);
      assert.equal(r.data.refused[0].key === 'hrun.implementer_manual', harness === 'claude-code');
    }
  } finally {
    delete process.env.CLAUDECODE;
  }
  for (const bad of [
    ['harness-run'], ['harness-run', 'go'], ['harness-run', 'start'],
    ['harness-run', 'start', '--harness', 'antigravity', '--agent', 'x', '--model', 'm', '--answer', '.baco/logs/r.md'],
    ['harness-run', 'wait', '--max', 'muito'],
    ['harness-run', 'start', '--harness', 'codex', '--agent', 'x', '--model', 'm', '--prompt', 'p', '--answer', '.baco/logs/r.md'],
  ]) assert.equal((await baco(dir, bad)).code, 64, bad.join(' '));
});

test('harness-run wait: a denial is resumed by the engine with the resume message, and the final answer is written', async () => {
  resetCalls();
  const dir = await project();
  assert.equal((await baco(dir, reader(['--prompt', 'Leia NEGA']))).code, 0);
  const w = await wait(dir);
  assert.equal(w.code, 0, w.text);
  const [first, second] = calls();
  assert.ok(!first.args.includes('--conversation'));
  const conv = second.args[second.args.indexOf('--conversation') + 1];
  assert.match(conv, /^conv-/);
  assert.equal(second.args[1], 'Esse comando foi negado e não será liberado: aqui você só lê. Siga a instrução original sem ele.');
  assert.deepEqual(second.args.slice(2), ['--conversation', conv, '--settings', '.baco/antigravity/leitura.json', '--model', 'gemini-x-high', '--output-format', 'json']);
  assert.equal(w.data.finished[0].outcome, 'written');
  assert.equal(w.data.finished[0].resumes, 1);
});

test('harness-run --verify denial: an expected denial is never resumed, and the answer says the refusal was the expected result', async () => {
  resetCalls();
  const dir = await project();
  const r = await baco(dir, reader(['--prompt', 'Leia NEGA', '--verify', 'denial']));
  assert.equal(r.code, 0, r.text);
  const w = await wait(dir);
  assert.equal(calls().length, 1, 'no resume of the denied action');
  const f = w.data.finished[0];
  assert.equal(f.outcome, 'denied');
  assert.equal(f.resumes, 0);
  assert.equal(f.verify, true);
  const text = await baco(dir, ['harness-run', 'wait', '--max', '1'], { json: false });
  assert.doesNotMatch(text.text, /retomadas/);
  // A value other than "denial" is a usage error, and nothing is called.
  resetCalls();
  assert.equal((await baco(dir, reader(['--verify', 'sim']))).code, 64);
  assert.deepEqual(calls(), []);
});

test('harness-run wait in the Ratoeira: after two resumes a third denial fails, without publishing worker history', async () => {
  resetCalls();
  const dir = await project();
  process.env.BACO_RATOEIRA = '1';
  try {
    assert.equal((await baco(dir, reader(['--prompt', 'Leia NEGA_SEMPRE']))).code, 0);
    const w = await wait(dir, ['--de', 'pessoa%40example.com']);
    assert.equal(calls().length, 3);
    const f = w.data.finished[0];
    assert.equal(f.outcome, 'denied');
    assert.equal(f.resumes, 2);
    assert.deepEqual(w.data.conclude, []);
    assert.ok(calls().every(c => c.home.includes('-workers')));
    assert.equal(new Set(calls().map(c => c.home)).size, 1, 'resumes keep the original worker home');
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
});

test('harness-run wait: a spent account is marked and the same call repeats on the next account; both histories stay isolated', async () => {
  resetCalls();
  const accounts = tmp('baco-hrun-acc-');
  for (const id of ['a1', 'a2']) {
    mkdirSync(join(accounts, id, 'antigravity-cli'), { recursive: true });
    writeFileSync(join(accounts, id, 'antigravity-cli', 'antigravity-oauth-token'), id);
  }
  const dir = await project({ '.baco/local.env': `BACO_ACCOUNTS_ANTIGRAVITY=${join(accounts, 'a1')}:${join(accounts, 'a2')}\n` });
  process.env.BACO_RATOEIRA = '1';
  try {
    const w = await baco(dir, reader(['--prompt', 'Leia COTA_A1', '--wait', '--de', 'owner']));
    assert.equal(w.data.runs[0].account, 'a1');
    const f = w.data.finished[0];
    assert.equal(f.outcome, 'written', w.text);
    assert.equal(f.account, 'a2');
    const [one, two] = calls();
    assert.ok(one.home.includes('antigravity-a1'));
    assert.ok(two.home.includes('antigravity-a2'));
    assert.equal(two.args[1], withRules('reader', 'Leia COTA_A1'), 'the brief is unchanged');
    assert.ok(!two.args.includes('--conversation'));
    const spent = JSON.parse(readFileSync(join(dir, '.baco', 'logs', 'contas.json'), 'utf8'));
    assert.ok(spent['antigravity:gemini'].a1);
    assert.deepEqual(w.data.conclude, []);
    assert.ok(existsSync(join(one.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')));
    const text = await baco(dir, ['harness-run', 'wait', '--max', '1'], { json: false });
    assert.equal(text.code, 0);
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
});

const runReader = (dir, harness, model, prompt) => baco(dir, ['harness-run', 'start', '--harness', harness,
  '--agent', 'pr-reviewer', '--model', model, '--effort', 'alto', '--prompt', prompt, '--answer', '.baco/logs/result.md']);

test('harness-run: killing wait after a quota switch does not lose the first conversation', async () => {
  resetCalls();
  const accounts = tmp('baco-hrun-acc-');
  for (const id of ['a1', 'a2']) {
    mkdirSync(join(accounts, id, 'antigravity-cli'), { recursive: true });
    writeFileSync(join(accounts, id, 'antigravity-cli', 'antigravity-oauth-token'), id);
  }
  const dir = await project({ '.baco/local.env': `BACO_ACCOUNTS_ANTIGRAVITY=${join(accounts, 'a1')}:${join(accounts, 'a2')}\n` });
  process.env.BACO_RATOEIRA = '1';
  try {
    const s = await baco(dir, reader(['--prompt', 'Leia COTA_A1 DEMORA']));
    const id = s.data.runs[0].id;
    const child = spawn(process.execPath, [join(SKILL_ROOT, 'scripts', 'baco.mjs'), 'harness-run', 'wait',
      '--id', id, '--de', 'owner%40example.com'], { cwd: dir, stdio: 'ignore' });
    const done = once(child, 'exit');
    try {
      const until = Date.now() + 15000;
      while (calls().length < 2 && Date.now() < until && child.exitCode === null) await sleep(50);
      assert.equal(calls().length, 2);
    } finally {
      child.kill('SIGKILL');
      await done;
    }
    const w = await wait(dir, ['--id', id]);
    assert.equal(w.data.finished[0].outcome, 'written');
    const first = JSON.parse(readFileSync(join(dir, '.baco', 'logs', 'harness-run', id, '1.json'), 'utf8'));
    assert.ok(first.conversation_id);
    assert.deepEqual(w.data.conclude, []);
    assert.equal(calls().length, 2);
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
});

test('harness-run: the sweep respects run filters and keeps the overflow for the next batch', async () => {
  const dir = await project();
  const queue = join(dir, '.baco', 'logs', 'harness-run', '.conclude-' + (process.getuid?.() ?? 'local'));
  mkdirSync(queue, { recursive: true });
  for (let i = 0; i < 61; i++) {
    writeFileSync(join(queue, i.toString(16).padStart(16, '0')),
      JSON.stringify({ id: 'run-' + i, chat: 'codex%3Aexample-' + i }));
  }
  process.env.BACO_RATOEIRA = '1';
  try {
    const filtered = await wait(dir, ['--id', 'run-60']);
    assert.deepEqual(filtered.data.conclude, ['/portal/?chat=codex%3Aexample-60&de=']);
    const first = await wait(dir);
    assert.equal(first.data.conclude.length, 60);
    const last = await wait(dir, ['--closed', first.data.concludeBatch]);
    assert.deepEqual(last.data.conclude, filtered.data.conclude);
    assert.deepEqual((await wait(dir, ['--closed', last.data.concludeBatch])).data.conclude, []);
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
});

test('harness-run: final sweep, overlapping batches and acknowledgements only affect the listed sessions', async () => {
  resetCalls();
  const dir = await project();
  process.env.BACO_RATOEIRA = '1';
  try {
    const queue = join(dir, '.baco', 'logs', 'harness-run', '.conclude-' + (process.getuid?.() ?? 'local'));
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, '0000000000000001'), JSON.stringify({ id: 'old', chat: 'claude%3Aold' }));
    const a = await wait(dir);
    assert.equal(a.data.conclude.length, 1);
    await runReader(dir, 'codex', 'modelo-codex', 'Leia');
    const b = await wait(dir);
    assert.equal(b.data.conclude.length, 2);
    assert.equal((await wait(dir, ['--closed', '../wrong'])).code, 64);
    for (let i = 0; i < 2; i++) {
      const remaining = await wait(dir, ['--closed', a.data.concludeBatch]);
      assert.deepEqual(remaining.data.finished, []);
      assert.deepEqual(remaining.data.conclude, [`/portal/?chat=codex%3A${SESSION}&de=`]);
    }
    const text = await baco(dir, ['harness-run', 'wait', '--max', '0'], { json: false });
    assert.match(text.text.split('\n')[0], /--closed .*codex%3A/);
    assert.deepEqual((await wait(dir, ['--closed', b.data.concludeBatch])).data.conclude, []);
    assert.equal(calls().length, 1);
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
});

for (const [tool, key, login, model, prompt = 'SALDO'] of [
  ['antigravity', 'ANTIGRAVITY', 'antigravity-cli/antigravity-oauth-token', 'gemini-test-high'],
  ['codex', 'CODEX', 'auth.json', 'codex-test'],
  ['claude-code', 'CLAUDE_CODE', '.credentials.json', 'opus'],
  ['claude-code', 'CLAUDE_CODE', '.credentials.json', 'opus', 'SESSAO'],
]) {
  test(`harness-run: ${tool} retries on a second account after a credit or reset notice (${prompt}), preserving the prompt`, async () => {
    resetCalls();
    const folders = ['a1', 'a2'].map((id) => join(tmp('baco-hrun-account-'), id));
    for (const folder of folders) {
      mkdirSync(join(folder, login, '..'), { recursive: true });
      writeFileSync(join(folder, login), '{}');
    }
    const dir = await project({ '.baco/local.env': `BACO_ACCOUNTS_${key}=${folders.join(':')}\n` });
    const start = await runReader(dir, tool, model, prompt);
    assert.equal(start.data.runs[0].account, 'a1');
    const result = await wait(dir);
    assert.equal(result.data.finished[0].account, 'a2', result.text);
    assert.equal(result.data.finished[0].outcome, 'written');
    assert.equal(calls().length, 2);
    assert.match(readFileSync(join(dir, '.baco/logs/result.md'), 'utf8'), new RegExp(prompt));
    const next = await runReader(dir, tool, tool === 'antigravity' ? 'claude-opus-high' : model, 'Leia');
    assert.equal(next.data.runs[0].account, tool === 'antigravity' ? 'a1' : 'a2');
    await wait(dir);
  });
}

test('harness-run: model and effort errors do not rotate, login requires a fresh login even on the last account', async () => {
  for (const [tool, prompt, failure] of [
    ['antigravity', 'ERRO_MODELO', 'model'], ['claude-code', 'ERRO_MODELO', 'model'],
    ['codex', 'ERRO_ESFORCO', 'effort'], ['codex', 'SEM_LOGIN', 'login'],
  ]) {
    resetCalls();
    const dir = await project();
    await runReader(dir, tool, 'modelo', prompt);
    const w = await wait(dir);
    assert.equal(w.data.finished[0].failure, failure, w.text);
    assert.equal(w.data.finished[0].quota, false);
    assert.equal(calls().length, 1);
    const list = await baco(dir, ['account', 'list', tool, '--model', 'outro']);
    assert.equal(list.data.accounts[0].state, failure === 'login' ? 'sem login' : 'sem registro');
    assert.equal(existsSync(join(dir, '.baco/logs/contas.json')), failure === 'login');
  }
});

test('harness-run: a future sign-in expiry warning must not hide the actual weekly quota', async () => {
  const dir = await project();
  await runReader(dir, 'claude-code', 'modelo', 'SEMANAL');
  const result = (await wait(dir)).data.finished[0];
  assert.equal(result.failure, 'quota');
  assert.match(result.error, /weekly limit/);
});

test('harness-run: a ledger write refusal cannot relaunch the same account forever', async () => {
  resetCalls();
  const dir = await project({ '.gitignore': '.baco/logs/harness-run/\n' });
  await runReader(dir, 'codex', 'modelo', 'COTA');
  const w = await baco(dir, ['harness-run', 'wait', '--max', '3']);
  assert.equal(w.data.finished[0]?.quota, true, w.text);
  assert.equal(calls().length, 1);
  assert.ok(w.data.events.some((event) => event.key === 'account.ledger_not_ignored'));
});

test('harness-run: an Antigravity implementer gets its task folder prepared, the implementer arguments, and the folder cleaned at the end', async () => {
  resetCalls();
  const dir = await project({ '.baco/config.yaml': CONFIG.replace('    models: { forte: gemini-x-high }', '    models: { forte: gemini-x-high }\n    implementers: true\n    sandbox: rede') });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', join(dir, '.worktrees', 'T-001')], { cwd: dir });
  const task = join(dir, '.worktrees', 'T-001');
  const s = await baco(dir, ['harness-run', 'start', '--harness', 'antigravity', '--agent', 'implementer-standard', '--model', 'gemini-x-high',
    '--prompt', 'Construa DEMORA', '--answer', '.baco/logs/T-001.md', '--task', task]);
  assert.equal(s.code, 0, s.text);
  assert.ok(existsSync(join(task, '.agents', 'baco-construcao.json')), 'prepared while it runs');
  assert.ok(existsSync(join(task, '.agents', 'hooks.json')), 'rede keeps the write hook');
  const w = await wait(dir);
  assert.equal(w.data.finished[0].outcome, 'written', w.text);
  const [call] = calls();
  assert.equal(call.cwd, task);
  assert.equal(call.role, '1', 'marked as a role call');
  assert.deepEqual(call.args, ['-p', withRules('implementer', 'Construa DEMORA'), '--settings', '.agents/baco-construcao.json', '--model', 'gemini-x-high', '--mode', 'accept-edits', '--print-timeout', '0', '--output-format', 'json']);
  assert.ok(!existsSync(join(task, '.agents')), 'cleaned at the end');
  assert.equal(w.data.finished[0].cleaned, true);
  // Only with implementers on in the config.
  const off = await project();
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-002', join(off, '.worktrees', 'T-002')], { cwd: off });
  const refused = await baco(off, ['harness-run', 'start', '--harness', 'antigravity', '--agent', 'implementer-standard', '--model', 'gemini-x-high',
    '--prompt', 'x', '--answer', '.baco/logs/T-002.md', '--task', join(off, '.worktrees', 'T-002')]);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /implementers/);
  assert.ok(!existsSync(join(off, '.worktrees', 'T-002', '.agents')));
});

test('harness-run: a Codex reviewer runs read-only with -o into the engine\'s file; the session id gives the Ratoeira link', async () => {
  resetCalls();
  const dir = await project();
  process.env.BACO_RATOEIRA = '1';
  try {
    const s = await baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'pr-reviewer', '--model', 'modelo-codex', '--effort', 'alto',
      '--prompt', 'Leia o pedido', '--answer', '.baco/logs/pr.md']);
    assert.equal(s.code, 0, s.text);
    const w = await wait(dir);
    const [call] = calls();
    assert.equal(call.bin, 'codex');
    const o = call.args[call.args.indexOf('-o') + 1];
    assert.deepEqual(call.args, ['exec', '-m', 'modelo-codex', '-c', 'model_reasoning_effort=high', '-c', 'skills.max_context_tokens=2500', '-s', 'read-only', '-C', dir, '-o', o, 'Leia o pedido']);
    assert.equal(w.data.finished[0].outcome, 'written');
    assert.equal(readFileSync(join(dir, '.baco', 'logs', 'pr.md'), 'utf8'), 'RESPOSTA CODEX Leia o pedido');
    assert.deepEqual(w.data.conclude, [`/portal/?chat=codex%3A${SESSION}&de=`]);
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
});

test('harness-run: a Claude Code reviewer runs with the read-only tools, its own session id and a non-sdk entrypoint', async () => {
  resetCalls();
  const dir = await project();
  process.env.BACO_RATOEIRA = '1';
  try {
    const s = await baco(dir, ['harness-run', 'start', '--harness', 'claude-code', '--agent', 'task-reviewer', '--model', 'sonnet', '--effort', 'medio',
      '--prompt', 'Leia o pedido', '--answer', '.baco/logs/rev.md']);
    assert.equal(s.code, 0, s.text);
    const w = await wait(dir);
    const [call] = calls();
    assert.equal(call.bin, 'claude');
    assert.equal(w.data.finished[0].tokens, 137);
    assert.equal(call.entry, 'baco-sdd');
    assert.equal(call.role, '1', 'marked as a role call, so the hooks never treat it as the conductor');
    const sid = call.args[call.args.indexOf('--session-id') + 1];
    assert.match(sid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(call.args.slice(0, 11), ['-p', 'Leia o pedido', '--model', 'sonnet', '--effort', 'medium', '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep,Bash', '--allowedTools']);
    // A closed --tools list drops tool search, so without this every MCP server of the machine is loaded.
    assert.ok(call.args.includes('--strict-mcp-config'), 'a reader loads no MCP server of the machine');
    assert.ok(!call.args.includes('--mcp-config'));
    assert.equal(readFileSync(join(dir, '.baco', 'logs', 'rev.md'), 'utf8'), 'RESPOSTA CLAUDE Leia o pedido');
    assert.ok(call.args.includes('--no-session-persistence'));
    assert.deepEqual(w.data.conclude, []);
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
});

const withBuilder = (harness, sandbox) => CONFIG.replace(
  harness === 'codex' ? '    models: { forte: modelo-codex }' : '    models: { forte: opus }',
  (m) => `${m}\n    implementers: true\n    sandbox: ${sandbox}`,
);
const taskOf = (dir, id) => {
  const task = join(dir, '.worktrees', id);
  execFileSync('git', ['worktree', 'add', '-q', '-b', `baco/ENT-001-${id}`, task], { cwd: dir });
  return task;
};

test('harness-run: a Claude Code implementer (another tool conducting) runs in its task folder with acceptEdits, the build tools and its own session; the call is ephemeral', async () => {
  resetCalls();
  const dir = await project({ '.baco/config.yaml': withBuilder('claude-code', 'rede') });
  const task = taskOf(dir, 'T-001');
  process.env.BACO_RATOEIRA = '1';
  try {
    const s = await baco(dir, ['harness-run', 'start', '--harness', 'claude-code', '--agent', 'implementer-risky', '--model', 'opus', '--effort', 'alto',
      '--prompt', 'Leia .baco/pedido-T-001.md e siga.', '--answer', '.baco/logs/resposta-T-001.md', '--task', task, '--ent', 'ENT-001', '--phase', '6', '--note', 'T-001 rodada 1']);
    assert.equal(s.code, 0, s.text);
    assert.equal(s.data.runs[0].mode, 'implementer');
    const w = await wait(dir);
    assert.equal(w.data.finished[0].outcome, 'written', w.text);
    const [call] = calls();
    assert.equal(call.bin, 'claude');
    assert.equal(call.cwd, task);
    assert.equal(call.entry, 'baco-sdd');
    const sid = call.args[call.args.indexOf('--session-id') + 1];
    assert.deepEqual(call.args.slice(0, 9), ['-p', 'Leia .baco/pedido-T-001.md e siga.', '--model', 'opus', '--effort', 'high', '--permission-mode', 'acceptEdits', '--allowedTools']);
    assert.ok(!call.args.includes('--strict-mcp-config'), 'the implementer call does not change');
    const allowed = call.args[9].split(',');
    for (const t of ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(node *)', 'Bash(npm ci*)', 'Bash(npx --no *)', 'Bash(git diff*)']) assert.ok(allowed.includes(t), t);
    for (const t of allowed) assert.doesNotMatch(t, /git (commit|push|reset)|sudo|rm /, t);
    assert.ok(!call.args.includes('--dangerously-skip-permissions'));
    assert.equal(w.data.finished[0].cleaned, null, 'no Antigravity rules to clean');
    assert.ok(call.args.includes('--no-session-persistence'));
    assert.deepEqual(w.data.conclude, []);
    assert.match(readFileSync(join(dir, 'docs', 'entregas', 'ENT-001-exemplo', 'custo.md'), 'utf8'), /implementer-risky \| opus \| high .*T-001 rodada 1 \| claude-code/);
  } finally {
    process.env.BACO_RATOEIRA = '0';
  }
  // protegida: no install and no package runner.
  resetCalls();
  const closed = await project({ '.baco/config.yaml': withBuilder('claude-code', 'protegida') });
  const t2 = taskOf(closed, 'T-002');
  assert.equal((await baco(closed, ['harness-run', 'start', '--harness', 'claude-code', '--agent', 'implementer-standard', '--model', 'opus', '--effort', 'medio',
    '--prompt', 'Construa', '--answer', '.baco/logs/r.md', '--task', t2])).code, 0);
  await wait(closed);
  const allowed = calls()[0].args[calls()[0].args.indexOf('--allowedTools') + 1].split(',');
  assert.ok(!allowed.some((t) => /npm|npx/.test(t)), allowed.join(','));
  assert.ok(allowed.includes('Bash(node *)'), 'the test command runs through node');
});

test('Codex refuses delivery and protected branches and leaves strict rules after a task switch', async () => {
  const config = withBuilder('codex', 'rede') + '\nbranches:\n  protected: [baco/ENT-001-T-003]\n';
  const dir = await project({ '.baco/config.yaml': config });
  const task = taskOf(dir, 'T-001');
  const change = branch => execFileSync('git', ['switch', '-q', '-c', branch], { cwd: task });
  const start = () => baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'implementer-standard',
    '--model', 'modelo-codex', '--effort', 'medio', '--prompt', 'Construa', '--answer', '.baco/logs/r.md', '--task', task], { json: false });
  assert.equal((await start()).code, 0);
  change('baco/ENT-001-T-002');
  const w = await wait(dir);
  assert.equal(w.data.finished[0].cleaned, false);
  assert.deepEqual(readFileSync(join(task, '.codex/rules/baco.rules')), readFileSync(join(SKILL_ROOT, 'templates/codex/baco.rules')));
  for (const branch of ['baco/ENT-001', 'develop', 'baco/ENT-001-T-003']) {
    change(branch);
    const refused = await start();
    assert.equal(refused.code, 1, branch);
    assert.match(refused.text, /branch de tarefa/);
  }
});

test('Codex prepares and restores only a linked worktree of this project, never a link or the main checkout', async () => {
  const conductor = readFileSync(join(SKILL_ROOT, 'templates/codex/conductor.rules'));
  const strict = readFileSync(join(SKILL_ROOT, 'templates/codex/baco.rules'));
  const file = '.codex/rules/baco.rules';
  const start = (dir, task) => baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'implementer-standard',
    '--model', 'modelo-codex', '--effort', 'medio', '--prompt', 'Construa', '--answer', '.baco/logs/r.md', '--task', task]);
  for (const files of [{}, { [file]: conductor }]) {
    const dir = await project({ '.baco/config.yaml': withBuilder('codex', 'rede'), ...files });
    const task = taskOf(dir, 'T-002');
    assert.equal((await start(dir, dir)).code, 1);
    const s = await start(dir, task);
    assert.equal(s.code, 0, s.text);
    assert.deepEqual(readFileSync(join(task, file)), strict);
    assert.equal((await start(dir, task)).code, 1, 'two workers cannot own the same temporary rules');
    const w = await wait(dir);
    assert.equal(w.data.finished[0].outcome, 'written', w.text);
    assert.equal(w.data.finished[0].cleaned, true, w.text);
    if (files[file]) assert.deepEqual(readFileSync(join(task, file)), conductor);
    else assert.equal(existsSync(join(task, '.codex')), false);
    assert.equal((await start(dir, taskOf(await project({ 'a.txt': 'a' }), 'T-003'))).code, 1);
    assert.equal((await start(dir, task)).code, 0);
    writeFileSync(join(task, file), 'changed');
    const changed = await wait(dir);
    assert.equal(changed.data.finished[0].outcome, 'failed');
    assert.equal(changed.data.finished[0].cleaned, false);
    assert.equal(readFileSync(join(task, file), 'utf8'), 'changed');
    mkdirSync(join(task, '.codex/rules'), { recursive: true });
    rmSync(join(task, file), { force: true });
    symlinkSync(join(SKILL_ROOT, 'templates/codex/baco.rules'), join(task, file));
    assert.equal((await start(dir, task)).code, 1);
    assert.equal((await start(dir, join(dir, '.worktrees'))).code, 1);
  }
});

test('harness-run: a Codex implementer runs in its task folder with the flags of its sandbox, and only with the template rules in its .codex/', async () => {
  resetCalls();
  const rules = readFileSync(join(SKILL_ROOT, 'templates', 'codex', 'baco.rules'), 'utf8');
  const dir = await project({ '.baco/config.yaml': withBuilder('codex', 'rede'), '.codex/rules/baco.rules': rules });
  const refused = await baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'implementer-standard', '--model', 'modelo-codex',
    '--effort', 'medio', '--prompt', 'Construa', '--answer', '.baco/logs/r.md', '--task', dir]);
  assert.equal(refused.code, 1, refused.text);
  const task = taskOf(dir, 'T-001');
  const s = await baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'implementer-standard', '--model', 'modelo-codex', '--effort', 'medio',
    '--prompt', 'Construa', '--answer', '.baco/logs/r.md', '--task', task]);
  assert.equal(s.code, 0, s.text);
  const w = await wait(dir);
  assert.equal(w.data.finished[0].outcome, 'written', w.text);
  const [call] = calls();
  assert.equal(call.cwd, task);
  const o = call.args[call.args.indexOf('-o') + 1];
  assert.deepEqual(call.args, ['exec', '-m', 'modelo-codex', '-c', 'model_reasoning_effort=medium', '-c', 'skills.max_context_tokens=2500',
    '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true', '-c', 'shell_environment_policy.set={npm_config_cache="/tmp/baco-npm-cache"}',
    '-C', task, '-o', o, 'Construa']);
  // Anything else in the task's .codex/, or rules that differ from the template: nothing is called.
  for (const [name, body] of [['config.toml', 'x = 1\n'], ['rules/baco.rules', `${rules}\n# extra\n`]]) {
    resetCalls();
    const bad = await project({ '.baco/config.yaml': withBuilder('codex', 'protegida'), '.codex/rules/baco.rules': rules, [`.codex/${name}`]: body });
    const t = taskOf(bad, 'T-009');
    const r = await baco(bad, ['harness-run', 'start', '--harness', 'codex', '--agent', 'implementer-standard', '--model', 'modelo-codex', '--effort', 'medio',
      '--prompt', 'Construa', '--answer', '.baco/logs/r.md', '--task', t]);
    assert.equal(r.code, 1, name);
    assert.equal(r.data.refused[0].key, 'hrun.codex_folder', name);
    assert.equal(calls().length, 0, name);
  }
});

test('harness-run: a Codex quota failure with one account is final, marks it, and points to the reserve', async () => {
  resetCalls();
  const dir = await project();
  await baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'pr-reviewer', '--model', 'modelo-codex', '--effort', 'alto',
    '--prompt', 'COTA', '--answer', '.baco/logs/pr.md']);
  const w = await wait(dir);
  const f = w.data.finished[0];
  assert.equal(f.outcome, 'failed');
  assert.equal(f.quota, true);
  assert.equal(f.allSpent, true);
  assert.ok(!existsSync(join(dir, '.baco', 'logs', 'pr.md')));
  assert.match((await baco(dir, ['harness-run', 'wait', '--max', '1'], { json: false })).text, /nenhuma/i);
});

test('harness-run: several calls start from one file; wait returns when the first ends and the next wait takes the other', async () => {
  resetCalls();
  const dir = await project();
  const list = join(dir, '.baco', 'logs', 'chamadas.json');
  mkdirSync(join(dir, '.baco', 'logs'), { recursive: true });
  writeFileSync(list, JSON.stringify([
    { harness: 'antigravity', agent: 'task-reviewer', model: 'gemini-x-high', prompt: 'Rapida', answer: '.baco/logs/a.md' },
    { harness: 'antigravity', agent: 'task-reviewer', model: 'gemini-x-high', prompt: 'Lenta LENTA', answer: '.baco/logs/b.md' },
  ]));
  const s = await baco(dir, ['harness-run', 'start', '--calls', list]);
  assert.equal(s.code, 0, s.text);
  assert.equal(s.data.runs.length, 2);
  const first = await wait(dir);
  assert.deepEqual(first.data.finished.map((f) => f.answer), [join(dir, '.baco', 'logs', 'a.md')]);
  assert.equal(first.data.running.length, 1);
  const short = await baco(dir, ['harness-run', 'wait', '--max', '0']);
  assert.ok(short.code === 2 || short.data.finished.length === 1);
  const second = short.code === 2 ? await wait(dir) : short;
  assert.deepEqual(second.data.finished.map((f) => f.answer), [join(dir, '.baco', 'logs', 'b.md')]);
});

test('start --wait collects the selected batch on all hosts without consuming another call', async () => {
  resetCalls();
  const dir = await project();
  const other = await baco(dir, reader());
  const list = join(dir, '.baco', 'logs', 'batch.json');
  const calls = [['antigravity', 'gemini-x-high'], ['codex', 'modelo-codex'], ['claude-code', 'opus']];
  writeFileSync(list, JSON.stringify(calls.map(([harness, model], n) => ({
    harness, model, effort: 'medio', agent: 'task-reviewer', prompt: n ? 'DEMORA' : 'Leia', answer: `.baco/logs/${n}.md`,
  }))));
  const r = await baco(dir, ['harness-run', 'start', '--calls', list, '--wait', '--max', '20']);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.data.runs.length, 3);
  assert.equal(r.data.finished.length, 3);
  assert.ok(r.data.finished.every(f => f.outcome === 'written'), r.text);
  assert.deepEqual(r.data.running, []);
  assert.deepEqual((await wait(dir)).data.finished.map(f => f.id), [other.data.runs[0].id]);
});

test('start --wait rejects malformed waits before launching and allows a bounded continuation', async () => {
  resetCalls();
  const dir = await project();
  for (const args of [['--wait', 'no'], ['--wait', '--max', '3601'], ['--wait', '--id', 'other'], ['--wait', '--de']]) {
    assert.equal((await baco(dir, reader(args))).code, 64);
  }
  assert.equal((await baco(dir, ['harness-run', 'wait', '--all'])).code, 64);
  const first = await baco(dir, reader(['--prompt', 'DEMORA', '--wait', '--max', '0']));
  assert.equal(first.code, 2);
  assert.equal(first.data.running.length, 1);
  const last = await wait(dir, ['--all', '--id', first.data.runs[0].id]);
  assert.equal(last.code, 0);
  assert.equal(last.data.finished.length, 1);
  assert.equal((await wait(dir)).data.finished.length, 0);
});

test('wait --all returns partial results on deadline and never consumes them twice', async () => {
  const dir = await project();
  const fast = await baco(dir, reader());
  const slow = await baco(dir, reader(['--prompt', 'LENTA']));
  const r = await baco(dir, ['harness-run', 'wait', '--all', '--max', '2',
    '--id', fast.data.runs[0].id, '--id', slow.data.runs[0].id]);
  assert.equal(r.code, 2, r.text);
  assert.deepEqual(r.data.finished.map(f => f.id), [fast.data.runs[0].id]);
  assert.deepEqual(r.data.running.map(f => f.id), [slow.data.runs[0].id]);
  assert.deepEqual((await wait(dir)).data.finished.map(f => f.id), [slow.data.runs[0].id]);
});

test('harness-run wait: time up with the call still running exits 2 in one line; a lost runner is a failure', async () => {
  resetCalls();
  const dir = await project();
  await baco(dir, reader(['--prompt', 'Leia LENTA']));
  const r = await baco(dir, ['harness-run', 'wait', '--max', '0'], { json: false });
  assert.equal(r.code, 2);
  assert.equal(r.text.trim().split('\n').length, 1, r.text);
  assert.equal((await wait(dir)).data.finished[0].outcome, 'written');
  // A runner that ended without its exit file (a reboot): reported as failed, not waited on forever.
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const runs = join(dir, '.baco', 'logs', 'harness-run');
  writeFileSync(join(runs, 'perdida.json'), JSON.stringify({
    id: 'perdida', status: 'running', pid: dead, harness: 'antigravity', tool: 'antigravity', mode: 'reader', agent: 'task-reviewer', model: 'm',
    prompt: 'x', folder: dir, answer: join(dir, '.baco', 'logs', 'p.md'), account: 'padrao', accountEnv: {}, attempt: 1, resumes: 0,
    raw: join(runs, 'perdida-1.json'), log: join(runs, 'perdida-1.log'), exit: join(runs, 'perdida-1.exit.json'),
  }));
  const lost = await wait(dir);
  assert.equal(lost.data.finished[0].outcome, 'failed');
  assert.equal(lost.data.finished[0].lost, true);
});

test('harness-run: the cost row is recorded when the call names its delivery', async () => {
  resetCalls();
  const dir = await project();
  await baco(dir, reader(['--ent', 'ENT-001', '--phase', '6', '--effort', 'alto', '--note', 'T-001 rodada 1']));
  await wait(dir);
  const custo = readFileSync(join(dir, 'docs', 'entregas', 'ENT-001-exemplo', 'custo.md'), 'utf8');
  assert.match(custo, /task-reviewer/);
  assert.match(custo, /gemini-x-high/);
  assert.match(custo, /T-001 rodada 1/);
  assert.match(custo, /\| 15 \|/);
  assert.equal((await baco(dir, reader(['--ent', 'ENT-001']))).code, 64, '--ent needs --phase and --effort');
  // The cost row needs its short description, as `baco cost add --note`.
  const noNote = await baco(dir, reader(['--ent', 'ENT-001', '--phase', '6', '--effort', 'alto']), { json: false });
  assert.equal(noNote.code, 64, '--ent needs --note');
  assert.match(noNote.text, /--note/);
  // The finished call is also an engine event, so baco progress shows it without a hand-written line.
  const events = readFileSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const ev = events.find((e) => e.kind === 'harness-answer');
  assert.ok(ev, 'harness-run wait records the finished call as an event');
  assert.equal(ev.task, 'T-001');
  assert.equal(ev.detail.outcome, 'written');
  assert.equal(ev.detail.agent, 'task-reviewer');
});

// Claude Code and Codex print no usage on a call: `wait` reads the tokens from their transcripts
// (fictitious ones here, written where each tool keeps them) and the seconds from the run itself.
test('harness-run wait: the cost row of a Claude Code or Codex call gets its tokens from the transcripts and its seconds; every conversation is kept', async () => {
  resetCalls();
  const dir = await project();
  const homes = tmp('baco-hrun-trans-');
  const saved = { c: process.env.CLAUDE_CONFIG_DIR, x: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = join(homes, 'claude');
  process.env.CODEX_HOME = join(homes, 'codex');
  const costFile = join(dir, 'docs', 'entregas', 'ENT-001-exemplo', 'custo.md');
  const stateOf = (id) => JSON.parse(readFileSync(join(dir, '.baco', 'logs', 'harness-run', `${id}.json`), 'utf8'));
  const put = (file, lines) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n'); };
  const at = new Date().toISOString();
  try {
    const s = await baco(dir, ['harness-run', 'start', '--harness', 'claude-code', '--agent', 'task-reviewer', '--model', 'sonnet', '--effort', 'medio',
      '--prompt', 'Leia DEMORA', '--answer', '.baco/logs/rev.md', '--ent', 'ENT-001', '--phase', '6', '--note', 'T-001 revisao 1']);
    assert.equal(s.code, 0, s.text);
    const sid = stateOf(s.data.runs[0].id).sessionId;
    const line = (id, input) => ({ type: 'assistant', timestamp: at, message: { id, model: 'claude-sonnet-9', content: [],
      usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } });
    put(join(homes, 'claude', 'projects', dir.replace(/[^A-Za-z0-9]/g, '-'), `${sid}.jsonl`), [line('m1', 100), line('m2', 200)]);
    assert.equal((await wait(dir)).data.finished[0].outcome, 'written');
    assert.match(readFileSync(costFile, 'utf8').trim().split('\n').at(-1), /\| task-reviewer \| sonnet \| medium \| — \| 302 \| \d+ \| T-001 revisao 1 \| claude-code \|/);
    assert.deepEqual(stateOf(s.data.runs[0].id).conversations, [sid]);

    const d = new Date();
    const day = join(homes, 'codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    put(join(day, `rollout-x-${SESSION}.jsonl`), [
      { timestamp: at, type: 'session_meta', payload: { id: SESSION, cwd: dir, source: 'exec' } },
      { timestamp: at, type: 'token_usage_record', payload: { response_id: 'r-1', usage: { input_tokens: 4000, cached_input_tokens: 0, output_tokens: 20 } } },
    ]);
    const c = await baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'pr-reviewer', '--model', 'modelo-codex', '--effort', 'alto',
      '--prompt', 'Leia o PR', '--answer', '.baco/logs/pr.md', '--ent', 'ENT-001', '--phase', '7', '--note', 'PR rodada 1']);
    assert.equal(c.code, 0, c.text);
    await wait(dir);
    assert.match(readFileSync(costFile, 'utf8').trim().split('\n').at(-1), /\| pr-reviewer \| modelo-codex \| high \| — \| 4020 \| \d+ \| PR rodada 1 \| codex \|/);
    assert.deepEqual(stateOf(c.data.runs[0].id).conversations, [SESSION]);

    // No transcript found: the row keeps its dash, never a guessed number.
    await baco(dir, ['harness-run', 'start', '--harness', 'claude-code', '--agent', 'task-reviewer', '--model', 'sonnet', '--effort', 'medio',
      '--prompt', 'Leia', '--answer', '.baco/logs/rev2.md', '--ent', 'ENT-001', '--phase', '6', '--note', 'T-002 revisao 1']);
    await wait(dir);
    assert.match(readFileSync(costFile, 'utf8').trim().split('\n').at(-1), /\| medium \| — \| — \| \d+ \| T-002 revisao 1 \|/);
  } finally {
    for (const [k, v] of [['CLAUDE_CONFIG_DIR', saved.c], ['CODEX_HOME', saved.x]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('harness-run: a call started before --note was required still gets a described cost row', async () => {
  resetCalls();
  const dir = await project();
  await baco(dir, reader());
  await wait(dir);
  const runs = join(dir, '.baco', 'logs', 'harness-run');
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const costFile = join(dir, 'docs', 'entregas', 'ENT-001-exemplo', 'custo.md');
  writeFileSync(join(runs, 'antiga.json'), JSON.stringify({
    id: 'antiga', status: 'running', pid: dead, harness: 'antigravity', tool: 'antigravity', mode: 'reader', agent: 'task-reviewer', model: 'm', effort: 'alto',
    prompt: 'x', folder: dir, answer: join(dir, '.baco', 'logs', 'a.md'), account: 'padrao', accountEnv: {}, attempt: 1, resumes: 0,
    raw: join(runs, 'antiga-1.json'), log: join(runs, 'antiga-1.log'), exit: join(runs, 'antiga-1.exit.json'),
    ent: 'ENT-001', phase: '6', note: null, costFile, usage: { tokens: null, turns: null, seconds: null },
  }));
  await wait(dir);
  const row = readFileSync(costFile, 'utf8').trim().split('\n').at(-1);
  assert.match(row, /\| task-reviewer \| m \|/);
  assert.match(row, /task-reviewer em antigravity/);
});

// 1.22: the effort a call runs with is the effort the plan approved, and an account is verified by the calls it answers.
const taskFile = (row) => `# T-001 | exemplo\n\n| Campo | Valor |\n|---|---|\n| Entrega | \`ENT-001\` |\n| Harness e modelo | \`${row}\` |\n`;
const withTask = (row) => project({ 'docs/entregas/ENT-001-exemplo/tarefas/T-001.md': taskFile(row) });
// The task's row is about who builds it, so these calls are of an implementer; a reviewer is compared
// with the plan's agents table (review-task.test.mjs).
const planned = (extra) => reader(['--ent', 'ENT-001', '--phase', '6', '--effort', 'alto', '--note', 'T-001 rodada 1', ...extra])
  .map((a) => (a === 'task-reviewer' ? 'implementer-standard' : a));

test('harness-run start: a call whose effort differs from the plan is refused before anything is chosen or called', async () => {
  resetCalls();
  const dir = await withTask('antigravity: gemini-x-high; reserva: codex: modelo-codex, medium');
  const args = planned([]);
  args[args.indexOf('gemini-x-high')] = 'gemini-x-low';
  const r = await baco(dir, args);
  assert.equal(r.code, 1, r.text);
  assert.equal(r.data.refused[0].key, 'hrun.effort_differs');
  assert.deepEqual(r.data.refused[0].params, { task: 'T-001', planned: 'high', effective: 'low', harness: 'antigravity' });
  assert.equal(calls().length, 0);
  assert.equal(existsSync(join(dir, '.baco', 'logs', 'harness-run')), false, 'no run was created');
  // Codex: the plan says medium and the call asks for high.
  const cx = await baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', 'implementer-standard', '--model', 'modelo-codex', '--effort', 'alto', '--prompt', 'Leia', '--answer', '.baco/logs/r.md',
    '--ent', 'ENT-001', '--phase', '6', '--note', 'T-001 rodada 1']);
  assert.equal(cx.code, 1);
  assert.equal(cx.data.refused[0].key, 'hrun.effort_differs');
  assert.equal(cx.data.refused[0].params.planned, 'medium');
  assert.equal(cx.data.refused[0].params.effective, 'high');
});

test('harness-run start: a call that matches the plan shows its effective model and effort next to the planned ones', async () => {
  resetCalls();
  const dir = await withTask('antigravity: gemini-x-high');
  const r = await baco(dir, planned([]));
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.data.runs[0].effective, { model: 'gemini-x-high', effort: 'high' });
  assert.deepEqual(r.data.runs[0].planned, { model: 'gemini-x-high', effort: 'high' });
  const plain = await baco(dir, planned([]), { json: false });
  assert.match(plain.text, /Efetivo: modelo gemini-x-high, esforço high\. Planejado: gemini-x-high, high\./);
  await waitAll(dir);
  // Without a task file, or with a task the plan row does not list, nothing is compared.
  const other = await project();
  const free = await baco(other, planned([]));
  assert.equal(free.code, 0, free.text);
  assert.equal(free.data.runs[0].planned, null);
  await waitAll(other);
});

test('harness-run wait: a call that wrote its answer verifies the account; a failed one counts the attempt and the time lost', async () => {
  resetCalls();
  const dir = await project();
  await baco(dir, reader());
  await wait(dir);
  let list = await baco(dir, ['account', 'list', 'antigravity', '--model', 'gemini-x-high']);
  assert.equal(list.data.accounts[0].state, 'verificada');
  assert.equal(list.data.accounts[0].verifiedModel, 'gemini-x-high');
  assert.deepEqual([list.data.accounts[0].attempts, list.data.accounts[0].failed], [1, 0]);
  const other = await baco(dir, ['account', 'list', 'antigravity', '--model', 'claude-opus']);
  assert.equal(other.data.accounts[0].state, 'sem registro', 'the check is for the model family');
  await baco(dir, reader(['--prompt', 'Leia COTA_A1 e ERRO_MODELO']));
  await wait(dir);
  list = await baco(dir, ['account', 'list', 'antigravity', '--model', 'gemini-x-high']);
  assert.deepEqual([list.data.accounts[0].attempts, list.data.accounts[0].failed], [2, 1]);
  assert.equal(list.data.accounts[0].state, 'verificada', 'a refused model says nothing against the account itself');
  assert.doesNotMatch(readFileSync(join(dir, '.baco', 'logs', 'contas-estado.json'), 'utf8'), /Leia|prompt/);
});

test('harness-run audit recovers session ids from lost/failed runs so they can be concluded', async (t) => {
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n', '.baco/config.yaml': '' }, t);
  const runDir = join(dir, '.baco', 'logs', 'harness-run');
  const id = '20261218T010000-pr-reviewer-abc123';
  mkdirSync(join(runDir, id), { recursive: true });
  const log = join(runDir, id, '1.log');
  writeFileSync(log, 'OpenAI Codex\nsession id: 11111111-2222-3333-4444-555555555555\nkilled\n');
  writeFileSync(join(runDir, `${id}.json`), JSON.stringify({
    id, ent: 'ENT-017', harness: 'codex', tool: 'codex', agent: 'pr-reviewer',
    status: 'done', outcome: 'failed', lost: true, log, raw: join(runDir, id, '1.out'),
  }));
  const envPrev = process.env.BACO_RATOEIRA;
  process.env.BACO_RATOEIRA = '1';
  try {
    let out = '', err = '';
    const code = await main(['harness-run', 'audit', '--ent', 'ENT-017', '--de', 'u@example.test', '--json', '--cwd', dir], {
      stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
    });
    assert.equal(code, 0, err);
    const data = JSON.parse(out);
    assert.equal(data.total, 1);
    assert.equal(data.lost, 1);
    assert.equal(data.failed, 1);
    assert.equal(data.conclude.length, 1);
    assert.match(data.conclude[0], /codex%3A11111111-2222-3333-4444-555555555555/);
  } finally {
    if (envPrev === undefined) delete process.env.BACO_RATOEIRA;
    else process.env.BACO_RATOEIRA = envPrev;
  }
});

// The v2 references send the conductor through harness-run across Claude Code, Codex and Antigravity.
test('references: ops/ambientes.md and stages/04-execute.md document harness-run across all three tools', () => {
  const ref = (f) => readFileSync(join(SKILL_ROOT, 'references', f), 'utf8');
  const amb = ref('ops/ambientes.md');
  for (const p of ['baco harness-run', 'baco harness-run start', 'baco harness-run wait', '--max 540', 'Never poll', 'baco harness-answer', 'Claude Code', 'Codex', 'Antigravity', 'baco verify-guards']) {
    assert.ok(amb.includes(p), `ops/ambientes.md: "${p}" missing`);
  }
  assert.ok(ref('stages/04-execute.md').includes('baco harness-run start'), 'stages/04-execute.md points to harness-run start');
  assert.ok(readFileSync(join(SKILL_ROOT, 'SKILL.md'), 'utf8').includes('references/ops/ambientes.md'), 'SKILL.md links to ops/ambientes.md');
});

test('harness-run wait: a --max below the floor becomes the default wait and says so', async () => {
  process.env.BACO_MIN_WAIT_SECONDS = '120';
  try {
    const dir = await project();
    const r = await baco(dir, ['harness-run', 'wait', '--max', '10']);
    assert.equal(r.data.maxRaisedFrom, 10, r.text);
    const human = await baco(dir, ['harness-run', 'wait', '--max', '10'], { json: false });
    assert.match(human.text, /--max 10 está abaixo do mínimo de 120 s e virou 540 s/);
    const ok = await baco(dir, ['harness-run', 'wait', '--max', '120']);
    assert.equal(ok.data.maxRaisedFrom, undefined);
  } finally { process.env.BACO_MIN_WAIT_SECONDS = '0'; }
});

test('harness-run: Antigravity reader isolates empty mcp_config.json and forwards --effort when supplied', async () => {
  resetCalls();
  const dir = await project();
  const args = reader(['--effort', 'alto']);
  args[args.indexOf('gemini-x-high')] = 'gemini-x';
  const s = await baco(dir, args);
  assert.equal(s.code, 0, s.text);
  await wait(dir);
  const call = calls().at(-1);
  assert.ok(call.home && call.home.includes('-nomcp'), `expected -nomcp HOME, got ${call.home}`);
  const mcpCfg = JSON.parse(readFileSync(join(call.home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(mcpCfg, { mcpServers: {} });
  const effIdx = call.args.indexOf('--effort');
  assert.ok(effIdx > -1 && call.args[effIdx + 1] === 'high', `expected --effort high in ${JSON.stringify(call.args)}`);
});

test('an ephemeral failure is charged but cannot become a successful review', async () => {
  const dir = await project();
  process.env.BACO_RATOEIRA = '1';
  try {
    await runReader(dir, 'claude-code', 'sonnet', 'FALHA_JSON');
    const [r] = (await wait(dir)).data.finished;
    assert.equal(r.outcome, 'failed');
    assert.equal(r.tokens, 137);
  } finally { process.env.BACO_RATOEIRA = '0'; }
});

test('a cold set review can cite multiple tasks and cannot take over their fixes', async () => {
  resetCalls();
  const dir = await project({ '.baco/config.yaml': withBuilder('codex', 'rede') + '\nfast: true\n',
    'docs/entregas/ENT-001-exemplo/plano.md': '\x60\x60\x60yaml baco-plan\nfast: false\ntasks:\n  - id: T-001\n    harness: "antigravity: gemini-4-high, high"\n\x60\x60\x60',
    'docs/entregas/ENT-001-exemplo/tarefas/INT-001.md': '| Origem | T-001 |' });
  const note = 'T-001 T-002';
  const launch = (description, flag = '--folder', path = dir) => baco(dir, ['harness-run', 'start',
    '--harness', 'codex', '--agent', flag === '--task' ? 'implementer' : 'reviewer', '--model', 'modelo-codex',
    '--effort', 'medio', '--prompt', 'Leia', '--answer', '.baco/logs/set.md', flag, path,
    '--ent', 'ENT-001', '--note', description, '--phase', '7']);
  assert.equal((await launch(note)).data.refused[0].key, 'rtask.group');
  assert.equal((await launch('conjunto ' + note)).code, 0);
  await wait(dir);
  assert.ok(!calls()[0].args.some(a => a.includes('service_tier')));
  assert.equal((await launch('INT-001', '--task', taskOf(dir, 'INT-001'))).data.refused[0].key, 'hrun.builder');
});

test('Codex Fast requires explicit opt-in', async () => {
  resetCalls();
  const dir = await project({ '.baco/config.yaml': CONFIG + '\nfast: true\n' });
  await runReader(dir, 'codex', 'modelo-codex', 'Leia');
  await wait(dir);
  assert.ok(calls()[0].args.includes('service_tier="fast"'));
});

test('Claude can start the planned Codex builder, with live state through task review', async () => {
  resetCalls();
  const dir = await project({ '.baco/config.yaml': withBuilder('codex', 'rede'),
    'docs/entregas/ENT-001-exemplo/tarefas/T-001.md': taskFile('codex: modelo-codex, medium') });
  const task = taskOf(dir, 'T-001');
  await baco(dir, ['state', 'init', 'ENT-001']);
  const launch = (agent, model, flag) => baco(dir, ['harness-run', 'start', '--harness', 'codex', '--agent', agent,
    '--model', model, '--effort', 'medio', '--prompt', 'Leia', '--answer', '.baco/logs/r.md', flag, task,
    '--ent', 'ENT-001', '--note', 'T-001', '--phase', '6']);
  const status = () => JSON.parse(readFileSync(join(dir, '.baco/state/ENT-001.json'))).tasks['T-001'].status;
  process.env.CLAUDECODE = '1';
  try {
    assert.equal((await launch('implementer', 'other', '--task')).data.refused[0].key, 'hrun.builder');
    const start = await launch('implementer', 'modelo-codex', '--task');
    assert.equal(start.code, 0, start.text);
    assert.equal(status(), 'running');
    await wait(dir);
    const review = await launch('reviewer', 'modelo-codex', '--folder');
    assert.equal(review.code, 0, review.text);
    assert.equal(status(), 'reviewing');
    await wait(dir);
  } finally { delete process.env.CLAUDECODE; }
});
