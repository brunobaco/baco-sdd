// Reading the quota state of an account without spending it, where the AI tool offers a way
// (references/ambientes.md, "Verifying an account"):
//  - Antigravity: `antigravity usage --json` (help text: "Show account quota usage") prints an envelope
//    whose `command.data.groups[]` hold `buckets[]` with `window`, `remaining_fraction` (0 to 1) and
//    `reset_time` (ISO, or the text "undefined" when the bucket does not apply). One group per model family.
//  - Codex: no command. Every `token_count` event a call writes to its session file
//    (`<CODEX_HOME>/sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<session id>.jsonl`) carries `rate_limits`
//    with `primary` and `secondary` (`used_percent`, `window_minutes`, `resets_at` in epoch seconds).
//  - Claude Code: `claude auth status` tells only whether the login is valid; there is no quota command.
// Only fractions, times and model names leave this file: never an account name, e-mail or token.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { accountEnv, discoverAccounts, family, markSpent, readAccountState, recordAccountState, spentFor, verifiedFor } from './accounts.mjs';

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validDate = (s) => { const ms = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(ms) ? ms : null; };

// A bucket at zero blocks the model's family until its reset time (the latest of the empty ones).
function summarize(buckets, now) {
  let remaining = null;
  let blockedUntil = null;
  for (const b of buckets) {
    if (!Number.isFinite(b.remaining)) continue;
    remaining = remaining === null ? b.remaining : Math.min(remaining, b.remaining);
    if (b.remaining <= 0) {
      const end = b.resetsAt !== null && b.resetsAt > now.getTime() ? b.resetsAt : null;
      blockedUntil = end !== null && (blockedUntil === null || end > blockedUntil) ? end : blockedUntil;
      blockedUntil ??= -1; // blocked, reset time unknown
    }
  }
  return { remaining, blocked: blockedUntil !== null, until: blockedUntil !== null && blockedUntil > 0 ? new Date(blockedUntil).toISOString() : null };
}

// `antigravity usage --json` output -> the summary of the group that serves `model`, or null when the
// text is not that envelope or no group matches the model's family.
export function parseAntigravityUsage(text, model, now = new Date()) {
  let json;
  try { json = JSON.parse(text); } catch { return null; }
  const groups = json?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const scope = family(model);
  const pattern = scope === 'gemini' ? /gemini/i : scope === 'claude' || scope === 'openai' ? /claude|gpt/i : null;
  if (!pattern) return null;
  const group = groups.find((g) => isPlain(g) && pattern.test(String(g.name ?? '')) && Array.isArray(g.buckets));
  if (!group) return null;
  const buckets = group.buckets.filter(isPlain).map((b) => ({ remaining: typeof b.remaining_fraction === 'number' ? b.remaining_fraction : NaN, resetsAt: validDate(b.reset_time) }));
  const out = summarize(buckets, now);
  return out.remaining === null ? null : out;
}

// The last `rate_limits` of a Codex session file's text: remaining fraction of the tightest window, and
// the end of a window that is at 100 percent.
export function parseCodexRateLimits(text, now = new Date()) {
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue;
    let obj;
    try { obj = JSON.parse(lines[i]); } catch { continue; }
    const limits = obj?.payload?.rate_limits ?? obj?.rate_limits;
    if (!isPlain(limits)) continue;
    const buckets = [limits.primary, limits.secondary].filter(isPlain).filter((w) => typeof w.used_percent === 'number').map((w) => ({
      remaining: Math.max(0, 100 - w.used_percent) / 100,
      resetsAt: typeof w.resets_at === 'number' ? w.resets_at * 1000 : null,
    }));
    const out = summarize(buckets, now);
    if (out.remaining !== null) return out;
  }
  return null;
}

// The session file of a Codex call, looked up newest day first (a few days back at most).
export function findCodexSession(codexHome, session) {
  if (!codexHome || !/^[0-9a-f-]{36}$/i.test(String(session))) return null;
  const sub = (dir) => { try { return readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse(); } catch { return []; } };
  let days = 0;
  const base = join(codexHome, 'sessions');
  for (const y of sub(base)) for (const m of sub(join(base, y))) for (const d of sub(join(base, y, m))) {
    if (days++ >= 4) return null;
    const dir = join(base, y, m, d);
    try {
      const name = readdirSync(dir).find((n) => n.endsWith(`-${session}.jsonl`));
      if (name) return join(dir, name);
    } catch { /* gone meanwhile */ }
  }
  return null;
}

// Rate limits of a finished Codex call, read from the tail of its session file; null when not found.
export function codexRateLimitsOf(codexHome, session, now = new Date()) {
  const file = findCodexSession(codexHome, session);
  if (!file) return null;
  try {
    const size = statSync(file).size;
    const text = readFileSync(file, 'utf8');
    return parseCodexRateLimits(size > 400000 ? text.slice(-400000) : text, now);
  } catch { return null; }
}

// The default way to ask: the tool's own quota command, stdout or null when it fails or times out.
function defaultRun(bin, env, cwd) {
  const r = spawnSync(bin, ['usage', '--json'], { env, cwd, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 20 });
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null;
}

// Checks, without spending quota, the accounts of an entry that have a login, no mark in force and no
// fresh check (or all of them with `force`), for the model's family. A blocked group becomes a "sem
// cota" mark until its reset; a group with room becomes a check ("verificada"). `stopAtFirstOk` ends
// at the first account with room (the call will take it): fewer calls to the tool. Anything unreadable
// leaves the account as it was: the caller falls back to the behavior without this check.
export function checkAccounts({ config, harness, model, bin, root, env = process.env, now = new Date(), force = false, stopAtFirstOk = false, run = defaultRun, tmp }) {
  const found = discoverAccounts({ config, harness, root, env });
  const result = { supported: found.accountTool === 'antigravity' && Boolean(bin) && ['gemini', 'claude', 'openai'].includes(family(model)), checked: [] };
  if (!result.supported) return result;
  const spent = spentFor(root, { harness, model, now });
  const state = readAccountState(root);
  // Same order as pickAccount: those checked recently first, so a fresh check ends the loop at once.
  const open = found.accounts.filter((a) => a.login && !Object.hasOwn(spent, a.id));
  const fresh = (a) => verifiedFor(state, { harness, id: a.id, model, now }) !== null;
  for (const a of [...open.filter(fresh), ...open.filter((x) => !fresh(x))]) {
    if (fresh(a) && !force) {
      result.checked.push({ account: a.id, status: 'verified', cached: true });
      if (stopAtFirstOk) break;
      continue;
    }
    let text = null;
    try {
      text = run(bin, { ...env, ...accountEnv({ found, account: a, harness, root, env, tmp }) }, root ?? undefined);
    } catch { text = null; }
    const usage = text ? parseAntigravityUsage(text, model, now) : null;
    if (!usage) { result.checked.push({ account: a.id, status: 'unchecked' }); continue; }
    if (usage.blocked) {
      markSpent(root, { harness, account: a.id, model, until: usage.until, now });
      recordAccountState(root, { harness, account: a.id, model, now, cleared: true, attempt: false });
      result.checked.push({ account: a.id, status: 'spent', until: usage.until });
      continue;
    }
    recordAccountState(root, { harness, account: a.id, model, now, ok: true, remaining: usage.remaining, attempt: false });
    result.checked.push({ account: a.id, status: 'verified', remaining: usage.remaining });
    if (stopAtFirstOk) break;
  }
  return result;
}
