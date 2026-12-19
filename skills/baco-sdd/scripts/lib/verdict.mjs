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
const SEV_TOKEN = /\[\s*[^\]]*\]/;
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

// `[cita: CA-001]` names the acceptance criterion a finding breaks; `[cita: foco: <item>]` names an
// item of `review.focus.always`. Anything else inside is kept as `{ invalid }` (mode enxuto then keeps
// the finding on record, never as a fix).
const CITE_PREFIX = /^\[cita\s*:/i;
export function parseCite(inner) {
  const text = inner.trim();
  const focus = /^foco\s*:\s*(.+)$/i.exec(text);
  if (focus) return { focus: focus[1].trim() };
  const id = parseId(text.toUpperCase());
  if (id && id.kind === 'CA') return { criterion: id.id };
  return { invalid: text };
}

function parseFinding(line) {
  const bad = () => new VerdictError({ key: 'verdict.reason.malformed_finding', params: { line: line.trim() } });
  const body = line.replace(BULLET, '');
  const m = /^[\s*_`]*\[\s*([^\]]*?)\s*\][\s*_`]*(.*?)\s*$/.exec(body);
  const severity = m && SEVERITIES[fold(m[1])];
  if (!severity) throw bad();
  let rest = m[2];
  let impact;
  let cite;
  // The impact and the citation markers come right after the severity, in either order, once each.
  for (;;) {
    if (IMPACT_PREFIX.test(rest)) {
      if (impact !== undefined) throw bad();
      const marker = /^\[impacto\s*:\s*([^\]]*)\][\s*_\x60]*(.*)$/i.exec(rest);
      impact = marker && fold(marker[1].trim());
      if (!IMPACTS.has(impact)) throw bad();
      if (severity === 'crítico' && impact === 'fora') {
        throw new VerdictError({ key: 'verdict.reason.inconsistent_impact', params: { severity, impact } });
      }
      // A `sugestão` never asks for a fix, whatever label the reviewer gave it: it is read as `fora`,
      // so no reader (fix class, required fix, mode enxuto) takes it for a material finding.
      if (severity === 'sugestão') impact = 'fora';
      rest = marker[2];
    } else if (CITE_PREFIX.test(rest)) {
      if (cite !== undefined) throw bad();
      const marker = /^\[cita\s*:([^\]]*)\][\s*_\x60]*(.*)$/i.exec(rest);
      if (!marker) throw bad();
      cite = parseCite(marker[1]);
      rest = marker[2];
    } else break;
  }
  const { location, text } = locationAndText(rest);
  if (!text) throw bad();
  return { severity, ...(impact ? { impact } : {}), ...(cite ? { cite } : {}), location, text };
}

// Location and text after the leading tokens of a line: `path:12 - text`, `- text` or `text`.
function locationAndText(rest) {
  const withLoc = /^(\S+)\s+[—–-]\s+(.+)$/.exec(rest);
  const noLoc = /^[—–-]\s*(.+)$/.exec(rest);
  if (withLoc && looksLikeLocation(strip(withLoc[1]))) return { location: strip(withLoc[1]), text: withLoc[2].trim() };
  return { location: null, text: (noLoc ? noLoc[1] : rest).trim() };
}

// A conferência line: `- [resolvido] FIX-01 path:12 - evidence` or `- [não resolvido] FIX-01 - what fails`.
const CHECK_ID = /^(?:FIX|INT|CI|T)-\d+$/;
function parseCheck(line) {
  const bad = () => new VerdictError({ key: 'verdict.reason.malformed_check', params: { line: line.trim() } });
  const m = /^[\s*_`]*\[\s*([^\]]*?)\s*\][\s*_`]*(\S+)\s*(.*?)\s*$/.exec(line.replace(BULLET, ''));
  if (!m) throw bad();
  const state = fold(m[1]).replace(/\s+/g, ' ');
  if (state !== 'resolvido' && state !== 'nao resolvido') throw bad();
  const id = strip(m[2]).toUpperCase();
  if (!CHECK_ID.test(id)) throw bad();
  const { location, text } = locationAndText(m[3]);
  if (!text) throw bad();
  return { id, resolved: state === 'resolvido', location, text };
}

