import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

const temps = [];
after(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'baco-answer-')); temps.push(d); return d; };

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};

// The envelope `antigravity -p ... --output-format json` prints (Antigravity CLI 1.5).
const envelope = (over = {}) => ({
  conversation_id: 'c0e2f011-df7a-400f-aca8-bc9b084b3bcc',
  status: 'SUCCESS',
  response: '## Veredito\n\nAPROVADO\n',
  duration_seconds: 16.79,
  num_turns: 2,
  usage: { input_tokens: 15216, output_tokens: 96, thinking_tokens: 10, cache_read_tokens: 17645, total_tokens: 15312 },
  ...over,
});

const run = async (dir, obj, extra = []) => {
  const json = join(dir, 'resposta.json');
  if (obj !== undefined) writeFileSync(json, typeof obj === 'string' ? obj : JSON.stringify(obj));
  const out = join(dir, 'resposta.md');
  const c = capture();
  const code = await main(['harness-answer', json, '--out', out, '--json', '--cwd', dir, ...extra], c.io);
  return { code, out, data: c.out.stdout ? JSON.parse(c.out.stdout) : null, stderr: c.out.stderr };
};

test('harness-answer writes the response verbatim and reports tokens, turns and seconds', async () => {
  const dir = tmp();
  const { code, out, data } = await run(dir, envelope());
  assert.equal(code, 0);
  assert.equal(readFileSync(out, 'utf8'), '## Veredito\n\nAPROVADO\n');
  assert.equal(data.outcome, 'written');
  assert.equal(data.out, out);
  assert.equal(data.conversation, 'c0e2f011-df7a-400f-aca8-bc9b084b3bcc');
  assert.equal(data.tokens, 15312);
  assert.deepEqual(data.usage, { input: 15216, output: 96, thinking: 10, cacheRead: 17645, total: 15312 });
  assert.equal(data.turns, 2);
  assert.equal(data.seconds, 17);
  assert.deepEqual(data.denied, []);
});

test('harness-answer: an action denied before any answer means resume, and nothing is written', async () => {
  const dir = tmp();
  const { code, out, data } = await run(dir, envelope({ response: '', denied_actions: [{ action: 'command', display_name: 'Bash' }] }));
  assert.equal(code, 1);
  assert.equal(data.outcome, 'denied');
  assert.deepEqual(data.denied, ['command']);
  assert.equal(data.conversation, 'c0e2f011-df7a-400f-aca8-bc9b084b3bcc');
  assert.equal(existsSync(out), false);
});

test('harness-answer: a denied action with an answer still writes it, and lists the denial', async () => {
  const dir = tmp();
  const { code, out, data } = await run(dir, envelope({ denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] }));
  assert.equal(code, 0);
  assert.equal(data.outcome, 'written');
  assert.deepEqual(data.denied, ['read_file']);
  assert.ok(existsSync(out));
});

test('harness-answer: a status other than SUCCESS fails without writing', async () => {
  const dir = tmp();
  for (const status of ['ERROR', 'CANCELED', 'INTERRUPTED', 'WAITING']) {
    const { code, out, data } = await run(dir, envelope({ status, error: 'quota exhausted' }));
    assert.equal(code, 1, status);
    assert.equal(data.outcome, 'failed');
    assert.equal(data.status, status);
    assert.equal(data.error, 'quota exhausted');
    assert.equal(existsSync(out), false);
  }
});

test('harness-answer: an empty answer with no denial fails without writing', async () => {
  const dir = tmp();
  for (const response of ['', '   \n', undefined]) {
    const { code, out, data } = await run(dir, envelope({ response }));
    assert.equal(code, 1);
    assert.equal(data.outcome, 'empty');
    assert.equal(existsSync(out), false);
  }
});

test('harness-answer: missing usage fields count as null, not as zero', async () => {
  const dir = tmp();
  const { code, data } = await run(dir, envelope({ usage: undefined, num_turns: undefined, duration_seconds: undefined }));
  assert.equal(code, 0);
  assert.equal(data.tokens, null);
  assert.equal(data.usage, null);
  assert.equal(data.turns, null);
  assert.equal(data.seconds, null);
});

test('harness-answer: a file that is not the JSON envelope is an environment error', async () => {
  const dir = tmp();
  for (const bad of ['not json', '[]', '"x"', JSON.stringify({ response: 'x' })]) {
    const { code } = await run(dir, bad);
    assert.equal(code, 65, bad);
  }
  const missing = await run(dir, undefined);
  assert.equal(missing.code, 65);
});

