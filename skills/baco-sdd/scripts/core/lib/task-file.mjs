// What a task file (`tarefas/<ID>.md`) says about its issue and the board, and the rows the engine
// writes in it.
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fold, tables } from './markdown.mjs';
import { git, refExists } from './git.mjs';
import { globToRegExp } from './glob.mjs';
import { ISSUE_URL } from './github-issues.mjs';
import { normFile } from './junit.mjs';
import { safePath } from './delivery-work.mjs';

export const CORRECTION = /^(FIX|INT)-/;
export const clean = (s) => String(s ?? '').replace(/[`*]/g, '').trim().replace(/^_+|_+$/g, '');
const keyOf = (row) => fold(clean(row.cells[0]));

// Every issue of a task file, in order: the URL of the row `| Issue | <url> |` first, then each issue
// of the rows `| Issues relacionadas | ... |` (a task born from several issues, references/issue.md,
// section 6), as full URLs or `#N` separated by commas or spaces (backticks, angle brackets or a
// markdown link around each allowed). `#N` resolves against the repository of the `| Issue |` URL;
// without that URL it is skipped. Duplicates are dropped. [] when the task was not published to GitHub.
export function taskIssues(md) {
  let main = null;
  const related = [];
  for (const tb of tables(md)) {
    for (const r of tb.rows) {
      const key = keyOf(r);
      const text = r.cells.slice(1).join(' ');
      if (key === 'issue') {
        const m = ISSUE_URL.exec(text);
        if (m && !main) main = m[0];
      } else if (/^issues? relacionadas?$/.test(key)) {
        related.push(text.replace(/\[[^\]]*\]\(([^)]*)\)/g, ' $1 ')); // a link counts by its target
      }
    }
  }
  const repo = main ? main.replace(/\/issues\/\d+$/, '') : null;
  const urls = main ? [main] : [];
  const token = new RegExp(`(${ISSUE_URL.source})|(?:^|[^\\w/&])#(\\d+)\\b`, 'g');
  for (const text of related) {
    for (const m of text.matchAll(token)) {
      const url = m[1] ?? (repo ? `${repo}/issues/${m[2]}` : null);
      if (url && !urls.includes(url)) urls.push(url);
    }
  }
  return urls;
}

// The first issue of a task file (the `| Issue |` row); null when there is none.
export function taskIssue(md) {
  return taskIssues(md)[0] ?? null;
}

// True when a correction opts out of the board (`| Quadro | fora ... |`): no issue and no card.
export function skipBoard(md) {
  return tables(md).some((tb) => tb.rows.some((r) => keyOf(r) === 'quadro' && /^(fora|nao|off)\b/.test(fold(clean(r.cells.slice(1).join(' '))))));
}

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|\.(?:test|spec)\.[^./]+$/i;
const PATH_LIKE = /\/|\.[A-Za-z0-9]{1,8}$/;

// The paths in a free text list (`src/a.js:12, tests/b.test.js`): [] when nothing in it looks like one.
function pathsIn(text) {
  const words = [];
  for (const part of String(text ?? '').replace(/[`<>]/g, '').split(/[,;]/)) {
    const tokens = part.trim().split(/\s+/).map((w) => w.replace(/^[("']+|[)"'.:]+$/g, '').replace(/:\d+(?:[-:]\d+)*$/, '')).filter(Boolean);
    words.push(...(tokens.length === 1 ? tokens : tokens.filter((w) => PATH_LIKE.test(w))));
  }
  return words.some((w) => PATH_LIKE.test(w)) ? words : [];
}

// True when every file of a correction is a test, by the usual names or by the project's `tests.patterns`:
// the row `Arquivos prováveis` when it names real paths, else the line `Local`. No path at all counts as
// product.
export function testOnlyCorrection(md, config = {}) {
  const row = tables(md).flatMap((tb) => tb.rows).find((r) => keyOf(r) === 'arquivos provaveis');
  let files = pathsIn(row?.cells.slice(1).join(' '));
  if (!files.length) files = pathsIn(/^\s*[-*]\s*(?:\*\*)?\s*Local\s*(?:\*\*)?\s*:\s*(?:\*\*)?(.*)$/im.exec(String(md))?.[1]);
  const tests = [TEST_FILE, ...(config.tests?.patterns ?? []).map(globToRegExp)];
  return files.length > 0 && files.map(normFile).every((f) => tests.some((re) => re.test(f)));
}

// The integration and main branches that exist here, local and `origin/`.
export function targetRefs(root, config) {
  return [config.branches?.integration, config.branches?.main]
    .filter((b) => typeof b === 'string' && b)
    .flatMap((b) => [`refs/heads/${b}`, `refs/remotes/origin/${b}`])
    .filter((r) => refExists(r, root));
}

// Ids whose task file is already in the tree of the integration or main branch: delivered work.
export function landedTasks(root, config, tasksDir) {
  const out = new Set();
  const dir = `${relative(root, tasksDir).split(sep).join('/')}/`;
  for (const ref of targetRefs(root, config)) {
    for (const path of git(['ls-tree', '--full-tree', '--name-only', '-z', ref, dir], root).split('\0')) {
      const m = /\/([A-Z]+-\d+)\.md$/.exec(path);
      if (m) out.add(m[1]);
    }
  }
  return out;
}

// The file with the row `| <field> | <value> |`: in place of an existing row that says nothing (`filled` tells
// what counts: an address), else after it or after `| Branch |`, else at the end of the first table, else in
// a small table at the end of the file.
export function withRow(text, field, value, filled = /https?:/i) {
  const lines = String(text).split('\n');
  const all = tables(text);
  const rows = all.flatMap((tb) => tb.rows);
  const row = `| ${field} | ${value} |`;
  const existing = rows.find((r) => keyOf(r) === fold(field));
  const put = (at, drop) => {
    const cr = lines[at - 1].endsWith('\r') ? '\r' : '';
    lines.splice(at - drop, drop, row + cr);
    return lines.join('\n');
  };
  if (existing && !filled.test(existing.cells.slice(1).join(' '))) return put(existing.line, 1);
  const anchor = existing ?? rows.find((r) => keyOf(r) === 'branch');
  if (anchor) return put(anchor.line, 0);
  if (all.length) return put(all[0].rows.at(-1)?.line ?? all[0].line + 1, 0);
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  return [String(text).trimEnd(), '', '| Campo | Valor |', '|---|---|', row, ''].join(eol);
}

// Written aside and renamed in, so a reader never sees half a file.
export function writeAtomic(path, text) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: statSync(path).mode & 0o777 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// Records the issue in the task file. A row that already names an issue is never replaced.
export function writeIssueRow(root, path, url) {
  if (!safePath(root, path)) throw new Error('unsafe path');
  const text = readFileSync(path, 'utf8');
  if (taskIssue(text)) return false;
  writeAtomic(path, withRow(text, 'Issue', url));
  return true;
}
