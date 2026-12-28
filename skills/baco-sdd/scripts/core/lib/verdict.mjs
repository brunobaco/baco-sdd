import { fold } from './markdown.mjs';
import { parseId } from './ids.mjs';

// reason: { key, params? } — a message key resolved by the caller.
export class VerdictError extends Error {
  constructor(reason) {
    super(reason?.key ?? String(reason));
    this.name = 'VerdictError';
    this.reason = reason;
  }
}

const VERDICTS = new Set(['aprovado', 'ajustes', 'bloqueio']);
const SEVERITIES = { critico: 'crítico', importante: 'importante', sugestao: 'sugestão' };
const IMPACTS = new Set(['promessa', 'fluxo', 'risco', 'prova', 'fora']);
const IMPACT_PREFIX = /^\[impacto\s*:/i;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
const strip = (s) => s.replace(/^[\s*_`]+|[\s*_`]+$/g, '');
const looksLikeLocation = (s) => /:\d+/.test(s) || /[/.]/.test(s);

// Set only by the engine on newly built PR handoffs. Older requests keep their verdict format.
export const VERDICT_IMPACT_MARKER = '<!-- baco:verdict-impact -->';

export function requiresFix({ severity, impact }) {
  return severity === 'crítico' || (severity === 'importante' && impact !== 'fora');
}

// A bullet whose first word (after stripping bold, brackets and parentheses) is a severity label,
// written without the mandatory bracket token: `- crítico: …`, `- **Crítico** …`, `1. (crítico) …`.
function unbracketedSeverity(line) {
  if (!BULLET.test(line)) return false;
  const body = fold(line.replace(BULLET, '')).replace(/[*_`()[\]]/g, ' ').trim();
  const word = /^[a-z]+/.exec(body)?.[0] ?? '';
  return ['critico', 'importante', 'sugestao'].includes(word) || word.startsWith('bloque');
}

// How a line is told apart under `Achados`, `Achados anteriores` and `Conferência`. A label is what
// comes in brackets; only a severity, a state, an identifier or a link is expected at the start.
const LEAD = /^[\s*_`]*\[\s*([^\]]*?)\s*\](.*)$/;
// A severity (or blocking) label, or an impact or citation marker: none of them belongs mid-line.
const LABEL_INSIDE = /\[(?:[^\]:]*:)?[\s*_`]*(?:critico|importante|sugestao)\b[^\]]*\]|\[[\s*_`]*(?:bloque|(?:impacto|cita)\s*:)/;
const IDS = /^(?:[a-z]+-)+\d+(?:\s*(?:[,/;]|\se\s)\s*(?:[a-z]+-)*\d+)*$/;
const FINDING_ID = /\b(?:FIX|INT|CI|T)-\d+\b/i;
const STATE = /^(?:(?:ainda|continua|segue|permanece)\s+)?(?:((?:parcial|reabert)[a-z]*|abert[oa]s?|pendentes?|nao (?:foi |esta )?(?:resolvid|fechad|corrigid)[oa]s?)|((?:fechad|resolvid|corrigid)[oa]s?))(?![a-z])(?!\]?\s*(?:parcialmente|em parte))/;
const PARTIAL = /^(?:fechad|resolvid|corrigid)[oa]s?\]?\s*(?:parcialmente|em parte)/;
const plain = (s) => fold(s).replace(/[*_`]/g, '').trim();

// true: closed; false: still open; null: no state word at the start of `text` (already folded).
function stateOf(text) {
  if (PARTIAL.test(text)) return false;
  const m = STATE.exec(text);
  return m ? Boolean(m[2]) : null;
}

// What the bracket at the start of a line (bullet removed) is, or null when there is none.
function leadKind(body) {
  const m = LEAD.exec(body);
  if (!m) return null;
  const inner = plain(m[1]);
  if (SEVERITIES[inner]) return 'severity';
  if (stateOf(inner) !== null) return 'state';
  if (IDS.test(inner)) return 'id';
  return /^[(\[]/.test(m[2]) ? 'link' : 'unknown';
}

const labelInside = (body) => LABEL_INSIDE.test(fold(body));

// A severity written without brackets, also right after identifiers or links (`[CA-001] crítico: …`).
function bareSeverity(line) {
  if (!BULLET.test(line)) return false;
  const rest = line.replace(BULLET, '')
    .replace(/^(?:[\s*_`,;:.—–-]*\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])?)+[\s*_`,;:.—–-]*/, '');
  return unbracketedSeverity(`- ${rest}`);
}

// An open and a closed word together, which name two groups of things (`Pendentes e concluídos agora aparecem
// em abas separadas`) and never the state of one finding. The only reading of a state word as part of a
// sentence: any other shape is in doubt, and counts.
const OPEN_ONES = '(?:(?:re)?abert[oa]s|pendentes)';
const DONE_ONES = '(?:fechad|resolvid|corrigid|concluid|finalizad|encerrad|aprovad|arquivad|cancelad|feit|pag)[oa]s';
const TWO_GROUPS = new RegExp(`^(?:${OPEN_ONES}\\s+(?:e|ou)\\s+${DONE_ONES}|${DONE_ONES}\\s+(?:e|ou)\\s+${OPEN_ONES})\\b`);
const speaksOfState = (text) => stateOf(text) !== null || TWO_GROUPS.test(text);

// Where the line about an earlier finding opens with a state word, possibly after its severity, its
// identifiers or the number of the review it came from: the text from that word on, or null.
function openingState(body) {
  let text = plain(body);
  for (;;) {
    text = text.replace(/^[\s,;:.()—–-]+/, '');
    const bracket = /^\[\s*([^\]]*?)\s*\]/.exec(text);
    if (bracket) {
      if (stateOf(text.slice(1)) !== null) return text.slice(1);
      text = text.slice(bracket[0].length);
      continue;
    }
    if (speaksOfState(text)) return text;
    const skip = /^(?:\d+[.)]|(?:[a-z]+-)+\d+|(?:revisao|rodada|achado)\s*#?\d+|critico|bloqueante|importante|sugestao|e(?=\s))/.exec(text);
    if (!skip) return null;
    text = text.slice(skip[0].length);
  }
}

