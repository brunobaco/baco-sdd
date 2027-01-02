import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, readlinkSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { makeTempDirSync } from './helpers/tmpdir.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { messages } from '../skills/baco-sdd/scripts/core/lib/messages.mjs';
import {
  accountTool, classifyFailure, looksLikeQuota, looksLikeLoginError, discoverAccounts, pickAccount, markSpent, readSpent,
  buildMirrorHome, shellQuote, ACCOUNTS_LEDGER,
} from '../skills/baco-sdd/scripts/ops/lib/accounts.mjs';

const put = (file, content = 'x') => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); };
const NOW = new Date('2026-12-05T12:00:00.000Z');
const minutes = (n) => new Date(NOW.getTime() + n * 60000).toISOString();

// A fake home with the Ratoeira's account folders, built at runtime; the real home is never read.
// Antigravity: aaa..eee, default bbb, ccc without login, ddd kept out of the queue (usa: false).
function fakeHome(t) {
  const home = makeTempDirSync('baco-home-', t);
  const r = join(home, '.config', 'ratoeira');
  put(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'padrao');
  put(join(home, '.bashrc'), '');
  mkdirSync(join(home, 'projetos'));
  const agy = join(r, 'antigravity-contas');
  put(join(agy, 'contas.tsv'), 'aaa\tNome A\nbbb\tNome B\nccc\tNome C\nddd\tNome D\neee\tNome E\n');
  for (const id of ['aaa', 'bbb', 'ddd', 'eee']) put(join(agy, id, 'antigravity-cli', 'antigravity-oauth-token'), id);
  mkdirSync(join(agy, 'ccc'), { recursive: true });
  put(join(r, 'antigravity-conta'), 'pessoal:bbb\n');
  put(join(r, 'fila-contas.json'), JSON.stringify({
    ligada: true, esperar: false,
    ordem: [{ id: 'antigravity|pessoal:ddd', usa: false }, { id: 'antigravity|pessoal:aaa', usa: true }, { id: 'codex|pessoal:x2', usa: false }],
  }));
  const cx = join(r, 'codex-contas');
  put(join(cx, 'contas.tsv'), 'x1\tUm\nx2\tDois\n');
  put(join(cx, 'x1', 'auth.json'), '{}');
  put(join(cx, 'x2', 'auth.json'), '{}');
  put(join(r, 'codex-conta'), 'pessoal:x1\n');
  const cl = join(r, 'claude-contas');
  put(join(cl, 'contas.tsv'), 'c1\tUm\n');
  put(join(cl, 'c1', '.credentials.json'), '{}');
  put(join(r, 'claude-conta'), 'propria\n');
  return home;
}
const agyDir = (home, id) => join(home, '.config', 'ratoeira', 'antigravity-contas', id);
const cxDir = (home, id) => join(home, '.config', 'ratoeira', 'codex-contas', id);
const clDir = (home, id) => join(home, '.config', 'ratoeira', 'claude-contas', id);
const envFor = (home, extra = {}) => ({ BACO_RATOEIRA: '1', BACO_HOME: home, ...extra });
const CONFIG = {
  harnesses: {
    antigravity: {}, 'antigravity-claude': { tool: 'antigravity' }, codex: {}, 'claude-code': {}, opencode: {},
    agy: { tool: 'agy' }, desligado: { tool: 'codex', accounts: 'off' },
  },
};
const ignoredRepo = (t, files = {}) => makeRepo({ '.gitignore': '.baco/logs/\n.baco/local.env\n', ...files }, t);
const ids = (r) => r.accounts.map((a) => a.id);

test('accountTool: antigravity (and agy), codex and claude-code are covered; other tools are not', () => {
  assert.equal(accountTool('antigravity'), 'antigravity');
  assert.equal(accountTool('agy'), 'antigravity');
  assert.equal(accountTool('codex'), 'codex');
  assert.equal(accountTool('claude-code'), 'claude-code');
  assert.equal(accountTool('opencode'), null);
  assert.equal(accountTool(undefined), null);
});