// The section a heading (or a bare label line) opens: findings, the conferência of earlier findings,
// observations out of scope, or another section (null).
function sectionOf(label) {
  if (/^achados(?![a-z])/.test(label)) return 'findings';
  if (/^conferencia(?![a-z])/.test(label)) return 'checks';
  if (/^fora do escopo(?![a-z])/.test(label)) return 'outOfScope';
  return null;
}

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
// their section is present.
export function parseVerdict(md, { requireImpact = false, lean = false } = {}) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  let verdict = null;
  let section = null;
  const findings = [];
  let checks = null;
  let outOfScope = null;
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
    const bareSection = !BULLET.test(line) && /^achados(\s*[(\[]?\s*\d*\s*[)\]]?)?$/.test(label);
    if (isHeading || bareSection) {
      section = sectionOf(label);
      if (section === 'checks' && checks === null) checks = [];
      if (section === 'outOfScope' && outOfScope === null) outOfScope = [];
      continue;
    }
    if (section === 'checks') {
      if (BULLET.test(line)) checks.push(parseCheck(line));
      continue;
    }
    if (section === 'outOfScope') {
      const note = line.replace(BULLET, '').trim();
      if (BULLET.test(line) && note) outOfScope.push(note);
      continue;
    }
    if (section !== 'findings') continue;
    if (!SEV_TOKEN.test(line)) {
      if (unbracketedSeverity(line)) throw new VerdictError({ key: 'verdict.reason.malformed_finding', params: { line: line.trim() } });
      continue;
    }
    const finding = parseFinding(line);
    if (requireImpact && finding.severity === 'importante' && !finding.impact) {
      throw new VerdictError({ key: 'verdict.reason.missing_impact', params: { line: line.trim() } });
    }
    findings.push(finding);
  }
  if (verdict === null) throw new VerdictError({ key: 'verdict.reason.no_line' });
  const open = (checks ?? []).filter((c) => !c.resolved).length;
  if (verdict !== 'aprovado' && findings.length + open === 0) throw new VerdictError({ key: 'verdict.reason.no_findings', params: { verdict } });
  const extra = { ...(checks ? { checks } : {}), ...(outOfScope ? { outOfScope } : {}) };
  if (lean) {
    if (verdict === 'aprovado' && findings.some((f) => f.severity === 'crítico')) throw new VerdictError({ key: 'verdict.reason.contradictory' });
    return { verdict, findings, ...extra };
  }
  const hasFix = findings.some(requiresFix);
  if (verdict === 'aprovado' && hasFix) throw new VerdictError({ key: 'verdict.reason.contradictory' });
  if (verdict !== 'aprovado' && !hasFix && (requireImpact || findings.some((f) => f.impact))) {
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

// Why a citation does not make an `importante` mandatory, or null when it does: it names an acceptance
// criterion of the delivery (`criteria`) or an item of `review.focus.always` (`focus`, compared without
// case, accents or extra spaces).
export function citationProblem(cite, { criteria, focus }) {
  if (!cite) return 'missing';
  if (cite.criterion) return criteria.has(cite.criterion) ? null : 'unknown_criterion';
  if (cite.focus) return focus.some((f) => normFocus(f) === normFocus(cite.focus)) ? null : 'unknown_focus';
  return 'malformed';
}

// Text of a citation as written back into a fix task: `CA-001` or `foco: <item>`.
export const citeText = (cite) => (cite?.criterion ?? (cite?.focus ? `foco: ${cite.focus}` : ''));

// What an answer of mode enxuto makes of each finding. `conference`: null for a full round, or the
// findings under check, [{ id, severity }] (severity read from their task files). Returns
// { fixes, pending, residuals } where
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
    for (const c of parsed.checks ?? []) {
      if (!expected.has(c.id) || seen.has(c.id)) throw new VerdictError({ key: 'verdict.reason.check_unknown', params: { id: c.id } });
      seen.add(c.id);
      if (c.resolved) continue;
      const original = expected.get(c.id);
      const parsedCite = typeof original.cite === 'string' && original.cite.trim() ? parseCite(original.cite) : original.cite;
      const mandatory = original.severity === 'crítico' || (original.severity === 'importante' && citationProblem(parsedCite, { criteria, focus }) === null);
      if (mandatory) fixes.push({ check: { ...c, severity: original.severity, ...(parsedCite ? { cite: parsedCite } : {}), original } });
      else residuals.push({ ref: c.id, severity: original.severity, location: c.location, text: c.text });
    }
    const missing = conference.map((c) => c.id).filter((id) => !seen.has(id));
    if (missing.length) throw new VerdictError({ key: 'verdict.reason.check_missing', params: { ids: missing.join(', ') } });
  }
  parsed.findings.forEach((f, i) => {
    const index = i + 1;
    if (f.severity === 'crítico') { fixes.push({ finding: f, index }); return; }
    if (f.severity === 'sugestão') { pending.push({ finding: index, severity: f.severity, reason: 'sugestao', text: f.text }); return; }
    if (f.impact === 'fora') { pending.push({ finding: index, severity: f.severity, reason: 'fora', text: f.text }); return; }
    const problem = citationProblem(f.cite, { criteria, focus });
    if (problem) { pending.push({ finding: index, severity: f.severity, reason: problem, text: f.text }); return; }
    if (conference) residuals.push({ ref: `achado ${index}`, severity: f.severity, location: f.location, text: f.text, cite: citeText(f.cite) });
    else fixes.push({ finding: f, index });
  });
  return { fixes, pending, residuals };
}
