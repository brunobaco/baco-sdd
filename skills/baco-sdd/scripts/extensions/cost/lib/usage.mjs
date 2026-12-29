import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountTool } from '../../../ops/lib/accounts.mjs';
import { harnessTool } from '../../../core/lib/config.mjs';
import { summarizeConductor } from './conductor-types.mjs';
import { citeText, separateStages } from './stages.mjs';

// Real token usage read from the session transcripts of the AI tools, never from what an agent
// says it spent. Only numbers, model names and agent types leave this module: no message text,
// no session id, no path from inside a transcript.
//
// Claude Code keeps one JSONL per conversation in ~/.claude/projects/<encoded cwd>/<session>.jsonl
// (the conductor) and the transcripts of its subagents in <session>/subagents/agent-*.jsonl, with
// the agent type in agent-*.meta.json. One API response can be written on several lines (one per
// content block) with the same message id, its usage sometimes updated from one line to the next
// (output_tokens growing while it streams): it is counted once, by message id, with the largest
// value of each number among its lines (they only grow, so this is the final usage, in any order).
// Codex keeps ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl: `token_usage_record` lines carry a
// response id (counted once each, the same way); older files only have `token_count` events, whose
// `last_token_usage` is one response, repeated when the running total did not move. A file can mix
// both (a session started on an older version and continued on a newer one): its `token_count`
// events count up to the first record, and from there only the records do, since each newer
// response writes both. The last counted `token_count` before that first record is the record's
// own response, and is dropped, only when it has the same usage and no new turn (`turn_context`,
// a user message, a task start) lies between them: equal numbers alone are not the same response.

//
// Tools that print their usage only at the end of a non-interactive call (Antigravity CLI,
// `--output-format json`) are measured from the ledger `baco harness-answer` keeps in the project:
// `.baco/logs/uso-ferramentas.jsonl`, one line per call with the conversation's running total
// (that tool reports usage since the conversation began). Each call counts what it added to the
// largest earlier total of its conversation; a line written twice adds nothing.
// OpenCode keeps every message in its own SQLite file (`$XDG_DATA_HOME/opencode/opencode.db`),
// each assistant message with its tokens, model, working folder and time; it is read with
// node:sqlite, read-only.

export const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
export const codexSessionsDir = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
export const antigravityDataDir = () => process.env.ANTIGRAVITY_APP_DATA_DIR
  || join(process.env.AGY_GEMINI_DIR || join(homedir(), '.gemini'), 'antigravity-cli');
export const opencodeDbPath = () => join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode', 'opencode.db');
export const TOOL_LEDGER = join('.baco', 'logs', 'uso-ferramentas.jsonl');

// Claude Code names the project folder after the working directory, every character other than a
// letter or a digit replaced by a hyphen.
export const encodeProjectDir = (path) => path.replace(/[^A-Za-z0-9]/g, '-');

const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const blank = () => ({ responses: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 });
const inWindow = (ts, since, until) => {
  const t = Date.parse(ts ?? '');
  if (Number.isNaN(t)) return since === null && until === null;
  return (since === null || t >= since) && (until === null || t <= until);
};
// A file last written before the window starts holds nothing inside it.
const staleFile = (path, since) => since !== null && statSync(path).mtimeMs < since;

function readLines(path, onBad) {
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { onBad(); }
  }
  return out;
}

function listJsonl(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listJsonl(p));
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// The agent type and effort of a Claude Code subagent, from `agent-*.meta.json`.
function agentMetaOf(jsonlPath) {
  const meta = jsonlPath.replace(/\.jsonl$/, '.meta.json');
  if (!existsSync(meta)) return {};
  try {
    const m = JSON.parse(readFileSync(meta, 'utf8'));
    return { type: text(m.agentType), effort: text(m.effort) };
  } catch { return {}; }
}

// Collects responses (one per key; a repeated key keeps the largest value of each number) and
// sums them into rows keyed by harness, model and who ('condutor' or the agent type).
const NUMBERS = ['input', 'cacheRead', 'cacheWrite', 'output', 'context'];
//
// Conductor sessions are also tracked one by one (`session`: a private key, never printed): how many
// responses the conversation has in all and how many fall inside the window. When a conversation
// hands off to a new one both overlap for a few minutes, so a session OWNS the window when at least
// half of its responses are inside it (when none does, the one with the most responses inside).
// Tokens of every session in the window are real spend and are all summed; only the largest context
// of the stage (and of the conductor rows) comes from the owning sessions.
const OWNS_WINDOW = 0.5;
function makeLedger() {
  const responses = [];
  const byKey = new Map();
  const sessions = new Map(); // session key -> { harness, who, all: Set, inside: Set }
  // What `cost measure ENT-NNN` needs to tell the stages apart (lib/stages.mjs). Keys stay private.
  const conversations = new Map(); // conversation key -> { kind, role }
  const notes = new Map(); // conversation key -> cited texts not carried by a response
  return {
    conversations, notes,
    conversation(key, kind, role = null) { conversations.set(key, { kind, role }); },
    note(key, texts) { notes.set(key, [...(notes.get(key) ?? []), ...texts]); },
    // Takes the responses of those conversations out of the ledger and returns them.
    drop(keys) {
      const out = [];
      let kept = 0;
      // In place and without spreading: a long period holds more responses than a call takes.
      for (const e of responses) if (keys.has(e.conv)) out.push(e); else responses[kept++] = e;
      responses.length = kept;
      return out;
    },
    // Every response of a conductor session, inside the window or not (before the window filter).
    seen(session, harness, who, respKey, inside) {
      if (!sessions.has(session)) sessions.set(session, { harness, who, all: new Set(), inside: new Set() });
      const s = sessions.get(session);
      s.all.add(respKey);
      if (inside) s.inside.add(respKey);
    },
    all: () => responses,
    add(entry) {
      const prev = entry.key ? byKey.get(entry.key) : undefined;
      if (prev) {
        for (const f of NUMBERS) prev[f] = Math.max(prev[f], entry[f]);
        // A response written on several lines carries its tool calls on different ones.
        for (const c of entry.calls ?? []) if (!prev.calls.some((x) => x.id === c.id && c.id !== undefined)) prev.calls.push(c);
        prev.effort ??= entry.effort ?? null;
        return;
      }
      const e = { calls: [], effort: null, ...entry };
      if (e.key) byKey.set(e.key, e);
      responses.push(e);
    },
    // The conductor sessions that have responses in the window, in order of their first one there,
    // with the private key of each: [{ key, harness, who, label, responses, totalResponses, share, owner, total, maxContext, firstAt, lastAt }].
    sessionList() {
      const list = [];
      for (const [key, s] of sessions) {
        const mine = responses.filter((e) => e.session === key);
        if (!s.inside.size || !mine.length) continue;
        const times = mine.map((e) => e.at).filter((x) => x !== null).sort((a, b) => a - b);
        list.push({
          key, harness: s.harness, who: s.who, responses: s.inside.size, totalResponses: s.all.size,
          share: Math.round((s.inside.size / s.all.size) * 1000) / 1000,
          total: mine.reduce((a, e) => a + e.input + e.cacheRead + e.cacheWrite + e.output, 0),
          maxContext: mine.reduce((m, e) => Math.max(m, e.context), 0),
          firstAt: times.length ? new Date(times[0]).toISOString() : null,
          lastAt: times.length ? new Date(times.at(-1)).toISOString() : null,
          _first: times.length ? times[0] : Infinity,
        });
      }
      list.sort((a, b) => a._first - b._first);
      const counters = {};
      for (const s of list) {
        s.owner = s.share >= OWNS_WINDOW;
        s.label = `${s.who}-${(counters[s.who] = (counters[s.who] ?? 0) + 1)}`;
        delete s._first;
      }
      const main = list.filter((s) => s.who === 'condutor');
      if (main.length && !main.some((s) => s.owner)) {
        main.reduce((best, s) => (s.responses > best.responses ? s : best)).owner = true;
      }
      return list;
    },
    rows(ownerKeys = new Set()) {
      const rows = new Map();
      for (const { harness, model, who, input, cacheRead, cacheWrite, output, context, session } of responses) {
        const id = JSON.stringify([harness, model, who]);
        if (!rows.has(id)) rows.set(id, { harness, model, who, ...blank(), maxContext: who === 'condutor' ? 0 : null });
        const r = rows.get(id);
        r.responses++;
        r.input += input; r.cacheRead += cacheRead; r.cacheWrite += cacheWrite; r.output += output;
        r.total += input + cacheRead + cacheWrite + output;
        if (r.maxContext !== null && ownerKeys.has(session)) r.maxContext = Math.max(r.maxContext, context);
      }
      return [...rows.values()];
    },
  };
}