test('looksLikeQuota: quota and usage-limit errors, case-insensitive; other errors are not', () => {
  for (const s of ['Quota exceeded for model', 'RESOURCE_EXHAUSTED', 'resource exhausted', 'HTTP 429', 'rate limit hit', 'Rate-limit',
    'You have reached your usage limit', 'Limit reached, try again at 5pm', 'capacity exhausted', 'Too Many Requests',
    'Resets in 4h 23m', 'Individual quota reached', 'Your credit balance is too low to access the Anthropic API.',
    'Your workspace is out of credits', 'Insufficient credits']) {
    assert.equal(looksLikeQuota(s), true, s);
  }
  for (const s of ['', null, 'syntax error', 'permission denied', 'timeout after 600 s', 'ERROR 4290 in line']) assert.equal(looksLikeQuota(s), false, String(s));
});

test('looksLikeQuota: the limit messages of Claude Code and of the third-party models in Antigravity; other limits of a call are not', () => {
  for (const s of ["You've hit your session limit · resets 3am (America/Sao_Paulo)", "You've hit your limit · resets 3am (UTC)",
    'You’ve hit your limit', "You've hit your 5-hour limit", "You've hit your weekly limit · resets Dec 27, 3am (UTC)", "You've hit your Opus limit · resets 3am (UTC)",
    "You've reached your Fable 5 limit.", "You've reached your Fable limit for this week. Switch models?", "You've hit your monthly spend limit",
    "You've hit your channel's monthly spend limit.", "You're out of usage credits. Run /usage-credits to keep using this model", "You're out of extra usage",
    'Your org is out of usage', 'You hit your spend cap. Raise it to continue.',
    'Third-party quota reached. Please switch to Gemini models. Resets in 132h49m31s.', '5-hour third-party usage limit reached. Resets in 4h34m38s.']) {
    assert.equal(looksLikeQuota(s), true, s);
  }
  for (const s of ["You've hit your context limit", 'The answer reached your maximum output token limit', "You've reached your context window limit",
    'You have reached your turn limit', 'You have reached your max turns limit', "You've reached your max_tokens limit", "You've hit your max-turns limit",
    'The array is out of bounds', 'limit the usage of this option']) {
    assert.equal(looksLikeQuota(s), false, s);
  }
  // A notice about usage data next to the real reason does not hide it.
  assert.equal(classifyFailure('To opt out of usage data collection, set DO_NOT_TRACK=1.\nInvalid model ID'), 'model');
});

test('account: model, effort and login diagnostics take priority over incidental quota text', () => {
  for (const message of ['Invalid model: quota-test', 'Unsupported value for model_reasoning_effort, rate limit 429',
    '401 Unauthorized: cannot read quota', 'Model not found: quota-test']) {
    assert.equal(looksLikeQuota(message), false, message);
  }
});

test('looksLikeLoginError: login and auth errors only', () => {
  for (const s of ['Please log in', 'not logged in', 'Unauthenticated', '401 Unauthorized', 'invalid_grant', 'OAuth token expired']) assert.equal(looksLikeLoginError(s), true, s);
  for (const s of ['', 'quota exceeded', 'syntax error']) assert.equal(looksLikeLoginError(s), false, s);
});

test('discovery in the Ratoeira: default first, then contas.tsv order; usa:false dropped; missing login kept as sem login; no names', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const r = discoverAccounts({ config: CONFIG, harness: 'antigravity', root, env: envFor(home) });
  assert.equal(r.source, 'ratoeira');
  assert.equal(r.tool, 'antigravity');
  assert.equal(r.supported, true);
  assert.deepEqual(ids(r), ['bbb', 'aaa', 'ccc', 'eee']);
  assert.equal(r.accounts[0].default, true);
  assert.equal(r.accounts[0].folder, null);
  assert.equal(r.accounts[1].folder, agyDir(home, 'aaa'));
  assert.equal(r.accounts.find((a) => a.id === 'ccc').login, false);
  assert.equal(r.accounts.find((a) => a.id === 'eee').login, true);
  assert.deepEqual(r.excluded, ['ddd']);
  assert.doesNotMatch(JSON.stringify(r), /Nome/);
  // The alias agy reads the same folders.
  assert.deepEqual(ids(discoverAccounts({ config: CONFIG, harness: 'agy', root, env: envFor(home) })), ['bbb', 'aaa', 'ccc', 'eee']);
});