test('harness-answer: with stderr mixed in (a background run), the last JSON line is the envelope', async () => {
  const dir = tmp();
  const mixed = [
    'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
    JSON.stringify(envelope({ response: 'velha' })),
    'I1120 18:19:03.424608       1 session.go:87] Print mode',
    JSON.stringify(envelope()),
    '',
  ].join('\n');
  const { code, out, data } = await run(dir, mixed);
  assert.equal(code, 0);
  assert.equal(readFileSync(out, 'utf8'), '## Veredito\n\nAPROVADO\n');
  assert.equal(data.outcome, 'written');
  const noise = await run(dir, 'log line\n{"not": "the envelope"}\n');
  assert.equal(noise.code, 65);
});

test('harness-answer: usage errors', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'a.json'), JSON.stringify(envelope()));
  const cases = [
    ['harness-answer'],
    ['harness-answer', join(dir, 'a.json')],
    ['harness-answer', join(dir, 'a.json'), '--out'],
    ['harness-answer', join(dir, 'a.json'), '--out', join(dir, 'a.json')],
    ['harness-answer', join(dir, 'a.json'), join(dir, 'b.json'), '--out', join(dir, 'r.md')],
  ];
  for (const argv of cases) {
    const c = capture();
    assert.equal(await main([...argv, '--cwd', dir], c.io), 64, argv.join(' '));
  }
});

test('harness-answer works outside a git repository', async () => {
  const dir = tmp();
  assert.equal(existsSync(join(dir, '.git')), false);
  const { code } = await run(dir, envelope());
  assert.equal(code, 0);
});

test('harness-answer: human messages name the outcome', async () => {
  const dir = tmp();
  const json = join(dir, 'r.json');
  writeFileSync(json, JSON.stringify(envelope({ response: '', denied_actions: [{ action: 'command' }] })));
  const c = capture();
  assert.equal(await main(['harness-answer', json, '--out', join(dir, 'r.md'), '--cwd', dir], c.io), 1);
  assert.match(c.out.stdout, /negad/);
  assert.match(c.out.stdout, /c0e2f011-df7a-400f-aca8-bc9b084b3bcc/);
  writeFileSync(json, JSON.stringify(envelope()));
  const ok = capture();
  assert.equal(await main(['harness-answer', json, '--out', join(dir, 'r.md'), '--cwd', dir], ok.io), 0);
  assert.match(ok.out.stdout, /15312/);
});

// Antigravity reports the usage of the whole conversation so far: a resume (`--conversation`)
// prints the first call's numbers plus its own. The engine keeps one record per call in the
// project's git-ignored `.baco/logs/uso-ferramentas.jsonl` and reports only what this call added.
const LEDGER = join('.baco', 'logs', 'uso-ferramentas.jsonl');
const ledgerOf = (root) => readFileSync(join(root, LEDGER), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('harness-answer records each call in the project ledger and reports only what a resume added', async () => {
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n' });
  const first = await run(dir, envelope(), ['--harness', 'antigravity-claude', '--model', 'claude-opus-5-5-high', '--agent', 'pr-reviewer']);
  assert.equal(first.code, 0);
  assert.equal(first.data.tokens, 15312);
  assert.equal(first.data.recorded, true);
  const resumed = envelope({ num_turns: 3, duration_seconds: 40.2, usage: { input_tokens: 30000, output_tokens: 150, thinking_tokens: 25, cache_read_tokens: 20000, total_tokens: 30150 } });
  const second = await run(dir, resumed, ['--harness', 'antigravity-claude', '--model', 'claude-opus-5-5-high', '--agent', 'pr-reviewer']);
  assert.equal(second.code, 0);
  assert.equal(second.data.tokens, 30150 - 15312);
  assert.deepEqual(second.data.usage, { input: 30000 - 15216, output: 150 - 96, thinking: 25 - 10, cacheRead: 20000 - 17645, total: 30150 - 15312 });
  assert.equal(second.data.cumulative.total, 30150);
  assert.equal(second.data.turns, 1);
  assert.equal(second.data.seconds, null, 'the tool counts seconds since the conversation began, idle time included');
  const rows = ledgerOf(dir);
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['agent', 'at', 'cacheRead', 'conversation', 'harness', 'input', 'model', 'output', 'thinking', 'total', 'turns'].sort());
  assert.equal(rows[1].harness, 'antigravity-claude');
  assert.equal(rows[1].model, 'claude-opus-5-5-high');
  assert.equal(rows[1].agent, 'pr-reviewer');
  assert.equal(rows[1].total, 30150, 'the ledger keeps the running total; the measurement takes the differences');
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', '.baco'], { cwd: dir, encoding: 'utf8' }), '', 'the ledger is git-ignored');
});

