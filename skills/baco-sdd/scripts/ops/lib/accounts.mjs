// Accounts of the same AI tool for headless calls (`antigravity -p`, `codex exec`, `claude -p`): which
// accounts exist on this machine, which are out of quota for a harness entry, and the shell prefix
// that makes one call use a given account. Nothing here goes into a versioned file: the account
// folders are machine-specific and the spent marks live in the git-ignored `.baco/logs/contas.json`,
// with ids and times only (never folders, names, e-mails or tokens).
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { harnessAccounts, harnessTool } from '../../core/lib/config.mjs';
import { withLock } from '../../core/lib/local-lock.mjs';
import { mainCheckout } from '../../core/lib/git.mjs';
import { readLocalEnv } from '../../core/lib/localenv.mjs';
import { inRatoeira } from './ratoeira.mjs';

export const ACCOUNTS_LEDGER = '.baco/logs/contas.json';
// The id of the tool's own default account when nothing names it (a plain call, no prefix).
export const DEFAULT_ID = 'padrao';
// A spent mark with no known return time is tried again one hour after it was made.
export const RETRY_MS = 60 * 60 * 1000;

// Per covered tool: the Ratoeira's agent name, the `.baco/local.env` key of an explicit list, the
// login file inside an account folder and the official variable that points the tool at a folder.
// Antigravity has no such variable nor flag in `-p`: the call runs with HOME pointing at a mirror
// home whose `.gemini` is the account folder (buildMirrorHome).
const TOOLS = {
  antigravity: { agent: 'antigravity', key: 'BACO_ACCOUNTS_ANTIGRAVITY', login: ['antigravity-cli', 'antigravity-oauth-token'], variable: null },
  codex: { agent: 'codex', key: 'BACO_ACCOUNTS_CODEX', login: ['auth.json'], variable: 'CODEX_HOME' },
  'claude-code': { agent: 'claude', key: 'BACO_ACCOUNTS_CLAUDE_CODE', login: ['.credentials.json'], variable: 'CLAUDE_CONFIG_DIR' },
};
const ALIASES = { agy: 'antigravity', claude: 'claude-code' };
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// The covered tool a harness's `tool` stands for, or null (OpenCode and any other tool).
export function accountTool(tool) {
  if (typeof tool !== 'string') return null;
  const name = ALIASES[tool] ?? tool;
  return Object.hasOwn(TOOLS, name) ? name : null;
}

// Only inspect diagnostics from failed calls. A successful answer can discuss any of these errors.
const QUOTA = /quota|rate[ _-]?limit|resource[ _]exhausted|\b429\b|usage limit|limit reached|exhausted|too many requests|\bresets? in\b|(?:out of|insufficient|not enough|no remaining) credits?|credit balance is too low|credits? (?:are )?(?:depleted|exceeded|insufficient)/i;
const LOGIN = /\blog ?in\b|not logged in|unauthenticated|unauthori[sz]ed|\b401\b|invalid_grant|oauth (?:token|error)|sign ?in\b|authentication (?:failed|required)|invalid (?:api key|token)/i;
const INVALID = /invalid|unknown|unsupported|not supported|does not support|not (?:a )?valid|not found|not available|unavailable|does not exist|may not exist|not allowed|must be one of|unrecognized|unexpected argument|isn't supported/i;
// Claude Code names the limit in between ("You've hit your session limit", "You've reached your <model>
// limit for this week") or the credits. The limit of one call (context, output tokens, turns) is not quota.
const PLAN_LIMIT = /\b(?:hit|reached) your (?:(?!\S*(?:context|output|token|turn))\S+ ){0,4}limit\b|(?:['’]re|\bis|\bare) out of (?:extra )?usage\b|\bhit your spend cap\b/i;
export function classifyFailure(text) {
  if (typeof text !== 'string') return null;
  if (LOGIN.test(text)) return 'login';
  if (PLAN_LIMIT.test(text)) return 'quota';
  for (const line of text.split('\n').reverse()) {
    if (/issue with the selected model|invalid model selection|model \S+ is not recognized/i.test(line)) return 'model';
    if (!INVALID.test(line)) continue;
    if (/effort|reasoning[._ -]?level/i.test(line)) return 'effort';
    if (/model/i.test(line)) return 'model';
  }
  return QUOTA.test(text) ? 'quota' : null;
}
export const looksLikeQuota = (text) => classifyFailure(text) === 'quota';
export const looksLikeLoginError = (text) => classifyFailure(text) === 'login';

// A relative duration is unambiguous. Leave a local clock time or an unknown format to the
// one-hour default instead of assuming the CLI's time zone.
export function quotaUntil(text, now) {
  const match = /\bresets? in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:inutes?|ins?)?\s*)?(?:(\d+)\s*s(?:econds?|ecs?)?)?(?![a-z\d])/i.exec(text);
  if (!match) return null;
  const [, d, h, m, s] = match.map(Number);
  const seconds = (d || 0) * 86400 + (h || 0) * 3600 + (m || 0) * 60 + (s || 0);
  const end = new Date(now.getTime() + seconds * 1000);
  return seconds > 0 && Number.isFinite(end.getTime()) ? end.toISOString() : null;
}

