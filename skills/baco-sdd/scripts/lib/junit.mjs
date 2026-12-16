import { ID_RE } from './ids.mjs';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
  if (e[0] === '#') {
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    try { return String.fromCodePoint(cp); } catch { return m; }
  }
  return ENTITIES[e];
});

function attrs(src) {
  const out = {};
  for (const m of src.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[2] ?? m[3] ?? '');
  return out;
}

// Remove CDATA, comments and <system-out>/<system-err> so their text is never scanned as markup.
const strip = (xml) => xml
  .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<system-(out|err)\b[^>]*?\/>/g, '')
  .replace(/<system-(out|err)\b[^>]*>[\s\S]*?<\/system-\1>/g, '');

export function parseJUnit(xml) {
  const src = strip(String(xml ?? ''));
  const out = [];
  const re = /<testcase\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/)?>/g;
  let m;
  while ((m = re.exec(src))) {
    const a = attrs(m[1]);
    let body = '';
    if (!m[2]) {
      const end = src.indexOf('</testcase>', re.lastIndex);
      body = end === -1 ? '' : src.slice(re.lastIndex, end);
      if (end !== -1) re.lastIndex = end + '</testcase>'.length;
    }
    let status = 'passed';
    let message = null;
    const child = /<(failure|error|skipped)\b((?:"[^"]*"|'[^']*'|[^>"'])*?)\/?>/.exec(body);
    if (child) {
      status = child[1] === 'skipped' ? 'skipped' : 'failed';
      message = attrs(child[2]).message ?? null;
    }
    out.push({ name: a.name ?? '', classname: a.classname ?? '', file: a.file ?? null, status, message });
  }
  return out;
}

// Report files that `run-tests --affected` adds beside the complete battery reports, numbered by
// extension: `.baco-extension-NNN@<layer>@<file>.xml`.
export const EXTENSION_REPORT = /^\.baco-extension-(\d+)@/;
const FILTERED_REPORT = /^\.baco-filtered-/;
const baseName = (file) => String(file).split(/[\\/]/).pop();

// Cases of several report files read together ([{ file, cases }]). A test run by a later extension
// of the battery replaces, by test name, the cases of the complete reports and of earlier
// extensions; the reports of a filtered run (`.baco-filtered-*`) are never replaced, so an adverse
// filtered result still counts. Without extension reports, every case is kept.
export function mergeReportCases(reports) {
  const ext = (file) => { const m = EXTENSION_REPORT.exec(baseName(file)); return m ? Number(m[1]) : null; };
  const latest = new Map();
  for (const r of reports) {
    const n = ext(r.file);
    if (n === null) continue;
    for (const c of r.cases) latest.set(c.name, Math.max(latest.get(c.name) ?? n, n));
  }
  if (!latest.size) return reports.flatMap((r) => r.cases);
  return reports.flatMap((r) => {
    if (FILTERED_REPORT.test(baseName(r.file))) return r.cases;
    const n = ext(r.file);
    return r.cases.filter((c) => !latest.has(c.name) || n === latest.get(c.name));
  });
}

// IDs inside [...] brackets only.
export function idsInTitle(name) {
  const ids = [];
  for (const b of String(name).matchAll(/\[([^\]]*)\]/g)) {
    for (const m of b[1].matchAll(ID_RE)) if (!ids.includes(m[0])) ids.push(m[0]);
  }
  return ids;
}