// `main`: { session, who } for a conversation's own file ('condutor', or 'avulsa' when Claude Code
// is not the conductor's harness); null for a subagent transcript, whose `who` is its agent type, and
// for a role call of `baco harness-run`, whose `who` is its role and `effort` the run's.
// `conv` is the conversation the tokens belong to (`side`: of a subagent it opened). The effort is
// the line's (the one that applied), else the run's, else the subagent's (`metaEffort`); older
// transcripts have none.
function readClaudeFile(path, who, main, ledger, opts, stats, { conv, side = false, effort = null, metaEffort = null }) {
  let line = 0;
  for (const o of readLines(path, () => stats.skippedLines++)) {
    line++;
    if (o?.type !== 'assistant') continue;
    const m = o.message;
    const u = m?.usage;
    if (!u || !m.model || m.model === '<synthetic>') continue;
    const inside = inWindow(o.timestamp, opts.since, opts.until);
    // Older versions wrote subagent turns into the conductor's file, marked as a side chain.
    const sidechain = main && o.isSidechain;
    const id = m.id ?? o.requestId ?? o.uuid;
    if (main && !sidechain) ledger.seen(main.session, 'claude-code', who, id ?? `linha-${line}`, inside);
    if (!inside) continue;
    const input = n(u.input_tokens), cacheRead = n(u.cache_read_input_tokens), cacheWrite = n(u.cache_creation_input_tokens);
    const whoHere = sidechain ? (o.attributionAgent || 'subagente') : who;
    const at = Date.parse(o.timestamp ?? '');
    const calls = (Array.isArray(m.content) ? m.content : []).filter((b) => b?.type === 'tool_use').map((b) => ({
      id: b.id, name: b.name, command: typeof b.input?.command === 'string' ? b.input.command : undefined,
      paths: [b.input?.file_path, b.input?.path, b.input?.notebook_path].filter((p) => typeof p === 'string'),
    }));
    ledger.add({
      key: id ? `claude:${id}` : null, calls, effort: text(o.effort) ?? text(o.perTurnEffort) ?? effort ?? metaEffort,
      conv, side: side || Boolean(sidechain),
      harness: 'claude-code', model: m.model, who: whoHere,
      session: main && !sidechain ? main.session : null, at: Number.isNaN(at) ? null : at,
      input, cacheRead, cacheWrite, output: n(u.output_tokens), context: input + cacheRead + cacheWrite,
    });
  }
}

function isStateConductor(opts, harness, id) {
  if (opts.stateConductorSessions?.has(`${harness}:${id}`)) return true;
  if (opts.stateConductorIds?.has(id) && (!opts.stateConductorSessions || opts.stateConductorSessions.size === 0)) return true;
  return false;
}

function mainRole(opts, harness, id) {
  if (opts.conductorSessions) return opts.conductorSessions.has(`${harness}:${id}`) ? 'condutor' : 'avulsa';
  if (isStateConductor(opts, harness, id)) return 'condutor';
  return opts.conductorHarness === harness ? 'condutor' : 'avulsa';
}

// The role of a conversation `baco harness-run` opened (`opts.roleCalls`: `<tool>:<id>` -> { agent,
// effort }), or null. A conversation named by --conductor-session or delivery state stays the conductor.
function roleCall(opts, key, stats = null) {
  if (opts.conductorSessions?.has(key) || opts.stateConductorSessions?.has(key)) return null;
  const role = opts.roleCalls?.get(key) ?? null;
  if (role && stats) stats.roleCalls.add(key);
  return role;
}