// Different model families can share a harness entry. Keep unknown models on the entry's
// traditional quota, without storing arbitrary model names in the ledger.
export function family(model) {
  if (!model) return null;
  if (/gemini/i.test(model)) return 'gemini';
  if (/claude|opus|sonnet|haiku/i.test(model)) return 'claude';
  if (/codex|gpt/i.test(model)) return 'openai';
  return 'other';
}

// One shell word, single-quoted.
export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const modelOption = (model) => model ? ` --model ${shellQuote(model)}` : '';

// The real home: BACO_HOME (tests, or a machine where the accounts live under another folder) or the OS's.
const homeOf = (env) => env.BACO_HOME || homedir();
const realOrNull = (p) => { try { return realpathSync(p); } catch { return null; } };
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const insideOf = (parent, child) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

function hasLogin(tool, folder) {
  if (existsSync(join(folder, ...TOOLS[tool].login))) return true;
  // On macOS Claude Code keeps the token in the Keychain; its config file says who is logged in.
  if (tool === 'claude-code') {
    try { return Boolean(JSON.parse(readFileSync(join(folder, '.claude.json'), 'utf8'))?.oauthAccount); } catch { return false; }
  }
  return false;
}

// `pessoal:<id>` is the folder `<id>`, `org:<id>` the folder `org-<id>`; anything else (such as
// `propria`, the tool's own home) names no account folder.
function ratoeiraId(value) {
  const m = /^(pessoal|org):([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(String(value ?? '').trim());
  if (!m) return null;
  return m[1] === 'org' ? `org-${m[2]}` : m[2];
}

// The id of the account folder under `dir` that holds `path` (links resolved), or null.
function folderIdOf(dir, path) {
  const realDir = realOrNull(dir);
  const real = path ? realOrNull(path) : null;
  if (!realDir || !real || !insideOf(realDir, real) || realDir === real) return null;
  const id = relative(realDir, real).split(sep)[0];
  return SAFE_ID.test(id) ? id : null;
}

const readText = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };

// The Ratoeira's accounts of a tool: the default one first (what a plain call uses), then the other
// ids of `contas.tsv` in that file's order, minus the ones the person kept out of the account queue
// (`usa: false` in `fila-contas.json`). Only the first column of `contas.tsv` is read: the others may
// hold names. Read only: no Ratoeira file is ever written. Null when the tool has no account list.
function ratoeiraAccounts(tool, env, home) {
  const spec = TOOLS[tool];
  const base = join(home, '.config', 'ratoeira');
  const dir = join(base, `${spec.agent}-contas`);
  const tsv = readText(join(dir, 'contas.tsv'));
  if (tsv === null) return null;
  const listed = [];
  for (const line of tsv.split('\n')) {
    const id = line.split('\t')[0].trim();
    if (SAFE_ID.test(id) && !listed.includes(id)) listed.push(id);
  }
  // The default account: the session's own variable when it points into the account folders, the
  // folder the Antigravity login file links to, then the one-line `<agent>-conta` file.
  let defaultId = spec.variable && env[spec.variable] ? folderIdOf(dir, env[spec.variable]) : null;
  if (!defaultId && tool === 'antigravity') defaultId = folderIdOf(dir, join(home, '.gemini', ...spec.login));
  if (!defaultId) defaultId = ratoeiraId(readText(join(base, `${spec.agent}-conta`)));
  const out = new Set();
  try {
    const queue = JSON.parse(readText(join(base, 'fila-contas.json')) ?? 'null');
    for (const e of Array.isArray(queue?.ordem) ? queue.ordem : []) {
      if (!isPlain(e) || e.usa !== false || typeof e.id !== 'string') continue;
      const bar = e.id.indexOf('|');
      if (bar === -1 || e.id.slice(0, bar) !== spec.agent) continue;
      const id = ratoeiraId(e.id.slice(bar + 1));
      if (id) out.add(id);
    }
  } catch { /* no queue, or one that cannot be read: nothing is left out */ }
  const accounts = [{ id: defaultId ?? DEFAULT_ID, folder: null, default: true, login: true }];
  const excluded = [];
  for (const id of listed) {
    if (id === defaultId) continue;
    if (out.has(id)) { excluded.push(id); continue; }
    const folder = join(dir, id);
    accounts.push({ id, folder, default: false, login: hasLogin(tool, folder) });
  }
  return { accounts, excluded };
}

// The explicit list of `.baco/local.env`: account folders separated by `:`, `~` expanded, relative
// paths taken from the project root. The id of each is its folder name.
function listedAccounts(tool, root, home) {
  if (!root) return null;
  const value = readLocalEnv(root).vars[TOOLS[tool].key];
  if (typeof value !== 'string' || !value.trim()) return null;
  const accounts = [];
  for (const raw of value.split(':')) {
    const p = raw.trim();
    if (!p) continue;
    const folder = resolve(root, p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);
    const first = basename(folder) || 'conta';
    let id = first;
    for (let n = 2; accounts.some((a) => a.id === id); n++) id = `${first}-${n}`;
    accounts.push({ id, folder, default: false, login: hasLogin(tool, folder) });
  }
  return accounts.length ? { accounts, excluded: [] } : null;
}

// The accounts a harness entry may rotate through, in order. `source`: `local.env` (explicit list),
// `ratoeira` (the host's account folders) or `padrão` (only the tool's default account: no list,
// `accounts: off`, or a tool that is not covered).
export function discoverAccounts({ config, harness, root = null, env = process.env }) {
  const tool = harnessTool(config, harness);
  const covered = accountTool(tool);
  const mode = harnessAccounts(config, harness);
  const home = homeOf(env);
  const head = { harness, tool, accountTool: covered, supported: covered !== null, mode };
  const single = { source: 'padrão', accounts: [{ id: DEFAULT_ID, folder: null, default: true, login: true }], excluded: [] };
  if (!covered || mode === 'off') return { ...head, ...single };
  const listed = listedAccounts(covered, root, home);
  if (listed) return { ...head, source: 'local.env', ...listed };
  if (inRatoeira(env)) {
    const found = ratoeiraAccounts(covered, env, home);
    if (found) return { ...head, source: 'ratoeira', ...found };
  }
  return { ...head, ...single };
}

// When a spent mark ends: its `until`, or one hour after it was made.
export function spentEnds(entry) {
  const until = entry?.until ? Date.parse(entry.until) : NaN;
  if (Number.isFinite(until)) return until;
  const at = Date.parse(entry?.at);
  return Number.isFinite(at) ? at + RETRY_MS : 0;
}

const ledgerRoot = (root) => mainCheckout(root) ?? root;

// The marks still in force, by harness entry then account id: { [harness]: { [id]: { until, at } } }.
export function readSpent(root, now = new Date()) {
  if (!root) return {};
  return readLedger(ledgerRoot(root), now);
}

function readLedger(main, now) {
  let all = {};
  try { all = JSON.parse(readFileSync(join(main, ACCOUNTS_LEDGER), 'utf8')); } catch { return {}; }
  const out = Object.create(null);
  if (!isPlain(all)) return out;
  for (const [harness, entries] of Object.entries(all)) {
    if (!isPlain(entries)) continue;
    for (const [id, e] of Object.entries(entries)) {
      if (isPlain(e) && spentEnds(e) > now.getTime()) (out[harness] ??= Object.create(null))[id] = { until: e.until ?? null, at: e.at };
    }
  }
  return out;
}

// With no model a legacy caller sees the union. Login errors and unscoped marks affect all
// families in this profile. Overlapping marks expire only when the last one ends.
export function spentFor(root, { harness, model, now }) {
  const group = family(model);
  const spent = Object.create(null);
  for (const [key, accounts] of Object.entries(readSpent(root, now))) {
    const [entry, scope] = key.split(':');
    if (entry !== harness || (scope && group && scope !== group && scope !== 'login')) continue;
    for (const [id, mark] of Object.entries(accounts)) {
      const current = spent[id];
      spent[id] = { ...(spentEnds(current) > spentEnds(mark) ? current : mark), login: scope === 'login' || Boolean(current?.login) };
    }
  }
  return spent;
}

// Per-account spent marks broken down by scope (`claude`, `gemini`, `openai`, `login`, or `*` for unscoped).
export function spentByFamily(root, { harness, now }) {
  const byId = Object.create(null);
  for (const [key, accounts] of Object.entries(readSpent(root, now))) {
    const [entry, scope] = key.split(':');
    if (entry !== harness) continue;
    const fam = scope || '*';
    for (const [id, mark] of Object.entries(accounts)) {
      const rec = byId[id] ??= { login: false, unscoped: null, families: [] };
      const until = new Date(spentEnds(mark)).toISOString();
      if (fam === 'login') rec.login = true;
      else if (fam === '*') rec.unscoped = until;
      else rec.families.push({ family: fam, until });
    }
  }
  for (const rec of Object.values(byId)) rec.families.sort((a, b) => a.family.localeCompare(b.family));
  return byId;
}


// Marks an account of a harness entry as out of quota until `until` (ISO) or, when unknown (null),
// for one hour. Written in the main checkout; refused, with a warning, when git does not ignore
// the file. Expired marks are dropped on the way.
export function markSpent(root, { harness, account, model = null, login = false, until = null, now = new Date() }) {
  if (!root) return { recorded: false, file: null, warning: null };
  const main = ledgerRoot(root);
  const file = join(main, ACCOUNTS_LEDGER);
  // `git check-ignore -q`: 0 = ignored, 1 = not ignored, anything else = cannot tell.
  const ignored = spawnSync('git', ['check-ignore', '-q', ACCOUNTS_LEDGER], { cwd: main, stdio: 'ignore' }).status;
  if (ignored !== 0) return { recorded: false, file, warning: { key: 'account.ledger_not_ignored', params: { path: '.baco/logs/' } } };
  const group = login ? 'login' : family(model);
  const key = group ? `${harness}:${group}` : harness;
  try {
    mkdirSync(dirname(file), { recursive: true });
    return withLock(`${file}.lock`, () => {
      const kept = readLedger(main, now);
      const entries = kept[key] ??= Object.create(null);
      const old = entries[account];
      if (!old?.until || (until && Date.parse(until) > spentEnds(old))) entries[account] = { until, at: now.toISOString() };
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(kept, null, 2)}\n`);
      renameSync(temp, file);
      return { recorded: true, file, warning: null };
    });
  } catch (e) {
    return { recorded: false, file, warning: { key: 'account.ledger_failed', params: { code: e.code ?? 'error' } } };
  }
}

// ---- verification and counters (1.22) ----
// `.baco/logs/contas-estado.json`, next to the spent marks and never mixed into them (an older BACO
// reading `contas.json` must see the file it always saw): per harness entry and account id, the last
// check per model family (`verified`) and the counters of attempts. Ids, model names and numbers only.
export const STATE_FILE = '.baco/logs/contas-estado.json';
// A check is trusted for this long; after it, the account is "sem registro" again.
export const VERIFIED_MS = 30 * 60 * 1000;

function readStateFile(main) {
  try {
    const all = JSON.parse(readFileSync(join(main, STATE_FILE), 'utf8'));
    return isPlain(all) ? all : {};
  } catch { return {}; }
}

export const readAccountState = (root) => (root ? readStateFile(ledgerRoot(root)) : {});

// The check of `id` still in force for the model's family (the newest of all families without a
// model): `{ at, model, remaining }` or null.
export function verifiedFor(state, { harness, id, model = null, now = new Date() }) {
  const verified = state?.[harness]?.[id]?.verified;
  if (!isPlain(verified)) return null;
  const scope = family(model);
  let best = null;
  for (const [key, v] of Object.entries(verified)) {
    if (scope && key !== scope) continue;
    const at = isPlain(v) ? Date.parse(v.at) : NaN;
    if (!Number.isFinite(at) || at > now.getTime() + 60000 || now.getTime() - at > VERIFIED_MS) continue;
    if (!best || at > Date.parse(best.at)) best = { at: v.at, model: typeof v.model === 'string' ? v.model : null, remaining: Number.isFinite(v.remaining) ? v.remaining : null };
  }
  return best;
}

export function countersOf(state, harness, id) {
  const c = state?.[harness]?.[id];
  const n = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  return { attempts: n(c?.attempts), failed: n(c?.failed), lostSeconds: n(c?.lostSeconds) };
}

// One attempt of a call: `ok` stamps the check (with `remaining`, a fraction, when the tool said how
// much is left); `failed` counts it and its `seconds` as lost; `cleared` drops the check of the model's
// family (a quota or login failure proved it wrong). Written only where git ignores the logs.
export function recordAccountState(root, { harness, account, model = null, now = new Date(), ok = false, failed = false, cleared = false, seconds = 0, remaining = null, attempt = true }) {
  if (!root || !account) return { recorded: false };
  const main = ledgerRoot(root);
  const file = join(main, STATE_FILE);
  if (spawnSync('git', ['check-ignore', '-q', STATE_FILE], { cwd: main, stdio: 'ignore' }).status !== 0) return { recorded: false };
  try {
    mkdirSync(dirname(file), { recursive: true });
    return withLock(`${file}.lock`, () => {
      const all = readStateFile(main);
      const entry = (isPlain(all[harness]) ? all[harness] : (all[harness] = {}));
      const acc = (isPlain(entry[account]) ? entry[account] : (entry[account] = {}));
      const scope = family(model) ?? '*';
      acc.verified = isPlain(acc.verified) ? acc.verified : {};
      if (attempt) acc.attempts = (Number.isFinite(acc.attempts) ? acc.attempts : 0) + 1;
      if (failed) {
        acc.failed = (Number.isFinite(acc.failed) ? acc.failed : 0) + 1;
        acc.lostSeconds = (Number.isFinite(acc.lostSeconds) ? acc.lostSeconds : 0) + Math.max(0, Math.round(seconds));
      }
      if (cleared) delete acc.verified[scope];
      if (ok) acc.verified[scope] = { at: now.toISOString(), model: model ?? null, ...(Number.isFinite(remaining) ? { remaining: Math.round(remaining * 1000) / 1000 } : {}) };
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(all, null, 2)}\n`);
      renameSync(temp, file);
      return { recorded: true };
    });
  } catch { return { recorded: false }; }
}

