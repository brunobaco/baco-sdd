// baco guard-tests: finds weakened, skipped or deleted tagged tests in a diff. A changed line counts
// for the tests enclosing it; a test ends at the LATER of its lexical end (balanced call) and its
// indentation end (see `closedBefore`), so when one reading is unsure the protection stays on.
import { existsSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { currentBranch, diffNames, diffPatch, git, isAncestor, mergeBase, refExists, revParse, showFile } from '../lib/git.mjs';
import { idsInTitle } from '../lib/junit.mjs';
import { readText } from '../lib/markdown.mjs';
import { readQa, qaPathFor } from '../lib/qa.mjs';
import { parseYamlSubset, resolveConfig } from '../lib/config.mjs';
import { globToRegExp } from '../lib/glob.mjs';
import { diffSpecs } from './spec-diff.mjs';

export const usage = 'baco guard-tests --base <ref> [--head HEAD] [--task-base <ref>] [--allow <ID>]... [--allow-untagged <path>]... [--allow-from-spec <spec.md>@<ref>]... [--json] [--cwd <dir>]';
export const needsRepo = true;

const SKIP_RES = [
  /\b(it|test|describe)(\.\w+)*\.(skip|only|todo|fixme|fail)\b/,
  /(?<![\w.$])(xit|xtest|xdescribe|fit|fdescribe)\s*\(/,
  /\b(testInfo|info|t|ctx|context)\.(skip|fixme|fail)\s*\(/,
];
const UNSAFE_ADDITIVE_CONTROL_RE = /\b(return|if|else|switch|try|catch|throw|break|continue)\b|\b(?:const|let|var|function)\s+(?:expect|assert|test|it)\b|\b(?:expect|assert|test|it)\s*=|\bprocess\.exit\s*\(/;
const ASSERTION_RE = /\b(expect|assert|assertEquals|assertEqual|assertStrictEqual|assertDeepStrictEqual|assertThrows|assertRejects)\s*\(|\.(toBe|toEqual|toStrictEqual|toContain|toContainText|toHaveCount|toHaveText|toHaveAttribute|toHaveURL|toBeVisible|toBeHidden|toBeTruthy|toBeFalsy|toMatch|toThrow|rejects|resolves)\b/;
export const BLOCKING_CODES = new Set([
  'TAGGED_TEST_WEAKENED',
  'TAGGED_TEST_CHANGED',
  'TAGGED_TEST_DELETED',
  'SKIP_ADDED',
  'UNTAGGED_ASSERTION_REMOVED',
  'CONFIG_TESTS_CHANGED',
  'CONFIG_PROVENANCE_CHANGED',
]);

// Lexical state at column 0 of each 0-based line: 'code', 'tpl' (inside template literal),
// or 'block' (inside a /* ... */ block comment). Used to verify pure comment edits fail-closed.
function lineLexStates(content) {
  if (content === null || content === undefined) return null;
  const lines = content.split('\n').map((l) => l.replace(/\r$/, ''));
  const states = [];
  const stack = [];
  let block = false;
  for (let li = 0; li < lines.length; li++) {
    states[li] = block ? 'block' : stack[stack.length - 1] === 'tpl' ? 'tpl' : 'code';
    const l = lines[li];
    let quote = null;
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      const top = stack[stack.length - 1];
      if (block) { if (c === '*' && l[i + 1] === '/') { block = false; i++; } continue; }
      if (top === 'tpl') {
        if (c === '\\') i++;
        else if (c === '`') stack.pop();
        else if (c === '$' && l[i + 1] === '{') { stack.push(0); i++; }
        continue;
      }
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
      if (c === '\\') { i++; continue; }
      if (c === '/' && l[i + 1] === '/') break;
      if (c === '/' && l[i + 1] === '*') { block = true; i++; continue; }
      if (c === '/' && simpleRegexStart(l, i)) {
        const end = regexEnd(l, i);
        if (end < l.length) { i = end; continue; }
      }
      if (c === "'" || c === '"') { quote = c; continue; }
      if (c === '`') { stack.push('tpl'); continue; }
      if (typeof top === 'number') {
        if (c === '{') stack[stack.length - 1]++;
        else if (c === '}') { if (top === 0) stack.pop(); else stack[stack.length - 1]--; }
      }
    }
  }
  return states;
}

// True strictly for a self-contained pure comment line (either `// ...` or single-line `/* ... */`
// starting in normal code state, or an interior line inside an existing `/* ... */` block comment
// that contains neither `/*` nor `*/`), touching zero executable code, zero assertions,
// zero [CT-*]/[CA-*] tags and zero skip markers.
function isPureSingleCommentLine(raw, stateAtStart) {
  if (idsInTitle(raw).length > 0 || SKIP_RES.some((re) => re.test(raw))) return false;
  if (stateAtStart === 'block') {
    return !raw.includes('/*') && !raw.includes('*/');
  }
  if (stateAtStart !== 'code') return false;
  const trimmed = raw.trim();
  if (trimmed.startsWith('//')) {
    return !trimmed.includes('/*') && !trimmed.includes('*/');
  }
  if (trimmed.startsWith('/*') && trimmed.endsWith('*/') && trimmed.length >= 4) {
    const inner = trimmed.slice(2, -2);
    return !inner.includes('/*') && !inner.includes('*/');
  }
  return false;
}

// True strictly when every line in a contiguous block (all '-' or all '+') consists exclusively
// of self-contained pure `//` lines or complete, balanced, self-contained `/* ... */` blocks,
// starting in 'code' state with zero tags and zero skip markers. Fails closed on any ambiguity.
function isPureCommentBlock(entries) {
  if (!entries.length) return true;
  let i = 0;
  while (i < entries.length) {
    const cur = entries[i];
    if (cur.stateAtStart === null || cur.stateAtStart === undefined) return false;
    if (idsInTitle(cur.code).length > 0 || SKIP_RES.some((re) => re.test(cur.code))) return false;
    if (isPureSingleCommentLine(cur.code, cur.stateAtStart)) { i++; continue; }
    const trimmed = cur.code.trim();
    if (cur.stateAtStart === 'code' && trimmed.startsWith('/*')) {
      const rest = trimmed.slice(2);
      if (rest.includes('/*') || rest.includes('*/')) return false;
      let j = i + 1;
      let closed = false;
      while (j < entries.length) {
        const next = entries[j];
        if (next.lineNo !== entries[j - 1].lineNo + 1) return false;
        if (next.stateAtStart !== 'block') return false;
        if (idsInTitle(next.code).length > 0 || SKIP_RES.some((re) => re.test(next.code))) return false;
        const nt = next.code.trim();
        if (nt.includes('/*')) return false;
        if (nt.endsWith('*/')) {
          if (nt.slice(0, -2).includes('*/')) return false;
          closed = true;
          j++;
          break;
        }
        if (nt.includes('*/')) return false;
        j++;
      }
      if (!closed) return false;
      i = j;
      continue;
    }
    return false;
  }
  return true;
}

// Checks one contiguous run of added lines inside a tagged test: block comments, strings, template
// literals, braces and parens must be balanced, and no short-circuiting control flow or assertion
// shadowing may appear in executable code. Fails closed on any ambiguity.
function isSafeAdditiveBlock(addedLines) {
  let block = false;
  let braces = 0;
  let parens = 0;
  let tplDepth = 0;
  const codeChunks = [];
  for (const raw of addedLines) {
    let quote = null;
    let code = '';
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (block) {
        if (c === '*' && raw[i + 1] === '/') { block = false; i++; }
        continue;
      }
      if (quote) {
        if (c === '\\') { i++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (tplDepth > 0) {
        if (c === '\\') { i++; continue; }
        if (c === '`') { tplDepth--; continue; }
        continue;
      }
      if (c === '/' && raw[i + 1] === '/') break;
      if (c === '/' && raw[i + 1] === '*') { block = true; i++; continue; }
      if (c === '*' && raw[i + 1] === '/') return false;
      if (c === "'" || c === '"') { quote = c; continue; }
      if (c === '`') { tplDepth++; continue; }
      if (c === '/' && simpleRegexStart(raw, i)) {
        const end = regexEnd(raw, i);
        if (end >= raw.length) return false;
        i = end;
        continue;
      }
      if (c === '{') braces++;
      else if (c === '}') { braces--; if (braces < 0) return false; }
      else if (c === '(') parens++;
      else if (c === ')') { parens--; if (parens < 0) return false; }
      code += c;
    }
    if (quote !== null) return false;
    codeChunks.push(code);
  }
  if (block || tplDepth !== 0 || braces !== 0 || parens !== 0) return false;
  return !UNSAFE_ADDITIVE_CONTROL_RE.test(codeChunks.join('\n'));
}

function lineHasAssertion(raw) {
  return ASSERTION_RE.test(raw.replace(/\/\/.*$/, ''));
}
const TEST_OPEN_RE = /\b(it|test|describe)(\.\w+)*\s*\(/;
const lastExt = (p) => { const b = String(p).split('/').pop(); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1) : ''; };
const indentOf = (l) => /^\s*/.exec(l)[0].length;

// Whether the `/` at `i` starts a regex literal rather than a division. Division only after a value:
// an identifier or number (not a keyword such as `return`), `)` or `]`. Anything else, the start of
// the line included, is read as a regex: a wrong guess then skips text, which leaves the test open.
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
function startsRegex(l, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(l[j])) j--;
  if (j < 0) return true;
  if (l[j] === ')' || l[j] === ']') return false;
  if (!/[\w$]/.test(l[j])) return true;
  let k = j;
  while (k > 0 && /[\w$]/.test(l[k - 1])) k--;
  return REGEX_AFTER_WORD.has(l.slice(k, j + 1));
}
// Index of the closing `/` of the regex literal opening at `i` (escapes and `[...]` classes read),
// or the end of the line when it is not closed there.
function regexEnd(l, i) {
  let inClass = false;
  for (let j = i + 1; j < l.length; j++) {
    const c = l[j];
    if (c === '\\') j++;
    else if (inClass) { if (c === ']') inClass = false; }
    else if (c === '[') inClass = true;
    else if (c === '/') return j;
  }
  return l.length;
}

// Index of the line where the test call opened on line `open` closes: its parentheses are counted
// from the `(` after the name, skipping strings, template text (but not `${ }` code inside it),
// regex literals, line and block comments and escaped characters. Infinity when it never closes (or the line has no
// call): the test then reaches the end of the file, which keeps the protection on.
function callEndLine(lines, open) {
  const m = TEST_OPEN_RE.exec(lines[open]);
  if (!m) return Infinity;
  let depth = 0;
  let block = false; // inside /* */
  let quote = null; // ' or " (a string never crosses a line)
  // Template nesting: 'tpl' is template text; a code frame counts its braces so `}` can close `${`.
  const stack = [{ kind: 'code', braces: 0 }];
  for (let li = open; li < lines.length; li++) {
    const l = lines[li];
    quote = null;
    for (let i = li === open ? m.index + m[0].length - 1 : 0; i < l.length; i++) {
      const c = l[i];
      const top = stack[stack.length - 1];
      if (block) { if (c === '*' && l[i + 1] === '/') { block = false; i++; } continue; }
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
      if (top.kind === 'tpl') {
        if (c === '\\') i++;
        else if (c === '`') stack.pop();
        else if (c === '$' && l[i + 1] === '{') { stack.push({ kind: 'code', braces: 0, expr: true }); i++; }
        continue;
      }
      if (c === '\\') { i++; continue; }
      if (c === '/' && l[i + 1] === '/') break;
      if (c === '/' && l[i + 1] === '*') { block = true; i++; continue; }
      if (c === '/' && startsRegex(l, i)) { i = regexEnd(l, i); continue; }
      if (c === "'" || c === '"') { quote = c; continue; }
      if (c === '`') { stack.push({ kind: 'tpl' }); continue; }
      if (c === '{') top.braces++;
      else if (c === '}') { if (top.expr && top.braces === 0) stack.pop(); else top.braces--; }
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return li;
    }
  }
  return Infinity;
}
// The simple scanner's own regex test, narrower than `startsRegex`: a `/` right after one of
// `( , = : [ ! & | ? { ;`, after `return`, or at the line start. Used only within one line.
function simpleRegexStart(l, i) {
  const before = l.slice(0, i).trimEnd();
  return before === '' || /[(,=:[!&|?{;]$/.test(before) || /(^|[^\w$])return$/.test(before);
}

// For each line from `open` on, whether it starts inside template text or a block comment. A simple
// scanner of its own (backticks with `${ }` nesting, block and line comments, quoted strings on a
// line, and a regex literal closed on the same line, so `/[/*]/` or `/`/` open nothing),
// deliberately without the regex-or-division guess of `callEndLine`, so one misreading cannot
// mislead both readings.
function insideText(lines, open) {
  const inside = [];
  const stack = []; // 'tpl' or a brace count of a `${ }` code part
  let block = false;
  for (let li = open; li < lines.length; li++) {
    inside[li] = block || stack[stack.length - 1] === 'tpl';
    const l = lines[li];
    let quote = null;
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      const top = stack[stack.length - 1];
      if (block) { if (c === '*' && l[i + 1] === '/') { block = false; i++; } continue; }
      if (top === 'tpl') {
        if (c === '\\') i++;
        else if (c === '`') stack.pop();
        else if (c === '$' && l[i + 1] === '{') { stack.push(0); i++; }
        continue;
      }
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
      if (c === '\\') { i++; continue; }
      if (c === '/' && l[i + 1] === '/') break;
      if (c === '/' && l[i + 1] === '*') { block = true; i++; continue; }
      if (c === '/' && simpleRegexStart(l, i)) {
        const end = regexEnd(l, i);
        if (end < l.length) { i = end; continue; } // no closing `/` on the line: a plain character
      }
      if (c === "'" || c === '"') { quote = c; continue; }
      if (c === '`') { stack.push('tpl'); continue; }
      if (typeof top === 'number') {
        if (c === '{') stack[stack.length - 1]++;
        else if (c === '}') { if (top === 0) stack.pop(); else stack[stack.length - 1]--; }
      }
    }
  }
  return inside;
}

// Index of the last line of the test opened on line `open`, by indentation, among the lines that do
// not start inside template text or a block comment: the first later line at the opener's
// indentation or less that starts with `})` or `)` (the usual closing of a test call), or with `}`
// and `,` once the callback has opened on an earlier line (`}, 10000);`, `}, { timeout });`); or,
// ending the test just before it, such a line that opens another test or describe or starts a
// declaration (`function`, `const`, `class`...: a one-line test followed by a helper). Other lines
// at that indentation (the `},` after an options object, before the callback) do not end it.
// Infinity when nothing ends it.
const TEST_START_RE = /^\s*(it|test|describe)(\.\w+)*\s*\(/;
const DECL_RE = /^\s*(export\s+)?(default\s+)?(async\s+)?(function|const|let|var|class)\b/;
const CALLBACK_RE = /=>\s*\{|\bfunction\b[^{]*\{/;
function indentEndLine(lines, open) {
  const indent = indentOf(lines[open]);
  const inside = insideText(lines, open);
  let callback = CALLBACK_RE.test(lines[open]);
  for (let j = open + 1; j < lines.length; j++) {
    const l = lines[j];
    if (inside[j]) continue;
    if (l.trim() !== '' && indentOf(l) <= indent) {
      if (/^\s*\}?\)/.test(l) || (callback && /^\s*\}\s*,/.test(l))) return j;
      if (TEST_START_RE.test(l) || DECL_RE.test(l)) return j - 1;
    }
    if (CALLBACK_RE.test(l)) callback = true;
  }
  return Infinity;
}

// Whether the test opened at index `open` has already ended before index `at`. Its end is the LATER
// of two independent readings, the lexical balance of the call (`callEndLine`) and the indentation
// rule (`indentEndLine`): a misreading in either one can only keep the test open longer, never cut
// its protection short. A helper written after the last test is outside it, since both agree.
const closedBefore = (lines, open, at) => Math.max(callEndLine(lines, open), indentEndLine(lines, open)) < at;

// IDs in the titles of the tests enclosing (1-based) `lineNo`: walk upward collecting test-opening
// lines with strictly smaller indentation whose call has not closed before the line (so a helper
// written after the last test is not attributed to it). Ancestors in `skip` (lines added by the
// diff) are ignored so a brand-new tagged test is not reported as a change.
function enclosingIds(content, lineNo, skip) {
  if (content === null || content === undefined) return [];
  const lines = content.split('\n').map((l) => l.replace(/\r$/, ''));
  const cur = lines[lineNo - 1];
  if (cur === undefined || cur.trim() === '') return [];
  let threshold = indentOf(cur);
  const ids = [];
  for (let i = lineNo - 2; i >= 0 && threshold > 0; i--) {
    const l = lines[i];
    if (l.trim() === '' || indentOf(l) >= threshold) continue;
    if (!TEST_OPEN_RE.test(l)) continue;
    threshold = indentOf(l);
    if (closedBefore(lines, i, lineNo - 1)) continue;
    if (!skip.has(i + 1)) for (const id of idsInTitle(l)) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export { globToRegExp };

// Scans a unified diff (git diff output). `line` is the line number in the head file for added
// lines and in the base file for removed lines. A deleted test file, or one renamed/moved from a
// test path to a non-test path, yields TAGGED_TEST_DELETED per ID (its removed lines are not also
// reported as TAGGED_TEST_CHANGED).
// A changed (removed or added) line is attributed to the tagged tests enclosing it, plus (for
// removed lines) the IDs on the line itself. `getContent(side, path)` ('base'|'head', path in that
// side's tree) supplies file text for the enclosing lookup; without it only the line's own IDs count.
export function scanTestDiff(patch, isTestFile, allowedIds, getContent = null, { allowUntagged = new Set() } = {}) {
  const findings = [];
  let path = null;
  let active = false;
  let deleted = false;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const deletedSeen = new Set();
  const addedLines = new Set();
  const cache = new Map();
  const stateCache = new Map();
  let oldPath = null;
  let hunk = 0;
  let fileTaggedEvents = new Map();
  let blockAddedById = new Map();
  let blockRemovedById = new Map();
  let blockForcedWeakById = new Set();
  const untaggedSeen = new Set();

  const content = (side, p) => {
    const key = `${side}\0${p}`;
    if (!cache.has(key)) cache.set(key, getContent ? getContent(side, p) : null);
    return cache.get(key);
  };
  const lexStateAt = (side, p, lineNo) => {
    const key = `${side}\0${p}`;
    if (!stateCache.has(key)) stateCache.set(key, lineLexStates(content(side, p)));
    const states = stateCache.get(key);
    return states ? (states[lineNo - 1] ?? null) : null;
  };
  const ensureTagged = (id) => {
    if (!fileTaggedEvents.has(id)) fileTaggedEvents.set(id, { weakened: false, firstWeakLine: null, firstExtLine: null });
    return fileTaggedEvents.get(id);
  };
  const markWeakened = (id, line) => {
    if (allowedIds.has(id)) return;
    const rec = ensureTagged(id);
    rec.weakened = true;
    if (rec.firstWeakLine === null) rec.firstWeakLine = line;
    blockForcedWeakById.add(id);
  };
  const recordBlockRemove = (id, lineNo, code, stateAtStart) => {
    if (allowedIds.has(id)) return;
    ensureTagged(id);
    if (!blockRemovedById.has(id)) blockRemovedById.set(id, []);
    blockRemovedById.get(id).push({ lineNo, code, stateAtStart });
  };
  const recordBlockAdd = (id, lineNo, code, stateAtStart) => {
    if (allowedIds.has(id)) return;
    ensureTagged(id);
    if (!blockAddedById.has(id)) blockAddedById.set(id, []);
    blockAddedById.get(id).push({ lineNo, code, stateAtStart });
  };
  const flushBlock = () => {
    const ids = new Set([...blockAddedById.keys(), ...blockRemovedById.keys()]);
    for (const id of ids) {
      const removed = blockRemovedById.get(id) ?? [];
      const added = blockAddedById.get(id) ?? [];
      const removedIsCommentOnly = isPureCommentBlock(removed);
      const addedIsCommentOnly = isPureCommentBlock(added);
      const addedSafe = !added.length || addedIsCommentOnly || isSafeAdditiveBlock(added.map((a) => a.code));
      if (blockForcedWeakById.has(id) || !removedIsCommentOnly || !addedSafe) {
        const rec = ensureTagged(id);
        rec.weakened = true;
        if (rec.firstWeakLine === null) rec.firstWeakLine = removed[0]?.lineNo ?? added[0]?.lineNo ?? null;
      } else if (added.length && !addedIsCommentOnly) {
        const rec = ensureTagged(id);
        if (rec.firstExtLine === null) rec.firstExtLine = added[0].lineNo;
      }
    }
    blockAddedById = new Map();
    blockRemovedById = new Map();
    blockForcedWeakById = new Set();
  };
  const flushFile = () => {
    flushBlock();
    if (path !== null) {
      for (const [id, rec] of fileTaggedEvents.entries()) {
        if (rec.weakened) findings.push({ code: 'TAGGED_TEST_WEAKENED', path, id, line: rec.firstWeakLine });
        else if (rec.firstExtLine !== null) findings.push({ code: 'TAGGED_TEST_EXTENDED', path, id, line: rec.firstExtLine });
      }
    }
    fileTaggedEvents = new Map();
  };

  let headerOpen = false;
  let skipOnly = false;
  const flagLeft = (p) => {
    const text = content('base', p);
    if (text === null || text === undefined) return;
    text.split('\n').forEach((l, i) => {
      for (const id of idsInTitle(l)) {
        if (allowedIds.has(id) || deletedSeen.has(`${p}\0${id}`)) continue;
        deletedSeen.add(`${p}\0${id}`);
        findings.push({ code: 'TAGGED_TEST_DELETED', path: p, id, line: i + 1 });
      }
    });
  };
  const closeHeader = () => {
    if (!headerOpen) return;
    headerOpen = false;
    const newIsTest = path !== null && isTestFile(path);
    const oldIsTest = oldPath !== null && oldPath !== path && isTestFile(oldPath);
    if (oldIsTest && !newIsTest) { flagLeft(oldPath); active = false; return; }
    if (oldIsTest && lastExt(oldPath) !== lastExt(path)) {
      flagLeft(oldPath); active = newIsTest; skipOnly = true; return;
    }
    active = newIsTest;
  };
  for (const raw of patch.split('\n')) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text.startsWith('diff --git ')) {
      closeHeader();
      flushFile();
      const m = /^diff --git a\/.* b\/(.*)$/.exec(text);
      path = m ? m[1] : null;
      active = false;
      skipOnly = false;
      headerOpen = true;
      deleted = false;
      inHunk = false;
      oldPath = path;
      addedLines.clear();
      hunk++;
      continue;
    }
    if (!inHunk) {
      if (text.startsWith('deleted file mode')) deleted = true;
      if (text.startsWith('rename from ')) oldPath = text.slice(12);
      if (text.startsWith('rename to ')) path = text.slice(10);
      const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (h) { closeHeader(); oldLine = Number(h[1]); newLine = Number(h[2]); inHunk = true; hunk++; }
      continue;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (h) { flushBlock(); oldLine = Number(h[1]); newLine = Number(h[2]); hunk++; continue; }
    const sign = text[0];
    if (sign === '+') {
      const code = text.slice(1);
      addedLines.add(newLine);
      if (active && SKIP_RES.some((re) => re.test(code))) findings.push({ code: 'SKIP_ADDED', path, line: newLine });
      if (active && !deleted && !skipOnly) {
        const st = lexStateAt('head', path, newLine);
        for (const id of enclosingIds(content('head', path), newLine, addedLines)) recordBlockAdd(id, newLine, code, st);
      }
      newLine++;
    } else if (sign === '-') {
      const code = text.slice(1);
      if (active && !skipOnly) {
        const lineIds = idsInTitle(code);
        for (const id of lineIds) {
          if (allowedIds.has(id)) continue;
          if (deleted) {
            if (deletedSeen.has(`${path}\0${id}`)) continue;
            deletedSeen.add(`${path}\0${id}`);
            findings.push({ code: 'TAGGED_TEST_DELETED', path, id, line: oldLine });
          } else markWeakened(id, oldLine);
        }
        const enc = !deleted ? enclosingIds(content('base', oldPath), oldLine, new Set()) : [];
        const st = enc.length ? lexStateAt('base', oldPath, oldLine) : null;
        for (const id of enc) recordBlockRemove(id, oldLine, code, st);
        if (!lineIds.length && !enc.length && !allowUntagged.has(path) && lineHasAssertion(code)) {
          const key = `${path}\0${hunk}`;
          if (!untaggedSeen.has(key)) {
            untaggedSeen.add(key);
            findings.push({ code: 'UNTAGGED_ASSERTION_REMOVED', path, id: null, line: oldLine });
          }
        }
      }
      oldLine++;
    } else if (sign === ' ') { flushBlock(); oldLine++; newLine++; }
  }
  closeHeader();
  flushFile();
  return findings;
}

const CONFIG_PATH = '.baco/config.yaml';
// Resolved `tests` section of a config file's text (null/absent -> defaults).
const testsSection = (text) => resolveConfig(text === null ? {} : parseYamlSubset(text)).tests;
// What decides which tests run and how: `tests`, `tests_quick` and `app.smoke`.
const testsSettings = (text) => {
  const c = resolveConfig(text === null ? {} : parseYamlSubset(text));
  return { tests: c.tests, tests_quick: c.tests_quick ?? null, smoke: c.app?.smoke ?? null };
};
// Resolved `provenance.ignore` (refused entries already dropped), order and duplicates aside.
const provenanceIgnore = (text) => [...resolveConfig(text === null ? {} : parseYamlSubset(text)).provenance.ignore].sort();

const list = (v) => (v === undefined ? [] : [].concat(v)).filter((x) => typeof x === 'string');

function allowedFromSpec(spec, ctx) {
  const at = spec.lastIndexOf('@');
  if (at <= 0 || at === spec.length - 1) return null;
  const specPath = spec.slice(0, at);
  const ref = spec.slice(at + 1);
  const abs = resolve(ctx.cwd, specPath);
  const headMd = readText(abs);
  const rel = relative(realpathSync(ctx.root), realpathSync(abs)).split(sep).join('/');
  const baseMd = showFile(ref, rel, ctx.cwd); // GitError on a bad ref
  const { modified, removed } = diffSpecs(baseMd, headMd);
  const ids = new Set([...modified, ...removed].filter((id) => id.startsWith('CA-')));
  const qaPath = qaPathFor(abs);
  if (ids.size && existsSync(qaPath)) {
    for (const s of readQa(qaPath).scenarios) if (s.contracts.some((c) => ids.has(c))) ids.add(s.id);
  }
  return ids;
}

// Findings of one range (from..head): config changes first, then the test diff.
function scanRange(from, fromText, head, headText, isTestFile, allowed, cwd, opts = {}) {
  const findings = [];
  if (fromText !== headText && JSON.stringify(testsSettings(fromText)) !== JSON.stringify(testsSettings(headText))) {
    findings.push({ code: 'CONFIG_TESTS_CHANGED', path: CONFIG_PATH, line: null });
  }
  if (fromText !== headText && JSON.stringify(provenanceIgnore(fromText)) !== JSON.stringify(provenanceIgnore(headText))) {
    findings.push({ code: 'CONFIG_PROVENANCE_CHANGED', path: CONFIG_PATH, line: null });
  }
  const changed = diffNames(from, head, cwd).some((f) => isTestFile(f.path) || (f.oldPath !== undefined && isTestFile(f.oldPath)));
  if (!changed) return findings;
  const getContent = (side, p) => showFile(side === 'base' ? from : head, p, cwd);
  return [...findings, ...scanTestDiff(diffPatch(from, head, null, cwd), isTestFile, allowed, getContent, opts)];
}

// Mode enxuto, an approved verdict after which only tests changed (merge-check and acceptance-report):
// `from` is an ancestor of `head`, every path changed between them (inside `pathspecs`, default the
// whole tree outside `<docs_root>/entregas/**`; renames count as both paths) is a test file by the
// `tests.patterns` committed at `from` and `head`, and the guard's scan of that
// range finds nothing, with no ID allowed. { ok: true, files } or { ok: false, reason: 'not_ancestor' |
// 'not_tests' | 'guard', files? }. That the changed tests pass is not proven here: the full battery on
// the tip and the current traces are their own conditions.
export function testOnlyChange({ from, head, root, config, pathspecs = null }) {
  if (!isAncestor(from, head, root)) return { ok: false, reason: 'not_ancestor' };
  const docsRoot = String(config.docs_root ?? 'docs').replace(/\/+$/, '');
  const specs = pathspecs ?? ['.', `:(exclude)${docsRoot}/entregas/**`];
  const out = git(['-c', 'core.quotepath=off', 'diff', '--name-only', '--no-renames', from, head, '--', ...specs], root);
  const files = out ? out.split('\n').filter(Boolean) : [];
  const fromText = showFile(from, CONFIG_PATH, root);
  const headText = showFile(head, CONFIG_PATH, root);
  const matchers = [...new Set([...testsSection(fromText).patterns, ...testsSection(headText).patterns])].map(globToRegExp);
  const isTestFile = (p) => matchers.some((re) => re.test(p));
  if (!files.every(isTestFile)) return { ok: false, reason: 'not_tests', files };
  const scan = scanRange(from, fromText, head, headText, isTestFile, new Set(), root);
  const blocking = scan.filter((f) => BLOCKING_CODES.has(f.code));
  if (blocking.length) return { ok: false, reason: 'guard', files, blocking };
  const extended = scan.filter((f) => f.code === 'TAGGED_TEST_EXTENDED');
  return { ok: true, files, ...(extended.length ? { extended } : {}) };
}

// Where the task started: merge-base of head with `--task-base`, or, without the flag, with the
// delivery branch `baco/ENT-NNN` when head is a task branch `baco/ENT-NNN-<TASK-ID>` and that
// delivery branch exists. Null when there is none; false for a malformed flag.
const TASK_BRANCH_RE = /^baco\/(ENT-\d+)-.+$/;
function taskStart(flag, head, cwd) {
  if (flag !== undefined) return typeof flag === 'string' ? mergeBase(head, flag, cwd) : false;
  const branch = head === 'HEAD' ? currentBranch(cwd) : head;
  const m = TASK_BRANCH_RE.exec(branch);
  if (!m || !refExists(`refs/heads/baco/${m[1]}`, cwd)) return null;
  return mergeBase(head, `baco/${m[1]}`, cwd);
}

export async function run(args, ctx) {
  const { base, head = 'HEAD' } = args.flags;
  if (typeof base !== 'string' || typeof head !== 'string') {
    return { code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] };
  }
  const allowed = new Set(list(args.flags.allow));
  const allowUntagged = new Set(list(args.flags['allow-untagged']));
  // Repeatable: the allowed IDs are the union of every spec's changed criteria (and their scenarios).
  const fromSpec = args.flags['allow-from-spec'];
  for (const spec of fromSpec === undefined ? [] : [].concat(fromSpec)) {
    const ids = typeof spec === 'string' ? allowedFromSpec(spec, ctx) : null;
    if (ids === null) return { code: 64, data: {}, messages: [{ key: 'guard.bad_allow_spec' }] };
    for (const id of ids) allowed.add(id);
  }
  const headText = showFile(head, CONFIG_PATH, ctx.cwd);
  const taskBase = taskStart(args.flags['task-base'], head, ctx.cwd);
  if (taskBase === false) return { code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] };
  const froms = taskBase && revParse(taskBase, ctx.cwd) !== revParse(base, ctx.cwd) ? [base, taskBase] : [base];
  const fromTexts = froms.map((ref) => showFile(ref, CONFIG_PATH, ctx.cwd));
  const patterns = [...new Set([...fromTexts.flatMap((t) => testsSection(t).patterns), ...ctx.config.tests.patterns])];
  const matchers = patterns.map(globToRegExp);
  const isTestFile = (p) => matchers.some((re) => re.test(p));
  const findings = [];
  const seen = new Set();
  froms.forEach((from, i) => {
    const found = scanRange(from, fromTexts[i], head, headText, isTestFile, allowed, ctx.cwd, { allowUntagged });
    const keyOf = (f) => (f.code === 'SKIP_ADDED' || f.code === 'UNTAGGED_ASSERTION_REMOVED' ? `${f.code}\0${f.path}\0${f.line}` : `${f.code}\0${f.path}\0${f.id ?? ''}`);
    const fresh = found.filter((f) => !seen.has(keyOf(f)));
    for (const f of found) seen.add(keyOf(f));
    findings.push(...fresh);
  });
  const blocking = findings.filter((f) => BLOCKING_CODES.has(f.code));
  const messages = [{ key: 'guard.summary', params: { base, head, count: blocking.length } }];
  if (taskBase) messages.push({ key: 'guard.task_base', params: { ref: taskBase.slice(0, 12) } });
  if (!blocking.length) messages.push({ key: 'guard.ok' });
  for (const f of findings) messages.push({ key: `guard.finding.${f.code}`, params: { path: f.path, id: f.id ?? '', line: f.line ?? '-' } });
  if (blocking.length) messages.push({ key: 'guard.gate' });
  return { code: blocking.length ? 2 : 0, data: { findings, blocking, taskBase: taskBase || null }, messages };
}
