// Which conversations of a measured period belong to one delivery: another stage (a spec being
// written, another delivery) may run in the same project folder at the same time. A conversation is
// told apart by the id the delivery's progresso.md records, or by the commands and paths of its own
// tool calls, never by what it read or wrote (reading one document names many deliveries).

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const RECORDED_ID = new RegExp(`${UUID}|ses_[A-Za-z0-9]+`, 'gi');
const RECORDED_LINE = /^(\s*)(?:[-*+]\s+)?\*{0,2}(?:Conversa condutora|Trocas de conversa)\b/i;
const CITED = /ENT-\d{3}(?!\d)/g;
// A main conversation needs this many citations of the delivery to be taken as its own.
const MAIN_CITATIONS = 3;

// The conversation ids of the `Conversa condutora` and `Trocas de conversa` lines, with the lines
// indented under them. Only the id is matched: `claude:`, `claude-code:`, `claude%3A` and chat
// links all carry it.
export function recordedConversations(progress) {
  const ids = new Set();
  let indent = null;
  for (const line of String(progress ?? '').split('\n')) {
    const label = RECORDED_LINE.exec(line);
    if (label) indent = label[1].length;
    else if (indent !== null && line.trim() && line.length - line.trimStart().length <= indent) indent = null;
    if (indent !== null) for (const [id] of line.matchAll(RECORDED_ID)) ids.add(id.toLowerCase());
  }
  return ids;
}

// The part of a tool call that says what it worked on: its command and paths (or `cite`, for a
// shape that keeps them elsewhere), without the bodies of patches and here-documents, which are
// text being written.
export function citeText(call) {
  const text = call.cite ?? [call.command, ...(call.paths ?? [])].filter(Boolean).join('\n');
  return String(text)
    .replace(/\*\*\* Begin Patch[\s\S]*?(?:\*\*\* End Patch|$)/g, (body) => (body.match(/\*\*\* (?:Add|Update|Delete) File: [^\n\\"'`]+/g) ?? []).join('\n'))
    .replace(/(?<!<)<<(?!<)-?[ \t]*(["']?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?(?:\n[ \t]*\2(?!\w)|$)/g, '$3');
}

export function citedDeliveries(texts) {
  const counts = new Map();
  for (const text of texts) {
    for (const [ent] of String(text ?? '').matchAll(CITED)) counts.set(ent, (counts.get(ent) ?? 0) + 1);
  }
  return counts;
}

// The deliveries a folder or file path names, also written as `ent001` or `ent-001`, as a folder of
// working files usually is.
export function deliveriesInPaths(paths) {
  return citedDeliveries(paths.map((p) => String(p ?? '').replace(/(?<![A-Za-z])ent[-_]?(\d{3})(?!\d)/gi, 'ENT-$1')));
}

// At least `min` citations of this delivery, and more than of any other.
export function cites(counts, ent, min = 1) {
  const mine = counts?.get(ent) ?? 0;
  return mine >= min && [...counts].every(([other, n]) => other === ent || n < mine);
}

// A `harness-run` call with no delivery in its state. Its answer and folder paths say it first. A
// prompt may name another delivery only in passing ("ENT-002 is being built elsewhere"), so a name
// found just there also needs the call's own commands and paths to agree, when it made any.
function runCites(cites_, calls, ent) {
  if (cites_?.paths.size) return cites(cites_.paths, ent);
  if (!cites(cites_?.prompt, ent)) return false;
  return !calls.some(Boolean) || cites(citedDeliveries(calls), ent);
}

const idOf = (key) => key.slice(key.indexOf(':') + 1).toLowerCase();

// `conversations`: key -> { kind: 'main' | 'run' | 'loose', role }. `responses`: each with the key
// of its conversation (a subagent carries the one that opened it, with `side`) and its calls.
// `notes`: key -> texts of the calls of a conversation whose tokens come from elsewhere.
// Returns { state, outside }: the keys of the conversations of another stage. A conversation that
// was not registered stays. A `chosen` one (--conductor-session) is a conductor of the delivery.
// When no main conversation of the delivery is recognized, nothing is separated: a project without
// these records must not measure zero.
export function separateStages({ ent, recorded, chosen }, conversations, responses, notes = new Map()) {
  const own = new Map(), side = new Map();
  for (const r of responses) {
    if (!r.conv) continue;
    const into = r.side ? side : own;
    if (!into.has(r.conv)) into.set(r.conv, []);
    into.get(r.conv).push(...r.calls.map(citeText));
  }
  const outside = new Set();
  let recognized = false;
  for (const [key, { kind, role }] of conversations) {
    if (!own.has(key) && !side.has(key)) continue;
    if (chosen?.has(key)) { recognized = true; continue; }
    const calls = [...(own.get(key) ?? side.get(key)), ...(notes.get(key) ?? [])];
    const counts = citedDeliveries(calls);
    // A main conversation with only its subagents' responses in the period is judged by theirs.
    const main = kind === 'main' && own.has(key);
    let mine = recorded.has(idOf(key));
    if (!mine && kind === 'run') mine = role?.ent ? role.ent === ent : runCites(role?.cites, calls, ent);
    else if (!mine) mine = cites(counts, ent, main ? MAIN_CITATIONS : 1);
    if (main && mine) recognized = true;
    if (!mine) outside.add(key);
  }
  return recognized ? { state: 'separated', outside } : { state: 'not-separated', outside: new Set() };
}