const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');

// A folder of this user (created 0700 when missing); a link or someone else's folder is refused.
function ownedDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
    throw new Error(`${path} is not a folder of this user`);
  }
}

// The path with its nearest existing parent resolved through links (the rest kept as written).
function resolvedPath(p) {
  let cur = resolve(p);
  const rest = [];
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) break;
    rest.unshift(basename(cur));
    cur = up;
  }
  return join(realOrNull(cur) ?? cur, ...rest);
}

// The home an Antigravity call runs with to use another account: `<tmp>/baco-accounts-<uid>/
// <harness>-<id>/home`, with one link per top-level entry of the real home (dotfiles included)
// except `.gemini`, and `.gemini` linked to the account folder. Rebuilt on every call; only links
// are made or removed, nothing is followed or copied, and anything in it that is not a link stops
// the build. It lives in the system's temporary folder: never inside the project (a link to the
// whole home there would be walked by file trees, and that is refused) nor under `~/.cache` (the
// mirror's own `.cache` link would make a loop).
function syncSymlinks(dir, wanted, keep = new Set()) {
  const present = readdirSync(dir);
  for (const name of present) {
    if (keep.has(name)) continue;
    if (!lstatSync(join(dir, name)).isSymbolicLink()) throw new Error(`${join(dir, name)} is not a link; the mirror home was left as it is`);
  }
  const rest = new Map(wanted);
  for (const name of present) {
    if (keep.has(name)) continue;
    if (readlinkSync(join(dir, name)) === rest.get(name)) rest.delete(name);
    else unlinkSync(join(dir, name));
  }
  for (const [name, target] of rest) symlinkSync(target, join(dir, name));
}

