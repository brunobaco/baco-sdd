import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeTempDirSync } from './helpers/tmpdir.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import {
  pickAccount, markSpent, recordAccountState, readAccountState, verifiedFor, countersOf, STATE_FILE, ACCOUNTS_LEDGER, VERIFIED_MS,
} from '../skills/baco-sdd/scripts/ops/lib/accounts.mjs';
import {
  parseAntigravityUsage, parseCodexRateLimits, codexRateLimitsOf, checkAccounts,
} from '../skills/baco-sdd/scripts/ops/lib/quotacheck.mjs';
import { compareEffort, planCell, plannedFor, modelEffort } from '../skills/baco-sdd/scripts/ops/lib/plannedeffort.mjs';

// Verified accounts (quota read without spending it, or proved by a call that worked) and the effort
// a call runs with against the one the plan approved. No real AI tool is ever called here.

const put = (file, content = 'x') => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); };
const NOW = new Date('2026-12-05T12:00:00.000Z');
const at = (min) => new Date(NOW.getTime() + min * 60000);
const CONFIG = { harnesses: { antigravity: {}, codex: {} } };
const ignoredRepo = (t) => makeRepo({ '.gitignore': '.baco/logs/\n.baco/local.env\n' }, t);

// Antigravity accounts aaa, bbb, ccc, all with a login; bbb is the default one.
function fakeHome(t) {
  const home = makeTempDirSync('baco-vhome-', t);
  const r = join(home, '.config', 'ratoeira');
  put(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'padrao');
  put(join(home, '.bashrc'), '');
  const agy = join(r, 'antigravity-contas');
  put(join(agy, 'contas.tsv'), 'aaa\tA\nbbb\tB\nccc\tC\n');
  for (const id of ['aaa', 'bbb', 'ccc']) put(join(agy, id, 'antigravity-cli', 'antigravity-oauth-token'), id);
  put(join(r, 'antigravity-conta'), 'pessoal:bbb\n');
  return home;
}
const envFor = (home) => ({ BACO_RATOEIRA: '1', BACO_HOME: home, PATH: process.env.PATH });
const pick = (root, home, over = {}) => pickAccount({ config: CONFIG, harness: 'antigravity', root, env: envFor(home), now: NOW, tmp: makeTempDirSync('baco-vtmp-'), ...over });

const usageJson = (groups) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
const group = (name, ...buckets) => ({ name, buckets: buckets.map(([window, remaining_fraction, reset_time]) => ({ id: window, window, remaining_fraction, reset_time })) });

test('parseAntigravityUsage: the group of the model family, empty buckets block until their reset', () => {
  const text = usageJson([
    group('Gemini Models', ['weekly', 0.4, '2026-12-09T00:00:00Z'], ['5h', 0.9, '2026-12-05T15:00:00Z']),
    group('Claude and GPT models', ['weekly', 0, '2026-12-08T06:00:00Z'], ['5h', 1, 'undefined']),
  ]);
  assert.deepEqual(parseAntigravityUsage(text, 'gemini-4-neon-high', NOW), { remaining: 0.4, blocked: false, until: null });
  assert.deepEqual(parseAntigravityUsage(text, 'claude-opus-5', NOW), { remaining: 0, blocked: true, until: '2026-12-08T06:00:00.000Z' });
  // An empty bucket with no usable reset time still blocks; the one-hour default of the mark applies.
  const noReset = usageJson([group('Claude and GPT models', ['weekly', 0, 'undefined'])]);
  assert.deepEqual(parseAntigravityUsage(noReset, 'gpt-x', NOW), { remaining: 0, blocked: true, until: null });
  assert.equal(parseAntigravityUsage('not json', 'gemini-x', NOW), null);
  assert.equal(parseAntigravityUsage(text, 'unknown-model', NOW), null);
  assert.equal(parseAntigravityUsage(usageJson([]), 'gemini-x', NOW), null);
});