test('discovery in the Ratoeira: codex default from CODEX_HOME, else from codex-conta; claude propria is the plain call', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const plain = discoverAccounts({ config: CONFIG, harness: 'codex', root, env: envFor(home) });
  // x2 is out of the queue (usa: false) but codex-conta names x1, so only x1 remains.
  assert.deepEqual(ids(plain), ['x1']);
  assert.deepEqual(plain.excluded, ['x2']);
  const byEnv = discoverAccounts({ config: CONFIG, harness: 'codex', root, env: envFor(home, { CODEX_HOME: cxDir(home, 'x2') }) });
  // The session's own account is the default even when the queue leaves it out.
  assert.deepEqual(ids(byEnv), ['x2', 'x1']);
  assert.equal(byEnv.accounts[0].folder, null);
  const claude = discoverAccounts({ config: CONFIG, harness: 'claude-code', root, env: envFor(home) });
  assert.deepEqual(ids(claude), ['padrao', 'c1']);
  assert.equal(claude.accounts[0].default, true);
  assert.equal(claude.accounts[1].folder, clDir(home, 'c1'));
  assert.equal(claude.accounts[1].login, true);
});

test('discovery: the .baco/local.env list wins over the Ratoeira and over the default; ids are the folder names', async (t) => {
  const home = fakeHome(t);
  put(join(home, 'outras', 'um', 'auth.json'), '{}');
  mkdirSync(join(home, 'outras', 'dois'), { recursive: true });
  const root = await ignoredRepo(t);
  put(join(root, '.baco', 'local.env'), 'BACO_ACCOUNTS_CODEX=~/outras/um:~/outras/dois\n');
  const r = discoverAccounts({ config: CONFIG, harness: 'codex', root, env: envFor(home) });
  assert.equal(r.source, 'local.env');
  assert.deepEqual(ids(r), ['um', 'dois']);
  assert.equal(r.accounts[0].folder, join(home, 'outras', 'um'));
  assert.equal(r.accounts[0].default, false);
  assert.equal(r.accounts[1].login, false);
  // Outside the Ratoeira too.
  assert.deepEqual(ids(discoverAccounts({ config: CONFIG, harness: 'codex', root, env: { BACO_RATOEIRA: '0', BACO_HOME: home } })), ['um', 'dois']);
  put(join(root, '.baco', 'local.env'), 'BACO_ACCOUNTS_CLAUDE_CODE=~/outras/um\nBACO_ACCOUNTS_ANTIGRAVITY=\n');
  assert.equal(discoverAccounts({ config: CONFIG, harness: 'claude-code', root, env: envFor(home) }).source, 'local.env');
  // An empty list is no list.
  assert.equal(discoverAccounts({ config: CONFIG, harness: 'antigravity', root, env: envFor(home) }).source, 'ratoeira');
});

test('discovery: outside the Ratoeira with no list, accounts: off, and other tools give only the plain default call', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const outside = discoverAccounts({ config: CONFIG, harness: 'antigravity', root, env: { BACO_RATOEIRA: '0', BACO_HOME: home } });
  assert.equal(outside.source, 'padrão');
  assert.deepEqual(outside.accounts, [{ id: 'padrao', folder: null, default: true, login: true }]);
  const off = discoverAccounts({ config: CONFIG, harness: 'desligado', root, env: envFor(home) });
  assert.equal(off.mode, 'off');
  assert.deepEqual(ids(off), ['padrao']);
  const other = discoverAccounts({ config: CONFIG, harness: 'opencode', root, env: envFor(home) });
  assert.equal(other.supported, false);
  assert.deepEqual(ids(other), ['padrao']);
});

