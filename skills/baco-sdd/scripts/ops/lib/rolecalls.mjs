import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { encodeProjectDir, measureUsage } from '../../extensions/cost/lib/usage.mjs';
import { citedDeliveries, deliveriesInPaths } from '../../extensions/cost/lib/stages.mjs';

// The role calls `baco harness-run` started, read back from its state files, so the cost measure
// can name the role of each conversation they opened. A `claude -p` or `codex exec` session has no
// role inside its transcript: without this, a role call of another tool counts as `avulsa` or `exec`
// (or, when that tool conducts, as the conductor itself). Only the role, the harness entry, the model
// the effort and which deliveries the call names (counts only) leave this module; ids, prompts and
// paths stay inside.

export const RUN_DIR = join('.baco', 'logs', 'harness-run');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Codex prints `session id: <uuid>` at the start of each call; Antigravity names the conversation in
// its JSON envelope or in a link.
export const SESSION_LINE = new RegExp(`session id:\\s*(${UUID})`, 'i');
export const AGY_SESSION = new RegExp(`"(?:conversationId|conversation_id|sessionId|session_id)"\\s*:\\s*"(${UUID})"|antigravity(?:%3A|:)(${UUID})`, 'i');
const EFFORT = { alto: 'high', medio: 'medium', baixo: 'low', high: 'high', medium: 'medium', low: 'low' };
const TOOLS = new Set(['claude-code', 'codex', 'antigravity']);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const readText = (file) => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
const validId = (v) => typeof v === 'string' && ID.test(v);
const all = (re, text) => [...text.matchAll(new RegExp(re.source, 'gi'))].map((m) => m[1] || m[2]).filter(Boolean);

// Every conversation one run opened: the ones its state names (the current one, Claude Code's
// `--session-id`, and the list `wait` keeps since 1.23.1) plus the ones its attempt files name, so the
// attempts before a resume or an account switch are found too, in runs recorded before that list.
export function runConversations(st, runFolder = null) {
  const ids = new Set([st.conversation, st.sessionId, ...(Array.isArray(st.conversations) ? st.conversations : [])].filter(validId));
  const folder = runFolder ?? (typeof st.dir === 'string' && validId(st.id) ? join(st.dir, st.id) : null);
  let names = [];
  try { names = folder ? readdirSync(folder) : []; } catch { names = []; }
  for (const name of names) {
    if (st.tool === 'codex' && name.endsWith('.log')) for (const id of all(SESSION_LINE, readText(join(folder, name)))) ids.add(id);
    if (st.tool === 'antigravity' && /\.(json|log)$/.test(name) && !name.endsWith('.exit.json')) {
      for (const id of all(AGY_SESSION, readText(join(folder, name)))) ids.add(id);
    }
  }
  return [...ids];
}

// `<tool>:<conversation>` -> { agent, harness, model, effort } for every run under `root`, plus the
// account folders those runs used (`CLAUDE_CONFIG_DIR` and `CODEX_HOME` of a non-default account),
// with the run folders of each, for the measure to read them too.
export function readRoleCalls(root) {
  const calls = new Map();
  const claudeHomes = new Map(); // config dir -> Set of run folders
  const codexHomes = new Set();
  const dir = join(root, RUN_DIR);
  let names = [];
  try { names = readdirSync(dir).filter((n) => /^[A-Za-z0-9._-]+\.json$/.test(n)).sort(); } catch { names = []; }
  for (const name of names) {
    let st;
    try { st = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { continue; }
    if (!st || typeof st !== 'object' || st.id !== name.slice(0, -5) || !TOOLS.has(st.tool) || typeof st.agent !== 'string' || !st.agent.trim()) continue;
    const role = {
      agent: st.agent.trim(), harness: typeof st.harness === 'string' ? st.harness : null,
      model: typeof st.model === 'string' ? st.model : null, effort: EFFORT[st.effort] ?? null,
      // The delivery of the call, or how often its answer and folder paths, and its prompt, name each one.
      ent: validId(st.ent ?? st.delivery) ? st.ent ?? st.delivery : null,
      cites: { paths: deliveriesInPaths([st.answer, st.folder]), prompt: citedDeliveries([st.prompt]) },
    };
    for (const id of runConversations(st, join(dir, st.id))) calls.set(`${st.tool}:${id}`, role);
    const env = st.accountEnv && typeof st.accountEnv === 'object' ? st.accountEnv : {};
    if (st.tool === 'claude-code' && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR) {
      if (!claudeHomes.has(env.CLAUDE_CONFIG_DIR)) claudeHomes.set(env.CLAUDE_CONFIG_DIR, new Set());
      if (typeof st.folder === 'string' && st.folder) claudeHomes.get(env.CLAUDE_CONFIG_DIR).add(st.folder);
    }
    if (st.tool === 'codex' && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME) codexHomes.add(env.CODEX_HOME);
  }
  return { calls, claudeHomes, codexHomes };
}

// The same folder reached by two paths (an account's `sessions` is often a link to the shared one) is read once.
export function uniqueDirs(dirs) {
  const seen = new Set();
  return dirs.filter((d) => {
    let key = d;
    try { key = realpathSync(d); } catch { return false; }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The Claude Code project folders and Codex session folders of the accounts the runs used.
export function accountSources({ claudeHomes, codexHomes }) {
  const claude = [];
  for (const [home, folders] of claudeHomes) for (const f of folders) claude.push(join(home, 'projects', encodeProjectDir(f)));
  const codex = [...codexHomes].map((h) => join(h, 'sessions'));
  return { claude: claude.filter((d) => existsSync(d)), codex: codex.filter((d) => existsSync(d)) };
}

const pad = (n) => String(n).padStart(2, '0');
// Codex files sessions by the local day it started; a call near midnight, or a machine in another
// zone, may land a day before or after the UTC one.
function codexDays(sessions, from, to) {
  const days = new Set();
  for (let t = from - 86400000; t <= to + 86400000; t += 6 * 3600000) {
    const d = new Date(t);
    days.add(join(sessions, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    days.add(join(sessions, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
  }
  return [...days].filter((d) => existsSync(d));
}

// The tokens one finished run of Claude Code or Codex spent (all its attempts, with their
// subagents), read from the tool's own transcripts: those tools print no usage on a call, so the
// cost row `wait` writes would stay empty. null when nothing is found (never a guess).
export function runTokens(st, env = process.env, until = Date.now()) {
  if (st.tool !== 'claude-code' && st.tool !== 'codex') return null;
  const ids = runConversations(st);
  if (!ids.length) return null;
  const accountEnv = st.accountEnv && typeof st.accountEnv === 'object' ? st.accountEnv : {};
  const home = env.HOME || homedir();
  const opts = { sessions: ids, since: null, until: null, roots: [], claudeDirs: [], codexDirs: [], conductorSessions: new Set() };
  if (st.tool === 'claude-code') {
    const config = accountEnv.CLAUDE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    const dir = typeof st.folder === 'string' ? join(config, 'projects', encodeProjectDir(st.folder)) : null;
    if (!dir || !existsSync(dir)) return null;
    opts.claudeDirs = [dir];
  } else {
    const codexHome = accountEnv.CODEX_HOME || env.CODEX_HOME || join(home, '.codex');
    const from = Date.parse(st.startedAt ?? '');
    opts.codexDirs = codexDays(join(codexHome, 'sessions'), Number.isFinite(from) ? from : until, until);
    if (!opts.codexDirs.length) return null;
  }
  try {
    const r = measureUsage(opts);
    return r.total.responses ? r.total.total : null;
  } catch { return null; }
}