export function buildMirrorHome({ realHome, accountFolder, harness, id, root = null, tmp = tmpdir(), noMcp = false, isolate = false }) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  const base = join(tmp, `baco-accounts-${uid}`);
  const identity = createHash('sha256').update(resolve(accountFolder)).digest('hex').slice(0, 16);
  const dir = join(base, `${safeName(harness)}-${safeName(id)}${noMcp ? '-nomcp' : ''}${isolate ? '-workers-' + identity : ''}`);
  const home = join(dir, 'home');
  if (root) {
    const project = realOrNull(root) ?? resolve(root);
    if (insideOf(project, resolvedPath(home)) || insideOf(resolve(root), resolve(home))) {
      throw new Error(`the mirror home ${home} would be inside the project`);
    }
  }
  ownedDir(base);
  ownedDir(dir);
  ownedDir(home);
  return withLock(join(dir, 'mirror.lock'), () => {
    const wantedHome = new Map(readdirSync(realHome).map((name) => [name, join(realHome, name)]));
    if (!noMcp && !isolate) {
      wantedHome.set('.gemini', accountFolder);
      syncSymlinks(home, wantedHome);
      return home;
    }
    wantedHome.delete('.gemini');
    const geminiDir = join(home, '.gemini');
    if (existsSync(geminiDir) && lstatSync(geminiDir).isSymbolicLink()) unlinkSync(geminiDir);
    ownedDir(geminiDir);
    syncSymlinks(home, wantedHome, new Set(['.gemini']));

    const realAccount = realOrNull(accountFolder) ?? accountFolder;
    const wantedGemini = new Map();
    if (existsSync(realAccount)) {
      for (const name of readdirSync(realAccount)) {
        if (name === 'config' || (isolate && name === 'antigravity-cli')) continue;
        wantedGemini.set(name, realOrNull(join(realAccount, name)) ?? join(realAccount, name));
      }
    }
    const cfgDir = join(geminiDir, 'config');
    if (existsSync(cfgDir) && lstatSync(cfgDir).isSymbolicLink()) unlinkSync(cfgDir);
    ownedDir(cfgDir);
    syncSymlinks(geminiDir, wantedGemini, new Set(isolate ? ['config', 'antigravity-cli'] : ['config']));
    if (isolate) {
      // Share the installed client, credentials and policies, never its history or summary database.
      const cli = join(geminiDir, 'antigravity-cli');
      ownedDir(cli);
      for (const name of ['antigravity-oauth-token', 'bin', 'builtin', 'settings.json', 'installation_id', 'plugin_data', 'mcp']) {
        const src = join(realAccount, 'antigravity-cli', name);
        const dest = join(cli, name);
        if (existsSync(src) && !existsSync(dest)) symlinkSync(src, dest);
      }
    }

    const realCfg = realOrNull(join(realAccount, 'config'));
    const wantedCfg = new Map();
    if (realCfg && existsSync(realCfg)) {
      for (const name of readdirSync(realCfg)) {
        if (noMcp && name === 'mcp_config.json') continue;
        wantedCfg.set(name, join(realCfg, name));
      }
    }
    if (!noMcp) {
      syncSymlinks(cfgDir, wantedCfg);
      return home;
    }
    const mcpFile = join(cfgDir, 'mcp_config.json');
    if (existsSync(mcpFile) && lstatSync(mcpFile).isSymbolicLink()) unlinkSync(mcpFile);
    syncSymlinks(cfgDir, wantedCfg, new Set(['mcp_config.json']));
    const tmpMcp = `${mcpFile}.${process.pid}.tmp`;
    writeFileSync(tmpMcp, '{"mcpServers":{}}\n', { mode: 0o600 });
    renameSync(tmpMcp, mcpFile);
    return home;
  });
}