test('harness-answer from a task worktree records in the main checkout; a failed call with usage is recorded too', async () => {
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n.worktrees/\n' });
  const task = join(dir, '.worktrees', 'T-001');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', task], { cwd: dir });
  const r = await run(task, envelope({ status: 'ERROR', response: '', error: 'quota' }), ['--model', 'gemini-4-neon-high']);
  assert.equal(r.code, 1);
  assert.equal(r.data.recorded, true);
  const [row] = ledgerOf(dir);
  assert.equal(row.harness, 'antigravity', 'the harness defaults to antigravity');
  assert.equal(row.agent, null);
  assert.equal(existsSync(join(task, LEDGER)), false);
});

test('harness-answer records nothing outside a repo, without usage, or when git does not ignore the ledger', async () => {
  const plain = tmp();
  assert.equal((await run(plain, envelope())).data.recorded, false);
  const dir = await makeRepo({});
  const r = await run(dir, envelope());
  assert.equal(r.code, 0);
  assert.equal(r.data.recorded, false);
  assert.equal(existsSync(join(dir, LEDGER)), false);
  assert.match(r.stderr + JSON.stringify(r.data), /uso-ferramentas|\.baco\/logs/);
  const ignored = await makeRepo({ '.gitignore': '.baco/logs/\n' });
  const { usage: _u, ...noUsage } = envelope();
  assert.equal((await run(ignored, noUsage)).data.recorded, false);
});

// In the Ratoeira every `antigravity -p` call shows up as a conversation in the person's list; the
// engine tells the conductor, on every call, which one to conclude, so the rule does not depend on
// the conductor remembering a note of ambientes.md. BACO_RATOEIRA forces the detection in tests.
const withRatoeira = async (value, fn) => {
  const before = process.env.BACO_RATOEIRA;
  process.env.BACO_RATOEIRA = value;
  try { return await fn(); } finally { if (before === undefined) delete process.env.BACO_RATOEIRA; else process.env.BACO_RATOEIRA = before; }
};

// Human output (the recipe in ambientes.md runs harness-answer without --json).
const runText = async (dir, obj) => {
  const json = join(dir, 'r.json');
  writeFileSync(json, JSON.stringify(obj));
  const c = capture();
  await main(['harness-answer', json, '--out', join(dir, 'r.md'), '--cwd', dir], c.io);
  return c.out.stdout + c.out.stderr;
};

test('harness-answer in the Ratoeira names the conversation to conclude, except when it must be resumed', async () => {
  const id = 'c0e2f011-df7a-400f-aca8-bc9b084b3bcc';
  const chat = `antigravity%3A${id}`;
  await withRatoeira('1', async () => {
    const written = await run(tmp(), envelope());
    assert.deepEqual(written.data.ratoeira, { conclude: true, chat, link: `/portal/?chat=${chat}&de=` });
    const text = await runText(tmp(), envelope());
    assert.match(text, /concluir/);
    assert.ok(text.includes(`/portal/?chat=${chat}&de=`));
    // First line: a conductor that reads only it (no guard on its host) still sees what to conclude.
    assert.match(text.split('\n')[0], /concluir/);
    assert.match((await runText(tmp(), envelope({ status: 'ERROR', response: '' }))).split('\n')[0], /concluir/);
    const failed = await run(tmp(), envelope({ status: 'ERROR', response: '' }));
    assert.equal(failed.data.ratoeira.conclude, true);
    assert.match(await runText(tmp(), envelope({ status: 'ERROR', response: '' })), /concluir/);
    assert.equal((await run(tmp(), envelope({ response: '' }))).data.ratoeira.conclude, true);
    const deniedEnv = envelope({ response: '', denied_actions: [{ action: 'command' }] });
    const denied = await run(tmp(), deniedEnv);
    assert.equal(denied.data.ratoeira.conclude, false);
    assert.doesNotMatch(await runText(tmp(), deniedEnv), /concluir/);
    const noId = await run(tmp(), envelope({ conversation_id: undefined }));
    assert.equal(noId.data.ratoeira, null);
  });
  await withRatoeira('0', async () => {
    assert.equal((await run(tmp(), envelope())).data.ratoeira, null);
    assert.doesNotMatch(await runText(tmp(), envelope()), /concluir/);
  });
});