test('Codex rate limits come from the last token_count of the session file; a full window blocks until its reset', (t) => {
  const line = (used, secondary, reset) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: 1796826609 }, secondary: { used_percent: secondary, window_minutes: 10080, resets_at: reset } } } });
  const text = `${line(5, 20, 1796895010)}\n{"type":"other"}\n${line(30, 40, 1796895010)}\n`;
  const r = parseCodexRateLimits(text, NOW);
  assert.equal(r.blocked, false);
  assert.ok(Math.abs(r.remaining - 0.6) < 1e-9);
  const full = parseCodexRateLimits(line(10, 100, 1796895010), new Date('2026-12-01T00:00:00Z'));
  assert.equal(full.blocked, true);
  assert.equal(full.until, new Date(1796895010 * 1000).toISOString());
  assert.equal(parseCodexRateLimits('{"type":"x"}\n', NOW), null);

  const home = makeTempDirSync('baco-cxhome-', t);
  const id = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
  put(join(home, 'sessions', '2026', '12', '05', `rollout-2026-12-05T10-00-00-${id}.jsonl`), line(50, 10, 1796895010));
  assert.ok(Math.abs(codexRateLimitsOf(home, id, NOW).remaining - 0.5) < 1e-9);
  assert.equal(codexRateLimitsOf(home, '0199a1b2-c3d4-7e5f-8a9b-000000000000', NOW), null);
  assert.equal(codexRateLimitsOf(home, 'not-an-id', NOW), null);
});

test('a check is valid for 30 minutes, per model family, and is written beside the spent marks, not in them', async (t) => {
  const root = await ignoredRepo(t);
  assert.equal(VERIFIED_MS, 30 * 60 * 1000);
  recordAccountState(root, { harness: 'antigravity', account: 'aaa', model: 'gemini-4-neon', now: NOW, ok: true, remaining: 0.73456 });
  const state = readAccountState(root);
  const get = (model, min) => verifiedFor(state, { harness: 'antigravity', id: 'aaa', model, now: at(min) });
  assert.equal(get('gemini-4-neon', 29).model, 'gemini-4-neon');
  assert.equal(get('gemini-4-neon', 29).remaining, 0.735);
  assert.equal(get('gemini-4-neon', 31), null, 'expired');
  assert.equal(get('claude-opus-5', 1), null, 'another family');
  assert.equal(get(null, 1).model, 'gemini-4-neon', 'without a model, any recent check');
  assert.equal(existsSync(join(root, ACCOUNTS_LEDGER)), false, 'the legacy marks file is untouched');
  assert.ok(existsSync(join(root, STATE_FILE)));
  assert.doesNotMatch(readFileSync(join(root, STATE_FILE), 'utf8'), /@|token|\//);
});

test('counters: attempts, failed attempts and seconds lost per account; a failure clears the check of its family', async (t) => {
  const root = await ignoredRepo(t);
  const base = { harness: 'codex', account: 'x1', model: 'gpt-5', now: NOW };
  recordAccountState(root, { ...base, ok: true });
  recordAccountState(root, { ...base, failed: true, seconds: 61.4, cleared: true });
  recordAccountState(root, { ...base, failed: true, seconds: 10 });
  recordAccountState(root, { ...base, attempt: true });
  const state = readAccountState(root);
  assert.deepEqual(countersOf(state, 'codex', 'x1'), { attempts: 4, failed: 2, lostSeconds: 71 });
  assert.equal(verifiedFor(state, { harness: 'codex', id: 'x1', model: 'gpt-5', now: NOW }), null);
  assert.deepEqual(countersOf(state, 'codex', 'nobody'), { attempts: 0, failed: 0, lostSeconds: 0 });
});

test('state is not written where git does not ignore the logs, and a broken file reads as empty', async (t) => {
  const root = await makeRepo({}, t);
  assert.equal(recordAccountState(root, { harness: 'codex', account: 'x1', now: NOW, ok: true }).recorded, false);
  assert.equal(existsSync(join(root, STATE_FILE)), false);
  const ok = await ignoredRepo(t);
  put(join(ok, STATE_FILE), '[1, 2');
  assert.deepEqual(readAccountState(ok), {});
  assert.equal(recordAccountState(ok, { harness: 'codex', account: 'x1', now: NOW, ok: true }).recorded, true);
});

test('pickAccount prefers verified accounts, then those with no record, and never one marked without quota', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  // No state: the usual order, the default account first.
  assert.equal(pick(root, home).account, 'bbb');
  recordAccountState(root, { harness: 'antigravity', account: 'ccc', model: 'gemini-4-neon', now: NOW, ok: true });
  assert.equal(pick(root, home, { model: 'gemini-4-neon' }).account, 'ccc');
  assert.equal(pick(root, home, { model: 'gemini-4-neon' }).verified, true);
  assert.equal(pick(root, home, { model: 'claude-opus-5' }).account, 'bbb', 'the check is for another family');
  assert.equal(pick(root, home, { model: 'gemini-4-neon', now: at(31) }).account, 'bbb', 'the check expired');
  // Verified but then marked without quota: not offered until the mark ends.
  markSpent(root, { harness: 'antigravity', account: 'ccc', model: 'gemini-4-neon', until: at(120).toISOString(), now: NOW });
  assert.equal(pick(root, home, { model: 'gemini-4-neon' }).account, 'bbb');
  assert.equal(pick(root, home, { model: 'gemini-4-neon', tried: ['bbb'] }).account, 'aaa');
});