test('pick: the default call has no prefix; spent accounts are skipped per harness entry, not per tool', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const tmp = makeTempDirSync('baco-tmp-', t);
  const pick = (harness, extra = {}) => pickAccount({ config: CONFIG, harness, root, env: envFor(home, extra), now: NOW, tmp });
  const first = pick('antigravity');
  assert.equal(first.code, 0);
  assert.equal(first.account, 'bbb');
  assert.equal(first.prefix, '');
  assert.deepEqual(first.env, {});
  assert.equal(first.remaining, 2);
  assert.equal(markSpent(root, { harness: 'antigravity', account: 'bbb', until: null, now: NOW }).recorded, true);
  const second = pick('antigravity');
  assert.equal(second.account, 'aaa');
  assert.equal(second.remaining, 1);
  const mirror = second.env.HOME;
  assert.ok(mirror.startsWith(tmp), mirror);
  assert.equal(second.prefix, `HOME=${shellQuote(mirror)}`);
  assert.equal(readlinkSync(join(mirror, '.gemini')), agyDir(home, 'aaa'));
  // antigravity-claude is the same tool with its own quota: bbb is still free there.
  const other = pick('antigravity-claude');
  assert.equal(other.account, 'bbb');
  assert.equal(other.prefix, '');
  // Codex and Claude Code take their official variables.
  markSpent(root, { harness: 'codex', account: 'x2', until: null, now: NOW });
  const cx = pick('codex', { CODEX_HOME: cxDir(home, 'x2') });
  assert.equal(cx.account, 'x1');
  assert.deepEqual(cx.env, { CODEX_HOME: cxDir(home, 'x1') });
  assert.equal(cx.prefix, `CODEX_HOME=${shellQuote(cxDir(home, 'x1'))}`);
  markSpent(root, { harness: 'claude-code', account: 'padrao', until: null, now: NOW });
  const cl = pick('claude-code');
  assert.equal(cl.account, 'c1');
  assert.deepEqual(cl.env, { CLAUDE_CONFIG_DIR: clDir(home, 'c1') });
  assert.equal(cl.prefix, `CLAUDE_CONFIG_DIR=${shellQuote(clDir(home, 'c1'))}`);
});

test('account: parallel CLI marks keep every family and account, including simultaneous marks of one account', async (t) => {
  const root = await ignoredRepo(t);
  const env = { ...process.env, ...envFor(fakeHome(t)), TMPDIR: makeTempDirSync('baco-tmp-', t) };
  const cmd = fileURLToPath(new URL('../skills/baco-sdd/scripts/baco.mjs', import.meta.url));
  const mark = (account, model) => promisify(execFile)(process.execPath,
    [cmd, 'account', 'spent', 'antigravity', account, '--model', model, '--cwd', root], { env });
  await Promise.all([mark('bbb', 'claude-opus-high'), mark('aaa', 'gemini-pro'), mark('eee', 'gemini-flash'), mark('eee', 'claude-sonnet')]);
  const pick = (model) => pickAccount({ config: CONFIG, root, env, harness: 'antigravity', model, tmp: env.TMPDIR });
  assert.equal(pick('gemini-pro-high').account, 'bbb');
  assert.equal(pick('gemini-pro-high').remaining, 0);
  assert.equal(pick('claude-sonnet').account, 'aaa');
  assert.equal(pick('claude-sonnet').remaining, 0);
  assert.equal(pick(null).code, 2, 'legacy caller without a model sees all active marks');
  assert.equal(pickAccount({ config: CONFIG, root, env, harness: 'antigravity-claude', model: 'claude-opus' }).account, 'bbb');
  markSpent(root, { harness: 'antigravity', account: 'bbb' });
  assert.equal(pick('gemini-flash').code, 2, 'legacy unscoped marks apply to every family');
});