// The severity an earlier finding cites: its bracket label, else the most severe word in the line.
function citedSeverity(body) {
  const text = fold(body).replace(/`[^`]*`/g, ' ').replace(/[*_]/g, '');
  const label = /\[\s*(critico|importante|sugestao)\b[^\]]*\]/.exec(text)?.[1];
  if (label) return SEVERITIES[label];
  if (/\b(?:criticos?|bloqueantes?)\b/.test(text)) return SEVERITIES.critico;
  if (/\bimportantes?\b/.test(text)) return SEVERITIES.importante;
  return /\bsugest(?:ao|oes)\b/.test(text) ? SEVERITIES.sugestao : null;
}

// Every state the line says: the one that opens it and the ones that follow a separator (dash, hyphen
// between spaces, colon, comma, semicolon, opening parenthesis or bracket, end of a sentence does not
// count), or a `mas` that corrects one of those. A state word in the middle of a sentence is just a word.
// A line that only names two groups says none, and its finding is still open.
function statesOf(body) {
  const text = plain(body.replace(/`[^`]*`/g, ' x '));
  const after = (separator) => [...text.matchAll(separator)].map((m) => text.slice(m.index + m[0].length)).filter(speaksOfState);
  const states = (list) => list.filter((s) => !TWO_GROUPS.test(s)).map(stateOf);
  const found = [openingState(body), ...after(/(?:[—–:;,([]|\s-(?=\s))\s*/g)].filter((s) => s !== null);
  const said = states(found);
  if (said.length) return [...said, ...states(after(/\b(?:mas|porem)\s+/g))];
  return found.length ? [false] : [];
}

// Set aside in words or by its label: `(fora da promessa)`, `fora da rodada`, `Promessa: fora`.
const OUTSIDE = /\[\s*impacto\s*:\s*fora\s*\]|\bpromessa\s*:\s*fora\b|(?:[—–:;,.([]|\s-\s|\babert[oa]s?)\s*(?:e\s+)?fora (?:da promessa|da rodada|do escopo)(?=\s*(?:$|[).,;:\]]|dest[ae]\b))/;

// What a line says of an earlier finding: `resolved` (null with no state; with more than one, any open one
// wins: in doubt, it is still open), the severity it cites and `impact: 'fora'` when it sets it aside.
function saidOf(body) {
  const states = statesOf(body);
  return {
    resolved: states.length ? states.every(Boolean) : null,
    severity: citedSeverity(body),
    ...(OUTSIDE.test(plain(body.replace(/`[^`]*`/g, ' x '))) ? { impact: 'fora' } : {}),
  };
}

// One line about an earlier finding: { resolved, severity, impact?, id, location, text }.
function previousItem(body) {
  const location = /(?:^|[\s`(])([^\s`()[\]]*[./][^\s`()[\]]*:\d+(?:[-:]\d+)*)/.exec(body)?.[1];
  const rest = leadKind(body) === 'state' ? LEAD.exec(body)[2].replace(/^[\s*_`]+/, '') : body;
  return {
    ...saidOf(body),
    id: FINDING_ID.exec(body)?.[0].toUpperCase() ?? null,
    location: location && !location.includes('://') ? location : null,
    text: (rest.trim() || body.trim()),
  };
}

// What an answer says of earlier findings, under either heading (`Achados anteriores`, `Conferência`).
const earlierOf = (parsed) => [...(parsed.previous ?? []), ...(parsed.checks ?? [])];

// An earlier finding still open that the review did not set aside as optional (a `crítico` never is).
export const stillOpen = (p) => p.resolved === false && p.severity !== 'sugestão' && (p.severity === 'crítico' || p.impact !== 'fora');

// A `crítico` or `importante` open under `Conferência`. An approval over it is a contradiction, except in a
// conferência of mode enxuto, where the severity of the finding under check decides (`leanOutcome`).
const openCheck = ({ checks }) => (checks ?? []).some((c) => !c.resolved && requiresFix(c));

// Those an answer leaves open without repeating them, by their place, among its own findings.
export const leftOpen = (parsed) => earlierOf(parsed)
  .filter((p) => stillOpen(p) && !(p.location && parsed.findings.some((f) => f.location === p.location)));

// A line that only counts findings (`crítico: 0`, `0 importantes`) or says there is none (`Nada.`).
const SEVERITY_WORD = '(?:criticos?|importantes?|sugestao|sugestoes)';
const COUNT = `(?:${SEVERITY_WORD}\\s*:\\s*(?:0|nenhuma?)|(?:0|nenhuma?)\\s+${SEVERITY_WORD})`;
const NONE = 'nada(?:\\s+a\\s+(?:registrar|apontar|acrescentar|declarar))?'
  + '|nenhuma?(?:\\s+(?:achados?|observac(?:ao|oes))(?:\\s+(?:nov[oa]s?|adiciona(?:l|is)))?)?';
const NOTHING = new RegExp(`^(?:${COUNT}(?:\\s*(?:[,;]|\\se\\s)\\s*${COUNT})*|${NONE})\\s*\\.?$`);

// `Sugestão: 1. <description>`: a count with its only item written after it. Only for `sugestão`, which
// never asks for a fix; the same shape with another severity stays a badly written finding.
const COUNTED_SUGGESTION = /^[\s*_`]*sugest(?:ão|ões|ao|oes)[\s*_`]*:[\s*_`]*[1-9]\d*[\s*_`]*[.:—–-]\s+(\S.*?)\s*$/i;

// A label on its own line (`Testes rodados:`, `CAs verificados`), which starts another part of the answer:
// { label, rest } (folded, without parentheses), or null. Not a list item, not indented.
function looseLabel(line) {
  if (BULLET.test(line) || /^\s/.test(line)) return null;
  let text = fold(line).replace(/`[^`]*`/g, 'x').replace(/[*_]/g, '');
  while (/\([^()]*\)/.test(text)) text = text.replace(/\([^()]*\)/g, '');
  text = text.trim();
  if (!/^[a-z]/.test(text)) return null;
  const m = /^([^:.!?]{1,80}?)\s*:(?:\s+(.*))?$/.exec(text);
  if (m) return { label: m[1].trim(), rest: m[2] ?? '' };
  return /^[a-z][a-z0-9/-]*(?: [a-z0-9/-]+){0,5}$/.test(text) ? { label: text, rest: '' } : null;
}
const LOOSE_FINDINGS = /^achados(?:\s+novos)?(?:\s*\d+)?$/;
const LOOSE_PREVIOUS = /^achados\s+(?:(?:da|das)\s+(?:revisao|revisoes|rodada|rodadas)\s+)?anterior(?:es)?$/;

// `[cita: CA-001]` names the acceptance criterion a finding breaks; `[cita: foco: <item>]` names an
// item of `review.focus.always`. A finding may cite several, in one marker (`CA-001; foco: <item>`, also
// with a comma, a slash or `e`) or in a marker each. Anything else inside is kept as `{ invalid }` (mode
// enxuto then keeps the finding on record, never as a fix, unless it also cites something valid).
const CITE_PREFIX = /^\[cita\s*:/i;
function parseCite(inner) {
  const text = inner.trim();
  const focus = /^foco\s*:\s*(.+)$/i.exec(text);
  if (focus) return { focus: focus[1].trim() };
  const id = parseId(text.toUpperCase());
  if (id && id.kind === 'CA') return { criterion: id.id };
  return { invalid: text };
}
// Only what opens another citation (an ID or `foco:`) breaks the text: a comma inside an item is its own.
const NEXT_CITE = '(?=(?:[a-z]{1,6}-)+\\d|foco\\s*:)';
const CITE_BREAK = new RegExp(`\\s*[;,/]\\s*${NEXT_CITE}|\\s+e\\s+${NEXT_CITE}`, 'i');
const parseCites = (text) => text.replace(/`/g, '').split(CITE_BREAK).map(parseCite);
const withCites = (list) => ({ ...(list.length ? { cite: list[0] } : {}), ...(list.length > 1 ? { cites: list } : {}) });

// The citations of a finding: of an answer (`cite`, and `cites` when there are several), or of a finding
// task, whose `cite` is the text of its `Cita` line (as `citeText` writes it).
export const citesOf = ({ cite, cites }) => cites
  ?? (typeof cite === 'string' ? (cite.trim() ? parseCites(cite) : []) : cite ? [cite] : []);
export const criteriaOf = (f) => [...new Set(citesOf(f).flatMap((c) => c.criterion ?? []))];
export const citeText = (f) => citesOf(f).map((c) => c.criterion ?? (c.focus ? `foco: ${c.focus}` : '')).filter(Boolean).join('; ');

function parseFinding(line) {
  const bad = () => new VerdictError({ key: 'verdict.reason.malformed_finding', params: { line: line.trim() } });
  const body = line.replace(BULLET, '');
  const m = /^[\s*_`]*\[\s*([^\]]*?)\s*\][\s*_`]*(.*?)\s*$/.exec(body);
  const severity = m && SEVERITIES[fold(m[1])];
  if (!severity) throw bad();
  let rest = m[2];
  let impact;
  let unknownImpact;
  let marked = false;
  const cites = [];
  // The markers come right after the severity, in any order: the impact once, the citation as many times
  // as the finding has.
  for (;;) {
    if (IMPACT_PREFIX.test(rest)) {
      if (marked) throw bad();
      marked = true;
      const marker = /^\[impacto\s*:\s*([^\]]*)\][\s*_\x60]*(.*)$/i.exec(rest);
      const name = marker?.[1].trim();
      if (!name) throw bad();
      // A name outside the list is only form: the finding stands with no impact (never `fora`).
      if (IMPACTS.has(fold(name))) impact = fold(name);
      else unknownImpact = name;
      if (severity === 'crítico' && impact === 'fora') {
        throw new VerdictError({ key: 'verdict.reason.inconsistent_impact', params: { severity, impact } });
      }
      // A `sugestão` never asks for a fix, whatever label the reviewer gave it: it is read as `fora`,
      // so no reader (fix class, required fix, mode enxuto) takes it for a material finding.
      if (severity === 'sugestão') impact = 'fora';
      rest = marker[2];
    } else if (CITE_PREFIX.test(rest)) {
      const marker = /^\[cita\s*:([^\]]*)\][\s*_\x60]*(.*)$/i.exec(rest);
      if (!marker) throw bad();
      cites.push(...parseCites(marker[1]));
      rest = marker[2];
    } else break;
  }
  const { location, text } = locationAndText(rest);
  if (!text) throw bad();
  return { severity, ...(impact ? { impact } : {}), ...(unknownImpact ? { unknownImpact } : {}), ...withCites(cites), location, text };
}

// Location and text after the leading tokens of a line: `path:12 - text`, `- text` or `text`.
function locationAndText(rest) {
  const withLoc = /^(\S+)\s+[—–-]\s+(.+)$/.exec(rest);
  const noLoc = /^[—–-]\s*(.+)$/.exec(rest);
  if (withLoc && looksLikeLocation(strip(withLoc[1]))) return { location: strip(withLoc[1]), text: withLoc[2].trim() };
  return { location: null, text: (noLoc ? noLoc[1] : rest).trim() };
}

// `text` without the state that opens it as a label: in brackets, before a separator or alone.
function withoutState(text) {
  const clean = text.normalize('NFC').replace(/^[\s*_`[(]+/, '');
  const folded = fold(clean);
  const word = folded.length === clean.length ? PARTIAL.exec(folded) ?? STATE.exec(folded) : null;
  if (!word) return text.trim();
  const rest = clean.slice(word[0].length);
  if (!/[\p{L}\p{N}]/u.test(rest)) return '';
  const label = /^[\s*_`]*[\]):;,.—–-][\s*_`\]):;,.—–-]*/.exec(rest);
  return label ? rest.slice(label[0].length) : text.trim();
}

// A conferência line: `- [resolvido] FIX-01 path:12 - evidence` or `- [não resolvido] FIX-01 - what fails`
// (`fechado` and `aberto` say the same). The state may come without brackets, before the identifier or
// after it (`- FIX-01 path:12 - resolvido: evidence`); nothing else opens the line.
const MORE_IDS = /^[\s*_`\]]*(?:[,/;&+]|e\s)[\s*_`[]*(?:(?:FIX|INT|CI|T)-\d|\d{2,}\b)/i;
function parseCheck(line) {
  const bad = () => new VerdictError({ key: 'verdict.reason.malformed_check', params: { line: line.trim() } });
  const body = line.replace(BULLET, '');
  const id = FINDING_ID.exec(body);
  const { resolved, ...said } = saidOf(body);
  if (!id || resolved === null || /[\p{L}\p{N}]/u.test(withoutState(body.slice(0, id.index)))) throw bad();
  const after = body.slice(id.index + id[0].length);
  if (MORE_IDS.test(after)) throw bad();
  const place = locationAndText(withoutState(after.replace(/^[\s*_`\]):;,.—–-]+/, '')).trim());
  const text = withoutState(place.text) || place.location;
  if (!text) throw bad();
  return { id: id[0].toUpperCase(), resolved, ...said, location: place.location, text };
}

// `Achados anteriores`, `Achados da revisão anterior`: what the reviewer says of earlier findings.
const PREVIOUS = /^achados\s+(?:(?:da|das)\s+(?:revisao|revisoes|rodada|rodadas)\s+)?anterior(?:es)?(?![a-z])/;

// The section a heading (or a bare label line) opens: findings, earlier findings, the conferência,
// observations out of scope, or another section (null).
function sectionOf(label) {
  if (PREVIOUS.test(label)) return 'previous';
  if (/^achados(?![a-z])/.test(label)) return 'findings';
  if (/^conferencia(?![a-z])/.test(label)) return 'checks';
  if (/^fora do escopo(?![a-z])/.test(label)) return 'outOfScope';
  return null;
}

const BARE_PREVIOUS = /^achados\s+(?:(?:da|das)\s+(?:revisao|revisoes|rodada|rodadas)\s+)?anterior(?:es)?(?:\s*[(\[][^)\]]*[)\]])?$/;

// True when the answer has a "O que foi conferido" section with at least one line of text under it
// (before the next heading or the VEREDITO or Achados label). A heading with nothing under it is empty.
export function hasScopeSection(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  let inScope = false;
  for (const line of lines) {
    const folded = fold(line);
    const label = folded.replace(/^[\s#>*_`]+|[\s*_`:#]+$/g, '');
    const isHeading = /^\s{0,3}#{1,6}\s/.test(line);
    if (/^o que foi conferido(?![a-z])/.test(label) && (isHeading || !BULLET.test(line))) {
      inScope = true;
      // Text on the same line counts only when it has a letter or digit (`?`, `:` or `-` are not content).
      const same = label.replace(/^o que foi conferido/, '');
      if (/[\p{L}\p{N}]/u.test(same)) return true;
      continue;
    }
    if (isHeading || /^achados(?![a-z])/.test(label) || /^veredito\s*:/.test(label)) { inScope = false; continue; }
    if (inScope && /[\p{L}\p{N}]/u.test(line)) return true;
  }
  return false;
}

// Parses the reviewer's answer. Throws VerdictError({ key, params }).
// `lean` (mode enxuto): which `importante` is a fix depends on its citation, checked at import with
// the delivery's criteria, so only the rule that never changes is checked here (an `aprovado` never
// comes with a `crítico`). The answer may also carry `## Conferência` (one line per earlier finding:
// `checks`) and `## Fora do escopo` (plain observations: `outOfScope`); both keys exist only when
// their section is present. What it says of earlier findings (`## Achados anteriores`, or a
// `[fechado]`/`[aberto]` line under `Achados`) comes in `previous`, and the lines with no severity,
// which are not findings, in `observations`; both keys exist only when there is something in them.
export function parseVerdict(md, { requireImpact = false, lean = false } = {}) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  let verdict = null;
  let section = null;
  const findings = [];
  let checks = null;
  let outOfScope = null;
  const previous = [];
  const observations = [];
  const malformed = (key, line) => new VerdictError({ key, params: { line: line.trim() } });
  const addFinding = (line) => {
    const finding = parseFinding(line);
    if (requireImpact && finding.severity === 'importante' && !finding.impact && !finding.unknownImpact) throw malformed('verdict.reason.missing_impact', line);
    findings.push(finding);
  };
  // After a loose label (`Testes rodados:`) the section is over: only lines that carry a verdict label
  // still count, so a finding is never lost there and the lists of tests and criteria are not notes.
  let over = false;
  const observe = (line) => {
    const note = line.replace(BULLET, '').trim();
    if (!over && BULLET.test(line) && note) observations.push(note);
  };
  for (const line of lines) {
    const folded = fold(line);
    const v = /^[\s#>*_`]*veredito[\s*_]*:[\s*_`]*(.*?)[\s*_`.]*$/.exec(folded);
    if (v && verdict === null) {
      if (!VERDICTS.has(v[1])) throw new VerdictError({ key: 'verdict.reason.unknown_value', params: { value: v[1] } });
      verdict = v[1];
      continue;
    }
    const isHeading = /^\s{0,3}#{1,6}\s/.test(line);
    const label = folded.replace(/^[\s#>*_`]+|[\s*_`:#]+$/g, '');
    const bareSection = !BULLET.test(line) && (/^achados(\s*[(\[]?\s*\d*\s*[)\]]?)?$/.test(label) || BARE_PREVIOUS.test(label));
    if (isHeading || bareSection) {
      section = sectionOf(label);
      over = false;
      if (section === 'checks' && checks === null) checks = [];
      if (section === 'outOfScope' && outOfScope === null) outOfScope = [];
      continue;
    }
    const loose = looseLabel(line);
    if (loose) {
      const opens = LOOSE_PREVIOUS.test(loose.label) ? 'previous' : LOOSE_FINDINGS.test(loose.label) ? 'findings' : null;
      if (opens) {
        if (labelInside(loose.rest)) throw malformed('verdict.reason.malformed_finding', line);
        section = opens;
        over = false;
        continue;
      }
      if (['findings', 'previous', 'checks'].includes(section) && !labelInside(line)) { over = true; continue; }
    }
    const body = line.replace(BULLET, '');
    const lead = leadKind(body);
    if (!lead && NOTHING.test(plain(body))) continue;
    if (section === 'checks') {
      if (!BULLET.test(line)) continue;
      // A line with a label, or with a finding it opens with or gives a state to, must be a check; any other
      // is an observation (in a conferência, a finding with no line of its own is still missing).
      const labelled = ['severity', 'state', 'unknown'].includes(lead) || stateOf(plain(body)) !== null
        || [...plain(body).matchAll(/\[\s*([^\]]*?)\s*\]/g)].some((m) => stateOf(m[1]) !== null)
        || labelInside(body) || bareSeverity(line);
      const id = FINDING_ID.exec(body);
      const opens = id && !over && !/[\p{L}\p{N}]/u.test(body.slice(0, id.index));
      if (labelled || opens || (id && statesOf(body).length)) checks.push(parseCheck(line));
      else observe(line);
      continue;
    }
    if (section === 'outOfScope') {
      const note = line.replace(BULLET, '').trim();
      if (BULLET.test(line) && note) outOfScope.push(note);
      continue;
    }
    if (section === 'previous') {
      // A line with a severity (or a blocking label) that says no state is a new finding written in the wrong
      // place: kept when well formed, refused when not, as is any other label a finding line may not have.
      const severe = /^\[\s*(?:critico|importante|sugestao|bloque)/.test(plain(body)) || bareSeverity(line);
      if (!BULLET.test(line) && !severe && lead !== 'state') continue;
      if (!body.trim()) continue;
      const item = previousItem(body);
      if (item.resolved === null && (severe || lead === 'unknown' || labelInside(body))) {
        if (lead !== 'severity') throw malformed('verdict.reason.malformed_finding', line);
        addFinding(line);
        continue;
      }
      const counts = severe || lead === 'state' || lead === 'unknown' || labelInside(body)
        || (item.resolved !== null && FINDING_ID.test(body)) || (item.resolved === false && item.severity !== null);
      if (over && !counts) continue;
      previous.push(item);
      if (item.resolved === null) observe(line);
      continue;
    }
    if (section !== 'findings') continue;
    if (lead === 'severity') { addFinding(line); continue; }
    if (lead === 'state') {
      const item = previousItem(body);
      // An impact or a citation with no severity is a badly written finding, whatever opens the line.
      if (item.severity === null && /\[\s*(?:impacto|cita)\s*:/i.test(body)) throw malformed('verdict.reason.malformed_finding', line);
      previous.push(item);
      continue;
    }
    const counted = BULLET.test(line) && COUNTED_SUGGESTION.exec(body);
    if (counted && !labelInside(body)) { findings.push({ severity: SEVERITIES.sugestao, location: null, text: counted[1] }); continue; }
    if (lead === 'unknown' || labelInside(body) || bareSeverity(line)) throw malformed('verdict.reason.malformed_finding', line);
    observe(line);
  }
  if (verdict === null) throw new VerdictError({ key: 'verdict.reason.no_line' });
  const openPrevious = previous.filter((p) => p.resolved === false);
  const open = (checks ?? []).filter((c) => !c.resolved).length + openPrevious.length;
  if (verdict !== 'aprovado' && findings.length + open === 0) throw new VerdictError({ key: 'verdict.reason.no_findings', params: { verdict } });
  // Approving over an earlier `crítico` or `importante` still open is a contradiction, not a matter of form.
  if (verdict === 'aprovado' && openPrevious.some(requiresFix)) throw new VerdictError({ key: 'verdict.reason.contradictory' });
  const extra = {
    ...(checks ? { checks } : {}), ...(outOfScope ? { outOfScope } : {}),
    ...(previous.length ? { previous } : {}), ...(observations.length ? { observations } : {}),
  };
  if (lean) {
    if (verdict === 'aprovado' && findings.some((f) => f.severity === 'crítico')) throw new VerdictError({ key: 'verdict.reason.contradictory' });
    return { verdict, findings, ...extra };
  }
  const hasFix = findings.some(requiresFix);
  if (verdict === 'aprovado' && (hasFix || openCheck({ checks }))) throw new VerdictError({ key: 'verdict.reason.contradictory' });
  if (verdict !== 'aprovado' && !hasFix && !open && (requireImpact || findings.some((f) => f.impact))) {
    throw new VerdictError({ key: 'verdict.reason.no_required_fix', params: { verdict } });
  }
  return { verdict, findings, ...extra };
}

// ---- Mode enxuto (`review.mode: enxuto`) ----

// The second line of a handoff written in mode enxuto: `<!-- baco:review enxuto -->` for a full round,
// `<!-- baco:review enxuto conferencia FIX-01 INT-02 -->` for a conferência with the findings it checks.
export function reviewMarker({ conference = false, checks = [] } = {}) {
  return `<!-- baco:review enxuto${conference ? ` conferencia${checks.map((c) => ` ${c}`).join('')}` : ''} -->`;
}

// Read only from the second line of the handoff, right after its `baco:head` line, so a marker-like
// line elsewhere (inside a copied ADR or diff) never counts. null: a handoff of mode completo.
export function readReviewMarker(text) {
  if (typeof text !== 'string') return null;
  const second = text.replace(/\r\n?/g, '\n').split('\n')[1] ?? '';
  const m = /^<!-- baco:review enxuto((?: [A-Za-z0-9-]+)*) -->$/.exec(second.trim());
  if (!m) return null;
  const words = m[1].trim() ? m[1].trim().split(' ') : [];
  const conference = words[0] === 'conferencia';
  return { lean: true, conference, checks: conference ? words.slice(1) : [] };
}

const normFocus = (s) => fold(s).replace(/[\s.;:,]+$/g, '').replace(/\s+/g, ' ').trim();

// The `always` items a mandatory `importante` may cite: `review.focus.always`, plus `prompt injection`
// when the product calls an AI model (the plan adds it to `sempre olhar` then).
export function alwaysFocus(config) {
  const list = [...(config?.review?.focus?.always ?? [])];
  if (config?.product?.uses_ai && !list.some((f) => normFocus(f) === 'prompt injection')) list.push('prompt injection');
  return list;
}

// Why the citations of a finding do not make an `importante` mandatory (the reason of the first one), or
// null when one of them does: it names an acceptance criterion of the delivery (`criteria`) or an item of
// `review.focus.always` (`focus`, compared without case, accents or extra spaces).
function citationProblem(cite, { criteria, focus }) {
  if (cite.criterion) return criteria.has(cite.criterion) ? null : 'unknown_criterion';
  if (cite.focus) return focus.some((f) => normFocus(f) === normFocus(cite.focus)) ? null : 'unknown_focus';
  return 'malformed';
}
export function findingProblem(f, lists) {
  const problems = citesOf(f).map((c) => citationProblem(c, lists));
  return problems.includes(null) ? null : problems[0] ?? 'missing';
}

// The item to always look at that a finding cites, or null.
export const focusItem = (f, focus) => citesOf(f).find((c) => c.focus && !citationProblem(c, { focus }))?.focus ?? null;

// What an answer of mode enxuto makes of each finding. `conference`: null for a full round, or the
// findings under check, [{ id, severity }] (severity read from their task files). Returns
// { fixes, pending, residuals }, plus `open` (earlier findings still open that no check under `conference`
// answers; they create no task) when there is any, where
//   fixes: [{ finding, index } | { check }]: a `crítico` always; in a full round, an `importante`
//          (not `fora`) whose citation is valid; in a conferência, only a `crítico` (a new one or one
//          still open): the second fix wave exists only for a `crítico`;
//   residuals (conferência only): an open `importante` check, or a new `importante` with a valid
//          citation; the conductor rules on each one, in writing, and the run goes on;
//   pending: every other finding, with the reason (`fora`, `sugestao` or the citation problem).
// Throws VerdictError when a conferência answer misses a finding under check, repeats it or names
// one that is not under check.
export function leanOutcome(parsed, { criteria, focus, conference = null }) {
  const fixes = [];
  const pending = [];
  const residuals = [];
  if (conference) {
    const expected = new Map(conference.map((c) => [c.id, c]));
    const seen = new Set();
    // Without a `## Conferência`, the earlier findings that carry an expected ID answer for it.
    const checks = parsed.checks ?? (parsed.previous ?? []).filter((p) => p.resolved !== null && expected.has(p.id));
    for (const { id, resolved, location, text } of checks) {
      const c = { id, resolved, location, text };
      if (!expected.has(c.id) || seen.has(c.id)) throw new VerdictError({ key: 'verdict.reason.check_unknown', params: { id: c.id } });
      seen.add(c.id);
      if (c.resolved) continue;
      const original = expected.get(c.id);
      const mandatory = original.severity === 'crítico' || (original.severity === 'importante' && findingProblem(original, { criteria, focus }) === null);
      if (mandatory) fixes.push({ check: { ...c, severity: original.severity, ...withCites(citesOf(original)), original } });
      else residuals.push({ ref: c.id, severity: original.severity, location: c.location, text: c.text });
    }
    const missing = conference.map((c) => c.id).filter((id) => !seen.has(id));
    if (missing.length) throw new VerdictError({ key: 'verdict.reason.check_missing', params: { ids: missing.join(', ') } });
  } else if (parsed.verdict === 'aprovado' && openCheck(parsed)) throw new VerdictError({ key: 'verdict.reason.contradictory' });
  parsed.findings.forEach((f, i) => {
    const index = i + 1;
    if (f.severity === 'crítico') { fixes.push({ finding: f, index }); return; }
    if (f.severity === 'sugestão') { pending.push({ finding: index, severity: f.severity, reason: 'sugestao', text: f.text }); return; }
    if (f.impact === 'fora') { pending.push({ finding: index, severity: f.severity, reason: 'fora', text: f.text }); return; }
    const problem = findingProblem(f, { criteria, focus });
    if (problem) { pending.push({ finding: index, severity: f.severity, reason: problem, text: f.text }); return; }
    if (conference) residuals.push({ ref: `achado ${index}`, severity: f.severity, location: f.location, text: f.text, cite: citeText(f) });
    else fixes.push({ finding: f, index });
  });
  const checked = new Set((conference ?? []).map((c) => c.id));
  const open = earlierOf(parsed).filter((p) => stillOpen(p) && !checked.has(p.id));
  return { fixes, pending, residuals, ...(open.length ? { open } : {}) };
}