test('checkAccounts: a group at zero becomes a mark until its reset, a group with room becomes a check, an unreadable answer changes nothing', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const env = envFor(home);
  const answers = {
    aaa: usageJson([group('Gemini Models', ['weekly', 0, '2026-12-08T00:00:00Z'])]),
    bbb: 'garbage',
    ccc: usageJson([group('Gemini Models', ['weekly', 0.5, '2026-12-08T00:00:00Z'])]),
  };
  const seen = [];
  const run = (bin, e) => {
    const id = /antigravity-(\w+)\/home/.exec(e.HOME)?.[1] ?? 'bbb';
    seen.push(id);
    return answers[id];
  };
  const r = checkAccounts({ config: CONFIG, harness: 'antigravity', model: 'gemini-4-neon', bin: '/fake/antigravity', root, env, now: NOW, run, tmp: makeTempDirSync('baco-vtmp-', t) });
  assert.equal(r.supported, true);
  assert.deepEqual(r.checked.map((c) => [c.account, c.status]).sort(), [['aaa', 'spent'], ['bbb', 'unchecked'], ['ccc', 'verified']]);
  const ledger = JSON.parse(readFileSync(join(root, ACCOUNTS_LEDGER), 'utf8'));
  assert.equal(ledger['antigravity:gemini'].aaa.until, '2026-12-08T00:00:00.000Z');
  assert.equal(pick(root, home, { model: 'gemini-4-neon' }).account, 'ccc');
  // Fresh checks are not repeated, and `stopAtFirstOk` stops at the first account with room.
  seen.length = 0;
  checkAccounts({ config: CONFIG, harness: 'antigravity', model: 'gemini-4-neon', bin: '/fake/antigravity', root, env, now: at(5), run, tmp: makeTempDirSync('baco-vtmp-', t) });
  assert.deepEqual(seen, ['bbb'], 'only the account that had no answer is asked again');
  seen.length = 0;
  checkAccounts({ config: CONFIG, harness: 'antigravity', model: 'gemini-4-neon', bin: '/fake/antigravity', root, env, now: at(5), force: true, stopAtFirstOk: true, run, tmp: makeTempDirSync('baco-vtmp-', t) });
  assert.equal(seen.length, 1, 'one fresh account verified is enough');
});

test('checkAccounts does nothing for a tool with no quota command, without a program, or for an unknown model family', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const run = () => { throw new Error('must not run'); };
  const base = { config: CONFIG, root, env: envFor(home), now: NOW, run };
  assert.equal(checkAccounts({ ...base, harness: 'codex', model: 'gpt-5', bin: '/fake/codex' }).supported, false);
  assert.equal(checkAccounts({ ...base, harness: 'antigravity', model: 'gemini-x', bin: null }).supported, false);
  assert.equal(checkAccounts({ ...base, harness: 'antigravity', model: 'mystery', bin: '/fake/antigravity' }).supported, false);
  assert.equal(existsSync(join(root, STATE_FILE)), false);
});