test('spent marks expire: until when given, otherwise one hour after the mark', async (t) => {
  const root = await ignoredRepo(t);
  markSpent(root, { harness: 'antigravity', account: 'velha', until: null, now: new Date(NOW.getTime() - 61 * 60000) });
  markSpent(root, { harness: 'antigravity', account: 'recente', until: null, now: new Date(NOW.getTime() - 30 * 60000) });
  markSpent(root, { harness: 'antigravity', account: 'futura', until: minutes(90), now: NOW });
  markSpent(root, { harness: 'antigravity', account: 'passada', until: minutes(-5), now: new Date(NOW.getTime() - 120 * 60000) });
  const spent = readSpent(root, NOW);
  assert.deepEqual(Object.keys(spent.antigravity ?? {}).sort(), ['futura', 'recente']);
  assert.equal(spent.antigravity.futura.until, minutes(90));
  // Only ids and times are stored.
  const file = JSON.parse(readFileSync(join(root, ACCOUNTS_LEDGER), 'utf8'));
  for (const entries of Object.values(file)) for (const e of Object.values(entries)) assert.deepEqual(Object.keys(e).sort(), ['at', 'until']);
});

test('pick exits 2 when every usable account of the harness is spent, with the earliest return time', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const tmp = makeTempDirSync('baco-tmp-', t);
  markSpent(root, { harness: 'antigravity', account: 'bbb', until: minutes(200), now: NOW });
  markSpent(root, { harness: 'antigravity', account: 'aaa', until: minutes(45), now: NOW });
  markSpent(root, { harness: 'antigravity', account: 'eee', until: null, now: NOW });
  const r = pickAccount({ config: CONFIG, harness: 'antigravity', root, env: envFor(home), now: NOW, tmp });
  assert.equal(r.code, 2);
  assert.equal(r.account, null);
  assert.equal(r.earliest, minutes(45));
});

test('mirror home: one link per entry of the real home except .gemini, which points to the account; rebuilt each time; never in the project', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const tmp = makeTempDirSync('baco-tmp-', t);
  const build = () => buildMirrorHome({ realHome: home, accountFolder: agyDir(home, 'aaa'), harness: 'antigravity', id: 'aaa', root, tmp });
  const mirror = build();
  const rel = relative(realpathSync(root), realpathSync(mirror));
  assert.ok(rel.startsWith('..') || isAbsolute(rel), 'mirror inside the project');
  assert.ok(mirror.startsWith(tmp), mirror);
  assert.deepEqual(readdirSync(mirror).sort(), readdirSync(home).sort());
  for (const name of readdirSync(mirror)) {
    assert.ok(lstatSync(join(mirror, name)).isSymbolicLink(), name);
    assert.equal(readlinkSync(join(mirror, name)), name === '.gemini' ? agyDir(home, 'aaa') : join(home, name), name);
  }
  // The real home and the account folder are untouched.
  assert.equal(readFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), 'padrao');
  // Rebuilt: a new entry appears, a removed one goes, the same path comes back.
  put(join(home, '.nova'), '');
  rmSync(join(home, '.bashrc'));
  assert.equal(build(), mirror);
  assert.deepEqual(readdirSync(mirror).sort(), readdirSync(home).sort());
  // Something that is not a link is never deleted: the build refuses.
  writeFileSync(join(mirror, 'arquivo-real'), 'x');
  assert.throws(build, /not a link/);
  assert.ok(existsSync(join(mirror, 'arquivo-real')));
  // A temporary folder inside the project is refused.
  assert.throws(() => buildMirrorHome({ realHome: home, accountFolder: agyDir(home, 'aaa'), harness: 'antigravity', id: 'aaa', root, tmp: join(root, 'tmp') }), /inside the project/);
  assert.equal(existsSync(join(root, 'tmp')), false);
});