function readClaude(dirs, ledger, opts, stats) {
  for (const dir of dirs) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        const id = e.name.slice(0, -'.jsonl'.length);
        if (opts.recorded.has(`claude-code:${id}`)) continue;
        if (opts.sessions && !opts.sessions.includes(id)) continue;
        const openState = opts.stateConductorWindowOpen && isStateConductor(opts, 'claude-code', id);
        if (!openState && staleFile(p, opts.since)) continue;
        stats.claudeConductor++;
        const conv = `claude-code:${id}`;
        const role = roleCall(opts, conv, stats);
        const fileOpts = openState ? { ...opts, since: null } : opts;
        ledger.conversation(conv, role ? 'run' : 'main', role);
        if (role) { readClaudeFile(p, role.agent, null, ledger, fileOpts, stats, { conv, effort: role.effort ?? null }); continue; }
        const who = mainRole(opts, 'claude-code', id);
        readClaudeFile(p, who, { session: conv }, ledger, fileOpts, stats, { conv });
      } else if (e.isDirectory() && existsSync(join(p, 'subagents'))) {
        if (opts.sessions && !opts.sessions.includes(e.name)) continue;
        const openState = opts.stateConductorWindowOpen && isStateConductor(opts, 'claude-code', e.name);
        const fileOpts = openState ? { ...opts, since: null } : opts;
        for (const f of listJsonl(join(p, 'subagents'))) {
          if (!openState && staleFile(f, opts.since)) continue;
          stats.claudeSubagents++;
          const meta = agentMetaOf(f);
          readClaudeFile(f, meta.type ?? 'subagente', null, ledger, fileOpts, stats, { conv: `claude-code:${e.name}`, side: true, metaEffort: meta.effort });
        }
      }
    }
  }
}