// Account rotation: a quota failure of a call made with an account marks that account spent for that
// harness entry, so `baco account pick` gives the next one.
const ACCOUNTS = join('.baco', 'logs', 'contas.json');
const quotaEnv = envelope({ status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED: quota exceeded for model' });

test('harness-answer: a quota failure with --account and --harness marks the account spent and points to the next one', async () => {
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n' });
  const flags = ['--harness', 'antigravity-claude', '--model', 'claude-opus-5-5-high', '--agent', 'pr-reviewer', '--account', 'aaa'];
  const r = await run(dir, quotaEnv, flags);
  assert.equal(r.code, 1);
  assert.equal(r.data.outcome, 'failed');
  assert.equal(r.data.quota, true);
  assert.deepEqual(r.data.accountSpent, { harness: 'antigravity-claude', account: 'aaa', recorded: true });
  const spent = JSON.parse(readFileSync(join(dir, ACCOUNTS), 'utf8'));
  assert.equal(spent['antigravity-claude:claude'].aaa.until, null);
  assert.equal(ledgerOf(dir)[0].account, 'aaa');
  const json = join(dir, 'q.json');
  writeFileSync(json, JSON.stringify(quotaEnv));
  const c = capture();
  assert.equal(await main(['harness-answer', json, '--out', join(dir, 'q.md'), '--cwd', dir, ...flags], c.io), 1);
  assert.ok(c.out.stdout.includes('baco account pick antigravity-claude'), c.out.stdout);
  assert.match(c.out.stdout, /reserva/);
});

test('harness-answer: a structured error or failed response identifies the action and a relative reset', async () => {
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n' });
  const flags = ['--harness', 'antigravity', '--account', 'aaa', '--model', 'gemini-test'];
  for (const [error, failure] of [
    [{ message: 'Unknown model: quota-demo' }, 'model'],
    ["Unsupported value: 'reasoning.effort' does not support 'high' with this model.", 'effort'],
    // The Antigravity CLI names the effort flag even when only the model is wrong.
    ['invalid model selection (--model "gemini-old" --effort ""): model gemini-old is not recognized as a known model or custom model in settings', 'model'],
  ]) {
    const r = await run(dir, envelope({ status: 'ERROR', error, response: '' }), flags);
    assert.equal(r.data.failure, failure);
    assert.equal(r.data.accountSpent, null);
    assert.equal(r.data.quota, false);
  }
  const r = await run(dir, envelope({ status: 'ERROR', response: 'Resets in 2h 15m' }), flags);
  assert.equal(r.data.quota, true);
  const marks = JSON.parse(readFileSync(join(dir, ACCOUNTS), 'utf8'));
  const mark = Object.values(marks)[0].aaa;
  assert.equal(Date.parse(mark.until) - Date.parse(mark.at), 135 * 60000);
});

test('harness-answer: a failure that is not about quota, or a quota failure without --account, marks nothing', async () => {
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n' });
  const other = await run(dir, envelope({ status: 'ERROR', response: '', error: 'syntax error in prompt' }), ['--harness', 'antigravity', '--account', 'aaa']);
  assert.equal(other.data.quota, false);
  assert.equal(other.data.accountSpent, null);
  const noAccount = await run(dir, quotaEnv, ['--harness', 'antigravity']);
  assert.equal(noAccount.data.quota, true);
  assert.equal(noAccount.data.accountSpent, null);
  const noHarness = await run(dir, quotaEnv, ['--account', 'aaa']);
  assert.equal(noHarness.data.accountSpent, null);
  assert.equal(existsSync(join(dir, ACCOUNTS)), false);
  const ok = await run(dir, envelope(), ['--harness', 'antigravity', '--account', 'aaa']);
  assert.equal(ok.code, 0);
  assert.equal(ok.data.quota, false);
  assert.equal(ok.data.accountSpent, null);
  assert.equal(ledgerOf(dir).at(-1).account, 'aaa');
  assert.equal(ledgerOf(dir)[1].account, undefined, 'without --account the row has no account');
  // An empty --account is a usage error.
  const c = capture();
  writeFileSync(join(dir, 'a.json'), JSON.stringify(envelope()));
  assert.equal(await main(['harness-answer', join(dir, 'a.json'), '--out', join(dir, 'a.md'), '--account', '', '--cwd', dir], c.io), 64);
});

test('harness-answer: a login failure with --account marks it too, so the next account takes over', async () => {
  const dir = await makeRepo({ '.gitignore': '.baco/logs/\n' });
  const r = await run(dir, envelope({ status: 'ERROR', response: '', error: 'Unauthenticated: please log in' }), ['--harness', 'antigravity', '--account', 'ccc']);
  assert.equal(r.data.quota, false);
  assert.equal(r.data.login, true);
  assert.deepEqual(r.data.accountSpent, { harness: 'antigravity', account: 'ccc', recorded: true });
});

test('harness-answer: when .baco/logs/ is not git-ignored the account is not marked, with a warning', async () => {
  const dir = await makeRepo({});
  const r = await run(dir, quotaEnv, ['--harness', 'antigravity', '--account', 'aaa']);
  assert.equal(r.data.quota, true);
  assert.deepEqual(r.data.accountSpent, { harness: 'antigravity', account: 'aaa', recorded: false });
  assert.equal(existsSync(join(dir, ACCOUNTS)), false);
});