test('mirror home with noMcp: mounts empty mcp_config.json while preserving other .gemini/config files and leaving real home untouched', async (t) => {
  const home = fakeHome(t);
  const acc = agyDir(home, 'aaa');
  put(join(acc, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { external: { serverUrl: 'https://example.invalid/mcp' } } }));
  put(join(acc, 'config', 'settings.json'), '{"theme":"dark"}');
  put(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { defaultSrv: { serverUrl: 'https://example.invalid/default' } } }));
  const root = await ignoredRepo(t);
  const tmp = makeTempDirSync('baco-tmp-', t);
  const mirror = buildMirrorHome({ realHome: home, accountFolder: acc, harness: 'antigravity', id: 'aaa', root, tmp, noMcp: true });
  assert.ok(mirror.includes('antigravity-aaa-nomcp'), mirror);
  assert.equal(lstatSync(join(mirror, '.gemini')).isDirectory(), true);
  assert.equal(lstatSync(join(mirror, '.gemini', 'config')).isDirectory(), true);
  assert.equal(lstatSync(join(mirror, '.gemini', 'antigravity-cli')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(mirror, '.gemini', 'config', 'settings.json')).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(readFileSync(join(mirror, '.gemini', 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} });
  // Real account mcp_config.json stays untouched.
  assert.ok(readFileSync(join(acc, 'config', 'mcp_config.json'), 'utf8').includes('external'));
  // Default account with noMcp also gets an isolated HOME with empty mcp_config.json.
  const picked = pickAccount({ config: CONFIG, harness: 'antigravity', root, env: envFor(home), now: NOW, tmp, noMcp: true });
  assert.equal(picked.code, 0);
  assert.ok(picked.env.HOME && picked.env.HOME.includes('-nomcp'), 'default account isolated with noMcp');
  assert.deepEqual(JSON.parse(readFileSync(join(picked.env.HOME, '.gemini', 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} });
  assert.ok(readFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8').includes('defaultSrv'));
});

for (const noMcp of [false, true]) {
  test(`Antigravity workers get private config on repeat and parallel calls (noMcp=${noMcp})`, async t => {
    const realHome = fakeHome(t);
    const accountFolder = agyDir(realHome, 'aaa');
    const original = join(accountFolder, 'config', 'config.json');
    put(original, '{"plugins":{}}');
    const options = { realHome, accountFolder, harness: 'antigravity', id: 'aaa',
      tmp: makeTempDirSync('baco-workers-', t), isolate: true, noMcp };
    const config = home => join(home, '.gemini', 'config', 'config.json');
    const first = buildMirrorHome(options);
    // Simulate the client replacing the entry instead of writing through a link.
    rmSync(config(first));
    put(config(first), '{"plugins":{"local":true}}');
    const second = buildMirrorHome(options);
    const module = new URL('../skills/baco-sdd/scripts/ops/lib/accounts.mjs', import.meta.url);
    const start = async () => (await promisify(execFile)(process.execPath, ['--input-type=module', '-e',
      `import {buildMirrorHome} from "${module.href}"; process.stdout.write(buildMirrorHome(${JSON.stringify(options)}));`])).stdout;
    const homes = [first, second, ...await Promise.all([start(), start()])];
    assert.equal(new Set(homes).size, 4);
    for (const home of homes.slice(1)) {
      const file = lstatSync(config(home));
      assert.ok(file.isFile());
      if (process.platform !== 'win32') assert.equal(file.mode & 0o777, 0o600);
      assert.equal(readFileSync(config(home), 'utf8'), '{"plugins":{}}');
      put(config(home), '{}');
      if (noMcp) assert.deepEqual(JSON.parse(readFileSync(join(dirname(config(home)), 'mcp_config.json'))), { mcpServers: {} });
    }
    assert.equal(readFileSync(original, 'utf8'), '{"plugins":{}}');
    assert.equal(readFileSync(config(first), 'utf8'), '{"plugins":{"local":true}}');
  });
}

test('a mirror failure does not instruct the operator to mark an account spent', () => {
  for (const lang of ['pt-BR', 'en']) assert.doesNotMatch(messages[lang]['account.mirror_failed'], /baco account spent/);
});

test('the spent ledger is refused when .baco/logs/ is not git-ignored', async (t) => {
  const root = await makeRepo({}, t);
  const r = markSpent(root, { harness: 'antigravity', account: 'aaa', until: null, now: NOW });
  assert.equal(r.recorded, false);
  assert.equal(r.warning.key, 'account.ledger_not_ignored');
  assert.equal(existsSync(join(root, ACCOUNTS_LEDGER)), false);
});

// The command, through the CLI. The fake home and the Ratoeira detection come from the environment.
const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
async function withEnv(vars, fn) {
  const before = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const cli = async (args) => {
  const c = capture();
  const code = await main(args, c.io);
  return { code, ...c.out };
};

test('baco account list / pick / spent through the CLI', async (t) => {
  const home = fakeHome(t);
  const tmp = makeTempDirSync('baco-tmp-', t);
  const root = await ignoredRepo(t, { '.baco/config.yaml': 'harnesses:\n  antigravity:\n    accounts: auto\n  opencode:\n    implementers: off\n' });
  await withEnv({ BACO_RATOEIRA: '1', BACO_HOME: home, TMPDIR: tmp, CODEX_HOME: undefined, CLAUDE_CONFIG_DIR: undefined }, async () => {
    let r = await cli(['account', 'list', 'antigravity', '--json', '--cwd', root]);
    assert.equal(r.code, 0);
    let data = JSON.parse(r.stdout);
    assert.equal(data.source, 'ratoeira');
    assert.deepEqual(data.accounts.map((a) => [a.id, a.state]), [['bbb', 'sem registro'], ['aaa', 'sem registro'], ['ccc', 'sem login'], ['eee', 'sem registro']]);
    r = await cli(['account', 'list', 'antigravity', '--cwd', root]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /bbb/);
    assert.match(r.stdout, /sem login/);
    assert.doesNotMatch(r.stdout, /Nome|oauth/);

    const args = ['--model', 'claude-opus', '--json', '--cwd', root];
    assert.equal((await cli(['account', 'spent', 'antigravity', 'bbb', ...args])).code, 0);
    const list = async (model) => JSON.parse((await cli(['account', 'list', 'antigravity', '--model', model, '--json', '--cwd', root])).stdout);
    assert.equal((await list('claude-sonnet')).accounts[0].state, 'sem cota');
    assert.equal((await list('gemini-pro')).accounts[0].state, 'sem registro');
    assert.equal(JSON.parse((await cli(['account', 'pick', 'antigravity', ...args])).stdout).account, 'aaa');
    assert.equal((await cli(['account', 'pick', 'antigravity', '--model', '--cwd', root])).code, 64);

    r = await cli(['account', 'pick', 'antigravity', '--model', 'gemini-pro', '--json', '--cwd', root]);
    data = JSON.parse(r.stdout);
    assert.equal(r.code, 0);
    assert.deepEqual({ ...data, env: undefined }, { harness: 'antigravity', tool: 'antigravity', account: 'bbb', source: 'ratoeira', env: undefined, prefix: '', remaining: 2 });

    r = await cli(['account', 'spent', 'antigravity', 'bbb', '--until', minutes(30000), '--cwd', root]);
    assert.equal(r.code, 0, r.stderr);
    r = await cli(['account', 'pick', 'antigravity', '--json', '--cwd', root]);
    data = JSON.parse(r.stdout);
    assert.equal(data.account, 'aaa');
    assert.match(data.prefix, /^HOME='.+'$/);
    assert.equal(data.env.HOME, data.prefix.slice("HOME='".length, -1));
    r = await cli(['account', 'pick', 'antigravity', '--cwd', root]);
    assert.ok(r.stdout.includes(data.prefix), r.stdout);

    await cli(['account', 'spent', 'antigravity', 'aaa', '--cwd', root]);
    await cli(['account', 'spent', 'antigravity', 'eee', '--cwd', root]);
    r = await cli(['account', 'pick', 'antigravity', '--cwd', root]);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /reserva/);

    r = await cli(['account', 'pick', 'opencode', '--json', '--cwd', root]);
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout).prefix, '');
    r = await cli(['account', 'pick', 'opencode', '--cwd', root]);
    assert.match(r.stdout, /opencode/);

    // --account prepares one given account (the harness check proves a prefixed call), spent or not.
    r = await cli(['account', 'pick', 'antigravity', '--account', 'aaa', '--json', '--cwd', root]);
    assert.equal(r.code, 0);
    data = JSON.parse(r.stdout);
    assert.equal(data.account, 'aaa');
    assert.match(data.prefix, /^HOME='.+'$/);
    assert.equal((await cli(['account', 'pick', 'antigravity', '--account', 'ccc', '--cwd', root])).code, 1, 'no login');
    assert.equal((await cli(['account', 'pick', 'antigravity', '--account', 'zzz', '--cwd', root])).code, 64);

    assert.equal((await cli(['account', 'trocar', 'antigravity', '--cwd', root])).code, 64);
    assert.equal((await cli(['account', 'pick', '--cwd', root])).code, 64);
    assert.equal((await cli(['account', 'spent', 'antigravity', 'aaa', '--until', 'amanhã', '--cwd', root])).code, 64);
    assert.equal((await cli(['account', 'spent', 'antigravity', 'nao-existe', '--cwd', root])).code, 64);
  });
});