// The environment a call of `account` needs: `{}` for the default account, the tool's account variable,
// or (Antigravity) a HOME that is the mirror home of the account. With `noMcp`, Antigravity always gets
// an isolated mirror HOME with an empty `mcp_config.json`, even for the default account.
export function accountEnv({ found, account, harness, root = null, env = process.env, tmp = tmpdir(), noMcp = false, isolate = false }) {
  if (found.accountTool === 'antigravity' && (noMcp || isolate)) {
    const realHome = homeOf(env);
    const folder = account.folder ?? join(realHome, '.gemini');
    return { HOME: buildMirrorHome({ realHome, accountFolder: folder, harness, id: account.id, root, tmp, noMcp, isolate }) };
  }
  if (account.default) return {};
  return found.accountTool === 'antigravity'
    ? { HOME: buildMirrorHome({ realHome: homeOf(env), accountFolder: account.folder, harness, id: account.id, root, tmp }) }
    : { [TOOLS[found.accountTool].variable]: account.folder };
}

// The first account of the harness entry that has a login and is not spent, with the environment
// and the shell prefix of its call (empty for the default account). Order: accounts checked in the
// last 30 minutes for the model's family, then the others in their usual order (an account marked
// without quota is never offered before its mark ends). code 2 when none is left, with
// the earliest time one comes back. With `only`, that one account (spent or not; the harness check
// uses it to prove a prefixed call): code 64 when it is not in the list, 1 when it has no login.
export function pickAccount({ config, harness, model = null, root = null, env = process.env, now = new Date(), tmp = tmpdir(), only = null, tried = [], noMcp = false, isolate = false }) {
  const found = discoverAccounts({ config, harness, root, env });
  const spent = spentFor(root, { harness, model, now });
  const state = readAccountState(root);
  const noLogin = found.accounts.filter((a) => !a.login || spent[a.id]?.login).map((a) => a.id);
  const head = { harness, tool: found.tool, source: found.source, found, noLogin };
  const isVerified = (a) => verifiedFor(state, { harness, id: a.id, model, now }) !== null;
  const open = found.accounts.filter((a) => a.login && !Object.hasOwn(spent, a.id) && !tried.includes(a.id));
  const usable = [...open.filter(isVerified), ...open.filter((a) => !isVerified(a))];
  let chosen = usable[0];
  if (only !== null) {
    chosen = found.accounts.find((a) => a.id === only);
    if (!chosen || !chosen.login) return { code: chosen ? 1 : 64, ...head, account: null, env: {}, prefix: '', remaining: usable.length, earliest: null };
  } else if (!usable.length) {
    const ends = found.accounts.filter((a) => a.login && spent[a.id]).map((a) => spentEnds(spent[a.id])).sort((a, b) => a - b);
    return { code: 2, ...head, account: null, env: {}, prefix: '', remaining: 0, earliest: ends.length ? new Date(ends[0]).toISOString() : null };
  }
  const callEnv = accountEnv({ found, account: chosen, harness, root, env, tmp, noMcp, isolate });
  const prefix = Object.entries(callEnv).map(([k, v]) => `${k}=${shellQuote(v)}`).join(' ');
  const remaining = usable.filter((a) => a.id !== chosen.id).length;
  return { code: 0, ...head, account: chosen.id, env: callEnv, prefix, remaining, earliest: null, verified: isVerified(chosen) };
}