test('baco account list shows verified, no record and out of quota with the time and the model; JSON keeps the ISO times and the counters', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  recordAccountState(root, { harness: 'antigravity', account: 'ccc', model: 'gemini-4-neon', now: new Date(Date.now() - 60000), ok: true });
  recordAccountState(root, { harness: 'antigravity', account: 'aaa', model: 'gemini-4-neon', now: new Date(Date.now() - 60000), failed: true, seconds: 120 });
  markSpent(root, { harness: 'antigravity', account: 'aaa', until: new Date(Date.now() + 3600000).toISOString(), now: new Date() });
  const before = { BACO_RATOEIRA: process.env.BACO_RATOEIRA, BACO_HOME: process.env.BACO_HOME };
  Object.assign(process.env, { BACO_RATOEIRA: '1', BACO_HOME: home });
  try {
    const run = async (extra) => {
      const out = { stdout: '' };
      const code = await main(['account', 'list', 'antigravity', ...extra, '--cwd', root], { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: () => {} } });
      return { code, stdout: out.stdout };
    };
    const text = await run(['--model', 'gemini-4-neon']);
    assert.match(text.stdout, /ccc: verificada às \d\d:\d\d \(UTC[+-]\d\d:\d\d\) para o modelo gemini-4-neon/);
    assert.match(text.stdout, /bbb.*: sem registro de impedimento/);
    assert.match(text.stdout, /aaa: sem cota até \d{4}-\d\d-\d\d \d\d:\d\d \(UTC/);
    assert.match(text.stdout, /aaa: 1 tentativa\(s\) com falha em 1, 2 min perdidos/);
    const json = JSON.parse((await run(['--model', 'gemini-4-neon', '--json'])).stdout);
    const by = Object.fromEntries(json.accounts.map((a) => [a.id, a]));
    assert.equal(by.ccc.state, 'verificada');
    assert.equal(by.ccc.verifiedModel, 'gemini-4-neon');
    assert.match(by.ccc.verifiedAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal(by.bbb.state, 'sem registro');
    assert.equal(by.aaa.state, 'sem cota');
    assert.match(by.aaa.until, /Z$/);
    assert.deepEqual([by.aaa.attempts, by.aaa.failed, by.aaa.lostSeconds], [1, 1, 120]);
    // account check on a tool with no quota command says so and exits 0.
    const out = { stdout: '' };
    const code = await main(['account', 'check', 'codex', '--model', 'gpt-5', '--cwd', root], { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: () => {} } });
    assert.equal(code, 0);
    assert.match(out.stdout, /sem gast/);
    assert.equal(await main(['account', 'check', 'antigravity', '--cwd', root], { stdout: { write: () => {} }, stderr: { write: () => {} } }), 64);
  } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('an older contas.json with no state file still lists and picks: nothing needs the new file', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  put(join(root, ACCOUNTS_LEDGER), JSON.stringify({ antigravity: { bbb: { until: at(60).toISOString(), at: NOW.toISOString() } } }));
  assert.equal(existsSync(join(root, STATE_FILE)), false);
  assert.equal(pick(root, home).account, 'aaa');
});

test('plan row: the entry of the harness, its model and effort; Antigravity reads the effort from the model name', () => {
  const cell = planCell('| Campo | Valor |\n|---|---|\n| Harness e modelo | `claude-code: sonnet, medium; reserva: codex: gpt-5, alto; reserva: antigravity: gemini-4-neon-high` |\n');
  assert.equal(cell, 'claude-code: sonnet, medium; reserva: codex: gpt-5, alto; reserva: antigravity: gemini-4-neon-high');
  assert.deepEqual(plannedFor(cell, ['claude-code'], 'claude-code'), { model: 'sonnet', effort: 'medium' });
  assert.deepEqual(plannedFor(cell, ['codex'], 'codex'), { model: 'gpt-5', effort: 'high' });
  assert.deepEqual(plannedFor(cell, ['Antigravity'], 'antigravity'), { model: 'gemini-4-neon-high', effort: 'high' });
  assert.equal(plannedFor(cell, ['opencode'], 'opencode'), null);
  assert.equal(planCell('no row here'), null);
  assert.equal(modelEffort('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(modelEffort('gemini-4-neon'), null);
});

test('compareEffort: refuses only when both efforts are known and differ', () => {
  const planned = { model: 'opus', effort: 'high' };
  assert.equal(compareEffort({ planned, tool: 'codex', model: 'm', effort: 'alto' }).ok, true);
  assert.equal(compareEffort({ planned, tool: 'codex', model: 'm', effort: 'medium' }).ok, false);
  assert.equal(compareEffort({ planned, tool: 'claude-code', model: 'opus', effort: undefined }).ok, true);
  assert.equal(compareEffort({ planned: null, tool: 'codex', model: 'm', effort: 'low' }).ok, true);
  assert.equal(compareEffort({ planned: { model: 'gemini-4-neon-high', effort: 'high' }, tool: 'antigravity', model: 'gemini-4-neon-medium', effort: 'alto' }).ok, false, 'the model name decides on Antigravity');
  assert.equal(compareEffort({ planned: { model: 'gemini-4-neon-high', effort: 'high' }, tool: 'antigravity', model: 'gemini-4-neon-high', effort: 'baixo' }).ok, true);
  assert.equal(compareEffort({ planned: { model: 'gemini-4-neon-high', effort: 'high' }, tool: 'antigravity', model: 'gemini-4-neon', effort: 'baixo' }).ok, false, 'a model with no suffix uses explicit --effort');
  assert.equal(compareEffort({ planned: { model: 'gemini-4-neon-high', effort: 'high' }, tool: 'antigravity', model: 'gemini-4-neon', effort: undefined }).ok, true, 'neither suffix nor --effort proves nothing');
});