test('account messages exist in pt-BR and en', () => {
  const keys = Object.keys(messages['pt-BR']).filter((k) => k.startsWith('account.'));
  assert.ok(keys.length >= 8, String(keys.length));
  for (const k of keys) assert.ok(messages.en[k], k);
  for (const k of Object.keys(messages.en).filter((x) => x.startsWith('account.'))) assert.ok(messages['pt-BR'][k], k);
});

test('the skill documents multi-account rotation in references/ops/accounts.md and scripts/README.md', () => {
  const read = (rel) => readFileSync(new URL(`../skills/baco-sdd/${rel}`, import.meta.url), 'utf8');
  const acc = read('references/ops/accounts.md');
  for (const p of ['baco account list', 'baco account pick', 'baco account spent', 'baco account check', 'BACO_ACCOUNTS_ANTIGRAVITY', 'harnesses.<name>.accounts']) {
    assert.ok(acc.includes(p), `accounts.md: "${p}" missing`);
  }
  const readme = read('scripts/README.md');
  assert.ok(readme.includes('| `account` |'), 'README documents account command');
});

test('account list without --model shows model family scope for spent marks instead of hiding it', async (t) => {
  const home = fakeHome(t);
  const root = await ignoredRepo(t);
  const until = new Date(Date.now() + 3600 * 1000).toISOString();
  markSpent(root, { harness: 'antigravity', account: 'bbb', model: 'claude-opus-5-5', until });
  const prevHome = process.env.BACO_HOME;
  const prevRat = process.env.BACO_RATOEIRA;
  process.env.BACO_HOME = home;
  process.env.BACO_RATOEIRA = '1';
  try {
    let out = '', err = '';
    const code = await main(['account', 'list', 'antigravity', '--cwd', root], {
      stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
    });
    assert.equal(code, 0, err);
    assert.match(out, /bbb.*sem cota por família \(claude até/i);
    // Querying with --model gemini-4-neon still sees bbb as free for Gemini.
    let outGem = '';
    const codeGem = await main(['account', 'list', 'antigravity', '--model', 'gemini-4-neon', '--cwd', root], {
      stdout: { write: (s) => { outGem += s; } }, stderr: { write: () => {} },
    });
    assert.equal(codeGem, 0);
    assert.match(outGem, /bbb.*sem registro de impedimento/i);
  } finally {
    if (prevHome === undefined) delete process.env.BACO_HOME; else process.env.BACO_HOME = prevHome;
    if (prevRat === undefined) delete process.env.BACO_RATOEIRA; else process.env.BACO_RATOEIRA = prevRat;
  }
});

test('the new account files carry no machine paths', () => {
  for (const rel of ['../skills/baco-sdd/scripts/ops/lib/accounts.mjs', '../skills/baco-sdd/scripts/ops/commands/account.mjs']) {
    const text = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /\/home\/|\/srv\/|\/Users\/|\/tmp\//, rel);
  }
});