// A Windows path (drive letter or UNC) is compared with either separator and without case, as
// Windows does; a POSIX path as it is. Both on directory boundaries: /repo2 is not inside /repo.
const isWindowsPath = (p) => /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
const comparable = (p) => (isWindowsPath(p) ? p.replace(/\\/g, '/').toLowerCase() : p).replace(/(.)\/+$/, '$1');
export function insideRoot(cwd, root) {
  if (typeof cwd !== 'string' || typeof root !== 'string' || !cwd || !root) return false;
  if (isWindowsPath(cwd) !== isWindowsPath(root)) return false;
  const c = comparable(cwd), r = comparable(root);
  return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`);
}
const inside = (cwd, roots) => roots.some((r) => insideRoot(cwd, r));

// Who a Codex session is: `codex exec` runs are roles the conductor started; Codex's own
// subagents (source { subagent: ... }) are subagents; any other session is a conductor.
function codexWho(source) {
  if (source === 'exec') return 'exec';
  if (source && typeof source === 'object' && source.subagent) {
    const s = source.subagent;
    const role = s.thread_spawn?.agent_role;
    if (typeof role === 'string' && role.trim()) return role.trim();
    return typeof s === 'string' ? s : (typeof s?.other === 'string' ? s.other : 'subagente');
  }
  return 'condutor';
}

function codexUsage(u) {
  const inputAll = n(u?.input_tokens), cacheRead = Math.min(n(u?.cached_input_tokens), inputAll), cacheWrite = n(u?.cache_write_input_tokens);
  // Codex counts cached tokens inside input_tokens; the row keeps them apart, like Claude Code.
  return { input: inputAll - cacheRead, cacheRead, cacheWrite, output: n(u?.output_tokens), context: inputAll + cacheWrite };
}

const isTokenCount = (o) => o?.type === 'event_msg' && o.payload?.type === 'token_count' && Boolean(o.payload.info);
const isNewTurn = (o) => o?.type === 'turn_context' || (o?.type === 'event_msg' && ['user_message', 'task_started'].includes(o.payload?.type));
const sameUsage = (a, b) => {
  const x = codexUsage(a), y = codexUsage(b);
  return NUMBERS.every((f) => x[f] === y[f]);
};

// Read only the session header when building the parent index. Prompts and tool results
// can be large, especially when --session names a single thread in a shared history.
function codexHeader(path) {
  const fd = openSync(path, 'r');
  try {
    const chunks = [];
    for (;;) {
      const buf = Buffer.allocUnsafe(16384);
      const bytes = readSync(fd, buf, 0, buf.length, null);
      if (!bytes) break;
      const end = buf.subarray(0, bytes).indexOf(10);
      chunks.push(buf.subarray(0, end < 0 ? bytes : end));
      if (end >= 0) break;
    }
    const first = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (first.type === 'session_meta') return first.payload ?? {};
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  } finally { closeSync(fd); }
  // Older or partially written files may start with a different record.
  return readLines(path, () => {}).find((o) => o?.type === 'session_meta')?.payload ?? {};
}

function codexThreads(dirs, opts) {
  const files = [];
  const children = new Map();
  const parents = new Map();
  const selected = new Set(opts.sessions);
  for (const path of dirs.flatMap(listJsonl)) {
    const meta = codexHeader(path);
    // Children share session_id with the root. Only id identifies the current thread.
    const id = meta.id ?? basename(path, '.jsonl');
    const sub = meta.source?.subagent;
    const parent = sub && (sub.thread_spawn?.parent_thread_id ?? meta.parent_thread_id);
    if (parent) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
      parents.set(id, parent);
    }
    // A role call or state-recorded conductor session belongs to this delivery wherever it ran.
    if (!opts.sessions && (
      inside(meta.cwd, opts.roots) ||
      opts.roleCalls?.has(`codex:${id}`) ||
      isStateConductor(opts, 'codex', id)
    )) selected.add(id);
    files.push({ path, id, source: meta.source, model: meta.model });
  }
  // Set iteration visits newly added descendants and terminates even on cycles.
  for (const id of selected) for (const child of children.get(id) ?? []) selected.add(child);
  return { selected, parents, files: files.filter((f) => selected.has(f.id)) };
}

// The role of the nearest ancestor thread that is a role call, for a Codex subagent with no role of its own.
function inheritedRole(id, parents, opts) {
  const visited = new Set([id]);
  for (let cur = parents.get(id); cur && !visited.has(cur); cur = parents.get(cur)) {
    visited.add(cur);
    const role = roleCall(opts, `codex:${cur}`);
    if (role) return role;
  }
  return null;
}

function readCodex(files, ledger, opts, stats, parents = new Map()) {
  const ids = new Set();
  for (const { path, id, source, model: initialModel } of files) {
    if (opts.recorded.has(`codex:${id}`)) continue;
    const session = `codex:${id}`;
    const own = roleCall(opts, session);
    let conv = session;
    if (!own) {
      const visited = new Set([id]);
      for (let cur = parents.get(id); cur && !visited.has(cur); cur = parents.get(cur)) { visited.add(cur); conv = `codex:${cur}`; }
    }
    const rootId = conv.slice('codex:'.length);
    const openState = opts.stateConductorWindowOpen && (isStateConductor(opts, 'codex', id) || isStateConductor(opts, 'codex', rootId));
    if (!openState && staleFile(path, opts.since)) continue;
    const lines = readLines(path, () => stats.skippedLines++);
    ids.add(id);
    stats.codexSessions = ids.size;
    let who = codexWho(source);
    // A role call `baco harness-run` started (`codex exec`, or the subagent it spawned with no role
    // of its own) counts as that role.
    const role = roleCall(opts, `codex:${id}`, stats) ?? (who === 'subagente' ? inheritedRole(id, parents, opts) : null);
    // A Codex session that is no role of the conductor counts as the conductor only when Codex is
    // the conductor's harness (or recorded in state); otherwise it is someone else's work ('avulsa').
    if (role) who = role.agent;
    else if (who === 'condutor' || (source === 'exec' && (opts.conductorSessions?.has(`codex:${id}`) || isStateConductor(opts, 'codex', id)))) {
      who = mainRole(opts, 'codex', id);
    }
    const tracked = who === 'condutor' || who === 'avulsa';
    const side = conv !== session;
    if (!side && (own || !source?.subagent)) ledger.conversation(conv, own ? 'run' : source === 'exec' ? 'loose' : 'main', own);
    // token_count events count only before the first record, once per move of the running total.
    let firstRecord = lines.findIndex((o) => o?.type === 'token_usage_record');
    if (firstRecord === -1) firstRecord = lines.length;
    const legacy = [];
    let lastTotal = null;
    for (let i = 0; i < firstRecord; i++) {
      if (!isTokenCount(lines[i])) continue;
      const total = lines[i].payload.info.total_token_usage?.total_tokens;
      if (total !== undefined && total === lastTotal) continue; // the same response reported again
      lastTotal = total;
      legacy.push(i);
    }
    // The last of them is the first record's own response only with the same usage and no new turn
    // in between; equal numbers across a turn are two responses.
    const counted = new Set(legacy);
    const last = legacy[legacy.length - 1];
    if (last !== undefined && firstRecord < lines.length
      && sameUsage(lines[last].payload.info.last_token_usage, lines[firstRecord].payload?.usage)
      && !lines.slice(last + 1, firstRecord).some(isNewTurn)) counted.delete(last);
    let model = initialModel ?? 'desconhecido';
    let effort = null;
    let pending = []; // the calls written since the last counted response belong to the next one
    for (const [i, o] of lines.entries()) {
      if (o?.type === 'turn_context') {
        const p = o.payload ?? {};
        if (p.model) model = p.model;
        const e = p.effort ?? p.reasoning_effort ?? p.collaboration_mode?.settings?.reasoning_effort;
        if (typeof e === 'string' && e) effort = e;
        if (p.model) continue;
      }
      if (o?.type === 'response_item') { const c = codexCall(o.payload); if (c) pending.push(c); continue; }
      let u = null, key = null;
      if (o?.type === 'token_usage_record') {
        u = o.payload?.usage;
        key = o.payload?.response_id ? `codex:${o.payload.response_id}` : null;
      } else if (counted.has(i)) {
        u = o.payload.info.last_token_usage;
      }
      if (!u) continue;
      const mine = pending;
      pending = [];
      // A copied rollout may have a different file name. Legacy events lack a response id.
      key ??= `${session}:line:${i}`;
      const inside = inWindow(o.timestamp, openState ? null : opts.since, opts.until);
      if (tracked) ledger.seen(session, 'codex', who, key, inside);
      if (!inside) continue;
      const at = Date.parse(o.timestamp ?? '');
      ledger.add({ key, conv, side, calls: mine, effort: effort ?? role?.effort ?? null, harness: 'codex', model: o.payload?.model ?? model, who, session: tracked ? session : null, at: Number.isNaN(at) ? null : at, ...codexUsage(u) });
    }
  }
}

// A Codex `response_item` that is a tool call, as the call shape of conductor-types.mjs; null for
// any other item (messages, reasoning, outputs).
const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
const shellText = (c) => (Array.isArray(c) ? (['-lc', '-c'].includes(c[1]) ? c.slice(2).join(' ') : c.join(' ')) : typeof c === 'string' ? c : undefined);
function codexCall(p) {
  if (!p || typeof p !== 'object') return null;
  if (p.type === 'local_shell_call') return { id: p.call_id, name: 'shell', command: shellText(p.action?.command) };
  if (p.type === 'custom_tool_call') {
    const paths = [...String(p.input ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
    // `exec` runs commands from a script: the script is what says what it worked on.
    return { id: p.call_id, name: p.name, paths, cite: String(p.input ?? '') };
  }
  if (p.type !== 'function_call') return null;
  const args = typeof p.arguments === 'string' ? parseJson(p.arguments) ?? {} : p.arguments ?? {};
  const call = { id: p.call_id, name: p.name, command: shellText(args.cmd ?? args.command) };
  if (p.name === 'write_stdin') call.waitOnly = !args.chars;
  if (p.name === 'apply_patch') call.paths = [...String(args.input ?? args.patch ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
  return call;
}

// The ledger of `baco harness-answer`. `who` is the role the conductor named (`--agent`), else 'exec'.
// Match by tool rather than profile. Old custom profiles with no configuration left came
// from Antigravity, the only tool harness-answer wrote to the ledger.
function readToolLedger(file, ledger, opts, stats, codexIds) {
  const calls = new Map();
  for (const o of readLines(file, () => stats.skippedLines++)) {
    if (!o || typeof o.harness !== 'string' || !o.harness || typeof o.conversation !== 'string' || !o.conversation
      || !['input', 'output', 'thinking', 'cacheRead'].some((k) => Number.isFinite(o[k]))) { stats.skippedLines++; continue; }
    const tool = accountTool(o.tool ?? harnessTool(opts.config ?? {}, o.harness)) ?? 'antigravity';
    const k = `${tool}:${o.conversation}`;
    opts.recorded.add(k);
    const run = roleCall(opts, k);
    if (run) ledger.conversation(k, 'run', run);
    if (opts.sessions && !(tool === 'codex' ? codexIds.has(o.conversation) : opts.sessions.includes(o.conversation))) continue;
    if (!calls.has(k)) calls.set(k, []);
    // Antigravity 1.5.25 reports thinking as a subset of output. Its transcript
    // and CLI agree on output_tokens. Keep separate counts on older envelopes
    // where the published total or the thinking count rules out this breakdown.
    const included = tool === 'antigravity' && o.total === n(o.input) + n(o.output)
      && n(o.thinking) <= n(o.output);
    calls.get(k).push(included ? { ...o, thinking: 0 } : o);
  }
  const f = (o, k) => n(o[k]);
  for (const list of calls.values()) {
    list.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
    const before = { input: 0, output: 0, thinking: 0, cacheRead: 0 };
    let last = null;
    for (const o of list) {
      const same = last && last.at === o.at && Object.keys(before).every((k) => f(last, k) === f(o, k));
      last = o;
      if (same) continue; // the same call written twice
      stats.toolCalls++;
      const added = {};
      for (const k of Object.keys(before)) { added[k] = Math.max(0, f(o, k) - before[k]); before[k] = Math.max(before[k], f(o, k)); }
      if (!inWindow(o.at, opts.since, opts.until)) continue;
      const at = Date.parse(o.at ?? '');
      ledger.add({
        key: null, conv: `${accountTool(o.tool ?? harnessTool(opts.config ?? {}, o.harness)) ?? 'antigravity'}:${o.conversation}`, harness: o.harness, model: typeof o.model === 'string' && o.model ? o.model : 'desconhecido',
        who: typeof o.agent === 'string' && o.agent ? o.agent : 'exec', session: null, at: Number.isNaN(at) ? null : at,
        effort: typeof (o.effort ?? o.reasoning_effort) === 'string' ? (o.effort ?? o.reasoning_effort) : null,
        input: added.input, cacheRead: added.cacheRead, cacheWrite: 0, output: added.output + added.thinking,
        context: added.input + added.cacheRead,
      });
    }
  }
}

function uriToPath(uri) {
  if (typeof uri !== 'string' || !uri) return null;
  if (!uri.startsWith('file://')) return uri;
  try { return fileURLToPath(uri); } catch { return decodeURIComponent(uri.replace(/^file:\/\//, '')); }
}

function antigravityTranscriptPath(dir, id) {
  const logs = join(dir, 'brain', id, '.system_generated', 'logs');
  const compact = join(logs, 'transcript.jsonl');
  if (existsSync(compact)) return compact;
  const full = join(logs, 'transcript_full.jsonl');
  return existsSync(full) ? full : null;
}

// The command and paths of an Antigravity tool call; the file content it writes is left out.
const AGY_CITED = ['CommandLine', 'command', 'Path', 'TargetFile', 'AbsolutePath', 'file_path', 'SearchPath', 'DirectoryPath'];
const agyCite = (args, extra = []) => [...AGY_CITED.map((k) => args?.[k]), ...extra].filter((v) => typeof v === 'string').join('\n');

// The tool calls a transcript line carries: a tool step, or those a planner response names.
function antigravityCalls(o, line) {
  if (o?.source !== 'MODEL' || typeof o.type !== 'string') return [];
  if (o.type !== 'PLANNER_RESPONSE') {
    const a = o.args ?? o.arguments ?? o.tool_call?.args ?? {};
    return [{
      id: `step-${o.step_index ?? line}`, name: o.type.toLowerCase(),
      command: [o.command, o.command_line, a.CommandLine, a.command].find((x) => typeof x === 'string'),
      paths: [o.path, o.file_path, a.TargetFile, a.AbsolutePath, a.file_path].filter((p) => typeof p === 'string'),
      cite: agyCite(a, [o.command, o.command_line, o.path, o.file_path]),
    }];
  }
  return (Array.isArray(o.tool_calls) ? o.tool_calls : []).map((c, i) => ({
    id: `call-${o.step_index ?? line}-${i}`, name: String(c?.name ?? ''),
    command: [c?.args?.CommandLine, c?.args?.command].find((x) => typeof x === 'string'),
    paths: [c?.args?.TargetFile, c?.args?.AbsolutePath, c?.args?.file_path].filter((p) => typeof p === 'string'),
    cite: agyCite(c?.args),
  }));
}

// The cited texts of a transcript whose tokens come from the ledger of `harness-answer`.
function antigravityCites(file, opts) {
  return readLines(file, () => {})
    .filter((o) => inWindow(o?.created_at, opts.since, opts.until))
    .flatMap((o) => antigravityCalls(o).map(citeText));
}

function readAntigravityFile(file, id, who, tracked, ledger, opts, stats, conv = `antigravity:${id}`) {
  let line = 0;
  let calls = []; // the tool steps after a planner response belong to it, until the next one
  for (const o of readLines(file, () => stats.skippedLines++)) {
    line++;
    if (o?.type !== 'PLANNER_RESPONSE' || o.source !== 'MODEL') { calls.push(...antigravityCalls(o, line)); continue; }
    calls = antigravityCalls(o, line);
    if (!Number.isFinite(o.input_tokens) && !Number.isFinite(o.cache_read_tokens) && !Number.isFinite(o.output_tokens)) continue;
    const insideWin = inWindow(o.created_at, opts.since, opts.until);
    const respKey = Number.isInteger(o.step_index) ? `antigravity:${id}:${o.step_index}` : null;
    if (tracked) ledger.seen(`antigravity:${id}`, 'antigravity', who, respKey ?? `linha-${line}`, insideWin);
    if (!insideWin) continue;
    const input = n(o.input_tokens), cacheRead = n(o.cache_read_tokens), output = n(o.output_tokens) + n(o.thinking_tokens);
    const at = Date.parse(o.created_at ?? '');
    ledger.add({
      key: respKey, calls, conv, side: conv !== `antigravity:${id}`, harness: 'antigravity', model: typeof o.model === 'string' && o.model ? o.model : 'desconhecido',
      who, session: tracked ? `antigravity:${id}` : null, at: Number.isNaN(at) ? null : at,
      input, cacheRead, cacheWrite: 0, output, context: input + cacheRead,
    });
  }
}

function inheritedAgyRole(conv, byId, opts) {
  const visited = new Set([conv.id]);
  for (let cur = byId.get(conv.parent); cur && !visited.has(cur.id); cur = cur.parent ? byId.get(cur.parent) : null) {
    visited.add(cur.id);
    const role = roleCall(opts, `antigravity:${cur.id}`);
    if (role) return role;
  }
  return null;
}

// Antigravity CLI keeps conversation metadata (workspace, agent name, parent id) in
// conversation_summaries.db and per-step token usage in brain/<id>/.system_generated/logs/transcript.jsonl.
// Conversations already recorded in uso-ferramentas.jsonl by `baco harness-answer` are skipped here.
function readAntigravity(dir, ledger, opts, stats) {
  const dbFile = join(dir, 'conversation_summaries.db');
  if (!existsSync(dbFile)) {
    const directIds = opts.sessions ?? (opts.stateConductorIds ? [...opts.stateConductorIds] : null);
    if (!directIds?.length) return;
    for (const id of directIds) {
      if (opts.recorded.has(`antigravity:${id}`)) continue;
      if (!opts.sessions && !isStateConductor(opts, 'antigravity', id)) continue;
      const file = antigravityTranscriptPath(dir, id);
      const openState = opts.stateConductorWindowOpen && isStateConductor(opts, 'antigravity', id);
      if (!file || (!openState && staleFile(file, opts.since))) continue;
      stats.antigravitySessions++;
      const role = roleCall(opts, `antigravity:${id}`, stats);
      const fileOpts = openState ? { ...opts, since: null } : opts;
      if (role) readAntigravityFile(file, id, role.agent, false, ledger, fileOpts, stats);
      else readAntigravityFile(file, id, mainRole(opts, 'antigravity', id), true, ledger, fileOpts, stats);
    }
    return;
  }
  const mod = sqlite();
  if (!mod) { stats.antigravityUnreadable = true; return; }
  let db;
  try { db = new mod.DatabaseSync(dbFile, { readOnly: true }); } catch { stats.antigravityUnreadable = true; return; }
  let rows;
  try {
    rows = db.prepare('SELECT conversation_id, workspace_uris, agent_name, parent_conversation_id FROM conversation_summaries').all();
  } catch { stats.antigravityUnreadable = true; return; } finally { db.close(); }

  const byId = new Map();
  for (const r of rows) {
    let paths = [];
    try {
      const parsed = JSON.parse(r.workspace_uris || '[]');
      if (Array.isArray(parsed)) paths = parsed.map(uriToPath).filter(Boolean);
    } catch { /* empty */ }
    byId.set(r.conversation_id, {
      id: r.conversation_id,
      paths,
      agent: typeof r.agent_name === 'string' ? r.agent_name.trim() : '',
      parent: typeof r.parent_conversation_id === 'string' ? r.parent_conversation_id.trim() : '',
    });
  }

  const belongs = (conv) => {
    const visited = new Set();
    let cur = conv;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (opts.sessions) {
        if (opts.sessions.includes(cur.id)) return true;
      } else if (cur.paths.some((p) => inside(p, opts.roots)) || isStateConductor(opts, 'antigravity', cur.id)) {
        return true;
      }
      cur = cur.parent ? byId.get(cur.parent) : null;
    }
    return false;
  };

  const rootOf = (conv) => {
    const visited = new Set();
    let cur = conv;
    while (cur.parent && byId.has(cur.parent) && !visited.has(cur.id)) { visited.add(cur.id); cur = byId.get(cur.parent); }
    return cur.id;
  };

  for (const conv of byId.values()) {
    if (!belongs(conv)) continue;
    const key = `antigravity:${conv.id}`;
    if (opts.recorded.has(key)) {
      // Its tokens came from the ledger; the transcript still says what it worked on.
      const transcript = opts.delivery ? antigravityTranscriptPath(dir, conv.id) : null;
      if (transcript) {
        if (!ledger.conversations.has(key)) ledger.conversation(key, 'loose');
        ledger.note(key, antigravityCites(transcript, opts));
      }
      continue;
    }
    const file = antigravityTranscriptPath(dir, conv.id);
    const rootId = rootOf(conv);
    const openState = opts.stateConductorWindowOpen && (isStateConductor(opts, 'antigravity', conv.id) || isStateConductor(opts, 'antigravity', rootId));
    if (!file || (!openState && staleFile(file, opts.since))) continue;
    const fileOpts = openState ? { ...opts, since: null } : opts;
    // A conversation `baco harness-run` opened that harness-answer did not record (the call died
    // before its envelope) is its role, never the conductor; an unnamed subagent of it follows it.
    const role = roleCall(opts, `antigravity:${conv.id}`, stats);
    if (conv.parent) {
      stats.antigravitySubagents++;
      readAntigravityFile(file, conv.id, conv.agent || inheritedAgyRole(conv, byId, opts)?.agent || 'subagente', false, ledger, fileOpts, stats, `antigravity:${rootId}`);
    } else if (role) {
      stats.antigravitySessions++;
      ledger.conversation(key, 'run', role);
      readAntigravityFile(file, conv.id, role.agent, false, ledger, fileOpts, stats);
    } else {
      stats.antigravitySessions++;
      const who = mainRole(opts, 'antigravity', conv.id);
      ledger.conversation(key, 'main');
      readAntigravityFile(file, conv.id, who, true, ledger, fileOpts, stats);
    }
  }
}

// node:sqlite exists from Node 22.5 and prints an experimental warning when loaded: the warning is
// kept off the command's output. Null when this Node has no node:sqlite.
function sqlite() {
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  try { return process.getBuiltinModule?.('node:sqlite') ?? null; } catch { return null; } finally { process.emitWarning = emit; }
}

// The command and paths of the tool parts of each OpenCode message; empty when this file has none.
function openCodeCalls(db) {
  const calls = new Map();
  let parts = [];
  try { parts = db.prepare('SELECT id, message_id, data FROM part').all(); } catch { return calls; }
  for (const p of parts) {
    const d = parseJson(p.data);
    if (d?.type !== 'tool') continue;
    const input = d.state?.input ?? {};
    const cite = [input.command, input.filePath, input.path].filter((v) => typeof v === 'string').join('\n');
    if (!cite) continue;
    if (!calls.has(p.message_id)) calls.set(p.message_id, []);
    calls.get(p.message_id).push({ id: p.id, name: String(d.tool ?? ''), cite });
  }
  return calls;
}

// OpenCode: assistant messages whose working folder is inside the project (or of the chosen
// sessions). A session with a parent is a subagent, named by its agent; any other is 'sessão'.
function readOpenCode(file, ledger, opts, stats) {
  const mod = sqlite();
  if (!mod) { stats.opencodeUnreadable = true; return; }
  let db;
  try { db = new mod.DatabaseSync(file, { readOnly: true }); } catch { stats.opencodeUnreadable = true; return; }
  try {
    const sessions = new Map(db.prepare('SELECT id, parent_id, agent FROM session').all().map((s) => [s.id, s]));
    const seen = new Set();
    const calls = opts.delivery ? openCodeCalls(db) : new Map();
    const rootOf = (id) => {
      const visited = new Set();
      let cur = id;
      while (sessions.get(cur)?.parent_id && !visited.has(cur)) { visited.add(cur); cur = sessions.get(cur).parent_id; }
      return cur;
    };
    for (const m of db.prepare('SELECT id, session_id, time_created, data FROM message').all()) {
      if (opts.sessions && !opts.sessions.includes(m.session_id)) continue;
      let d;
      try { d = JSON.parse(m.data); } catch { stats.skippedLines++; continue; }
      if (d?.role !== 'assistant' || !d.tokens) continue;
      if (!opts.sessions && !inside(d.path?.cwd, opts.roots)) continue;
      const at = Number.isFinite(d.time?.created) ? d.time.created : m.time_created;
      if (!inWindow(new Date(at).toISOString(), opts.since, opts.until)) continue;
      seen.add(m.session_id);
      const s = sessions.get(m.session_id);
      const who = s?.parent_id ? (typeof s.agent === 'string' && s.agent ? s.agent : 'subagente') : 'sessão';
      const t = d.tokens;
      const input = n(t.input), cacheRead = n(t.cache?.read), cacheWrite = n(t.cache?.write);
      const root = rootOf(m.session_id);
      if (root === m.session_id) ledger.conversation(`opencode:${root}`, 'main');
      ledger.add({
        conv: `opencode:${root}`, side: root !== m.session_id, calls: calls.get(m.id) ?? [],
        key: `opencode:${m.id}`, harness: 'opencode', model: typeof d.modelID === 'string' && d.modelID ? d.modelID : 'desconhecido',
        who, session: null, at, input, cacheRead, cacheWrite, output: n(t.output) + n(t.reasoning), context: input + cacheRead + cacheWrite,
      });
    }
    stats.opencodeSessions = seen.size;
  } catch { stats.opencodeUnreadable = true; } finally { db.close(); }
}

// Main conversations of a host opened in a folder one or two levels ABOVE the project (a folder that
// groups projects): the usual reason a conductor is not found. Only the host and the conversation id
// come back (the id is what `--conductor-session` takes), never a path from inside a transcript.
// opts: { root, claudeProjects, codexDirs, antigravityDir, since } -> [{ harness, id, levels }].
export function parentSessions({ root, claudeProjects = null, codexDirs = [], antigravityDir = null, since = null }) {
  const parents = [];
  let cur = root;
  for (let levels = 1; levels <= 2; levels++) {
    const up = dirname(cur);
    if (up === cur || up === dirname(up) || up === homedir()) break;
    parents.push({ path: up, levels });
    cur = up;
  }
  const found = [];
  const fresh = (p) => { try { return !staleFile(p, since); } catch { return false; } };
  for (const { path, levels } of parents) {
    if (claudeProjects) {
      const dir = join(claudeProjects, encodeProjectDir(path));
      if (existsSync(dir)) {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.isFile() && e.name.endsWith('.jsonl') && fresh(join(dir, e.name))) found.push({ harness: 'claude-code', id: e.name.slice(0, -'.jsonl'.length), levels });
        }
      }
    }
    for (const file of codexDirs.flatMap((d) => (existsSync(d) ? listJsonl(d) : []))) {
      const meta = codexHeader(file);
      if (meta.source?.subagent || meta.source === 'exec' || typeof meta.cwd !== 'string' || comparable(meta.cwd) !== comparable(path) || !fresh(file)) continue;
      found.push({ harness: 'codex', id: meta.id ?? basename(file, '.jsonl'), levels });
    }
  }
  const dbFile = antigravityDir ? join(antigravityDir, 'conversation_summaries.db') : null;
  const mod = dbFile && existsSync(dbFile) ? sqlite() : null;
  if (mod) {
    let rows = [];
    try {
      const db = new mod.DatabaseSync(dbFile, { readOnly: true });
      try { rows = db.prepare('SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries').all(); } finally { db.close(); }
    } catch { rows = []; }
    for (const r of rows) {
      if (r.parent_conversation_id) continue;
      let paths = [];
      try { paths = JSON.parse(r.workspace_uris || '[]').map(uriToPath).filter(Boolean); } catch { /* none */ }
      const hit = parents.find((p) => paths.some((x) => comparable(x) === comparable(p.path)));
      const file = hit ? antigravityTranscriptPath(antigravityDir, r.conversation_id) : null;
      if (hit && file && fresh(file)) found.push({ harness: 'antigravity', id: r.conversation_id, levels: hit.levels });
    }
  }
  return found.slice(0, 5);
}

export function totals(rows, harnessOverride = null) {
  const sum = (list) => list.reduce((a, r) => {
    for (const k of Object.keys(blank())) a[k] += r[k];
    return a;
  }, blank());
  const by = (field) => {
    const out = {};
    for (const r of rows) {
      const a = (out[r[field]] ??= blank());
      for (const k of Object.keys(blank())) a[k] += r[k];
    }
    return out;
  };
  const cond = rows.filter((r) => r.who === 'condutor');
  const total = sum(rows);
  const conductor = { ...sum(cond), maxContext: cond.reduce((m, r) => Math.max(m, r.maxContext ?? 0), 0) };
  // Output groups: the conductor, the subagents of the conductor's harness, and each other harness
  // (all its rows, roles and loose sessions alike) on its own. Conductor rows are grouped by their own
  // harness: a measurement made before `avulsa` existed may hold conductor rows of two harnesses.
  const conductors = [...new Set(cond.map((r) => r.harness))];
  const conductorHarness = harnessOverride ?? (conductors.length > 1 ? 'mixed' : conductors[0] ?? 'claude-code');
  const groups = [];
  const groupOf = (kind, harness, list) => {
    if (!list.length) return;
    const maxContext = list.reduce((m, r) => Math.max(m, r.maxContext ?? 0), 0);
    groups.push({ kind, harness, ...sum(list), ...(kind === 'conductor' ? { maxContext } : {}) });
  };
  for (const h of conductors) {
    groupOf('conductor', h, cond.filter((r) => r.harness === h));
  }
  const own = conductorHarness === 'mixed' ? conductors : [conductorHarness];
  for (const h of own) {
    groupOf('subagents', h, rows.filter((r) => !['condutor', 'avulsa'].includes(r.who) && r.harness === h));
  }
  for (const h of new Set(rows.map((r) => r.harness))) {
    groupOf('harness', h, rows.filter((r) => r.harness === h && (r.who === 'avulsa' || (!own.includes(h) && r.who !== 'condutor'))));
  }
  return {
    total, conductor, subagents: sum(rows.filter((r) => r.who !== 'condutor')),
    conductorShare: total.total ? Math.round((conductor.total / total.total) * 1000) / 1000 : 0,
    byHarness: by('harness'), byModel: by('model'), conductorHarness, groups,
  };
}

// The responses of other stages, by harness and who: shown apart, never in the totals.
function outsideOf(responses) {
  const rows = new Map();
  const total = { responses: 0, total: 0 };
  for (const e of responses) {
    const id = JSON.stringify([e.harness, e.who]);
    if (!rows.has(id)) rows.set(id, { harness: e.harness, who: e.who, responses: 0, total: 0 });
    for (const a of [rows.get(id), total]) {
      a.responses++;
      a.total += e.input + e.cacheRead + e.cacheWrite + e.output;
    }
  }
  return { rows: [...rows.values()].sort((a, b) => (`${a.harness}\u0000${a.who}` < `${b.harness}\u0000${b.who}` ? -1 : 1)), total };
}

// opts: { delivery: { ent, recorded: Set of ids } to keep only that delivery's conversations (lib/stages.mjs),
// claudeDirs, codexDirs: [existing dirs] (or codexDir), antigravityDir: existing dir or null,
// since/until: ms or null, sessions: [ids] or null, roots: [project paths a session must run inside],
// conductorHarness: 'claude-code' (default), 'codex' or 'antigravity',
// conductorSessions: optional set of explicit harness:id keys, independent of the spend filter,
// roleCalls: optional Map `<tool>:<conversation>` -> { agent, effort } of the calls `baco harness-run`
// started (lib/rolecalls.mjs): those conversations count as their role, not as `avulsa`, `exec` or
// the conductor, and a Codex one is read even when it ran outside the project roots }.
export function measureUsage(given) {
  const opts = { ...given, conductorHarness: given.conductorHarness || 'claude-code', recorded: new Set() };
  const stats = {
    claudeConductor: 0, claudeSubagents: 0, codexSessions: 0, toolCalls: 0,
    antigravitySessions: 0, antigravitySubagents: 0, antigravityUnreadable: false,
    opencodeSessions: 0, opencodeUnreadable: false, skippedLines: 0, roleCalls: new Set(),
  };
  const ledger = makeLedger();
  const codex = codexThreads(opts.codexDirs ?? (opts.codexDir ? [opts.codexDir] : []), opts);
  if (opts.toolLedger && existsSync(opts.toolLedger)) readToolLedger(opts.toolLedger, ledger, opts, stats, codex.selected);
  readClaude(opts.claudeDirs ?? [], ledger, opts, stats);
  readCodex(codex.files, ledger, opts, stats, codex.parents);
  if (opts.antigravityDir && existsSync(opts.antigravityDir)) {
    readAntigravity(opts.antigravityDir, ledger, opts, stats);
  }
  if (opts.opencodeDb && existsSync(opts.opencodeDb)) readOpenCode(opts.opencodeDb, ledger, opts, stats);
  // --session is a closed list, measured as chosen. --conductor-session only says which
  // conversations conduct: the others still go to their stage.
  let separation = 'off';
  let left = [];
  if (opts.delivery && !opts.sessions) {
    const s = separateStages({ ...opts.delivery, chosen: opts.conductorSessions ?? opts.stateConductorSessions }, ledger.conversations, ledger.all(), ledger.notes);
    separation = s.state;
    left = ledger.drop(s.outside);
  }
  const order = (r) => [r.harness, r.who === 'condutor' ? 0 : 1, r.who, r.model].join('\u0000');
  const sessionList = ledger.sessionList();
  const owners = new Set(sessionList.filter((s) => s.who === 'condutor' && s.owner).map((s) => s.key));
  const rows = ledger.rows(owners).sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
  // The private key of a session never leaves this module; the label is its order in the window.
  const conductorSessions = sessionList.map(({ key, ...s }) => s);
  const all = ledger.all();
  const conductorTypes = summarizeConductor(
    all.filter((e) => e.who === 'condutor').map((e) => ({ calls: e.calls, at: e.at, tokens: e.input + e.cacheRead + e.cacheWrite + e.output })),
    opts.phaseAt ?? (() => null),
  );
  // The model and effort each external call or subagent really ran with, per harness and role.
  const effective = new Map();
  for (const e of all) {
    if (e.who === 'condutor' || e.who === 'avulsa') continue;
    const id = JSON.stringify([e.harness, e.who, e.model, e.effort]);
    if (!effective.has(id)) effective.set(id, { harness: e.harness, who: e.who, model: e.model, effort: e.effort, responses: 0, total: 0 });
    const x = effective.get(id);
    x.responses++;
    x.total += e.input + e.cacheRead + e.cacheWrite + e.output;
  }
  return {
    rows, ...totals(rows, opts.conductorSessions ? null : opts.conductorHarness), conductorSessions, conductorTypes,
    separation, outside: outsideOf(left),
    effective: [...effective.values()].sort((a, b) => (a.who + a.model < b.who + b.model ? -1 : 1)), skippedLines: stats.skippedLines,
    ...(opts.conductorSessions ? { missingConductorSessions: [...opts.conductorSessions].filter((id) =>
      !sessionList.some((s) => s.who === 'condutor' && s.key === id)).length } : {}),
    sources: {
      claude: { conductorFiles: stats.claudeConductor, subagentFiles: stats.claudeSubagents },
      codex: { sessions: stats.codexSessions },
      antigravity: { sessions: stats.antigravitySessions, subagentFiles: stats.antigravitySubagents, unreadable: stats.antigravityUnreadable },
      tools: { calls: stats.toolCalls },
      opencode: { sessions: stats.opencodeSessions, unreadable: stats.opencodeUnreadable },
      roleCalls: stats.roleCalls.size,
    },
  };
}
