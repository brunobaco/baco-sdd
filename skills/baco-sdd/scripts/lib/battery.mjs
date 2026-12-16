// The full battery stamp extended by diff (`run-tests --affected`): which code changed between two
// commits, which changes always need the whole battery (tests.full_paths), and whether a stamp's
// chain of extensions still holds. Shared by run-tests (writes and reuses the stamp) and merge-check.
import { spawnSync } from 'node:child_process';
import { globToRegExp } from './glob.mjs';

export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

// Pathspecs of what counts as code for the battery: everything except the delivery records
// (<docs_root>/entregas/**) and the Markdown documents under <docs_root> (specs, QA files, plans).
// Markdown elsewhere may be read by the code or a test (a prompt, a fixture), so it counts.
export function codePathspecs(config) {
  const docsRoot = String(config?.docs_root ?? 'docs').replace(/\/+$/, '') || 'docs';
  return ['.', `:(exclude)${docsRoot}/entregas/**`, `:(exclude,glob)${docsRoot}/**/*.md`];
}

// A glob matches the whole repo-relative path; an entry without wildcards also covers everything
// under it (a folder), as git does for a pathspec.
export function fullPathMatches(path, globs) {
  return (globs ?? []).some((g) => {
    const entry = String(g);
    if (!/[*?{]/.test(entry)) return path === entry || path.startsWith(`${entry}/`);
    return globToRegExp(entry).test(path);
  });
}

// Code files changed from `base` to `head` (codePathspecs), renames split into a deletion and an
// addition: [{ status, path }] sorted by path, or null when git cannot tell.
export function codeChanges(root, base, head, config) {
  const r = spawnSync('git', ['diff', '--name-status', '--no-renames', '-z', base, head, '--', ...codePathspecs(config)], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.status !== 0) return null;
  const parts = r.stdout.split('\0').filter((x) => x !== '');
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i][0], path: parts[i + 1] });
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const commitExists = (root, sha) => spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: root, stdio: 'ignore' }).status === 0;

// Whether the stamp's extensions form an unbroken chain from the battery head. Each extension must
// start where the previous one (or the battery) ended, end on a commit that exists, have passed in
// every layer of the battery, and record exactly the code files git sees between its two heads, none
// of them deleted and none matching the current tests.full_paths. Returns { ok: true, head,
// extensions } (head: the last extended commit, the battery head with no extension) or { ok: false,
// reason, index }.
export function extensionChain(root, stamp, config) {
  const list = stamp?.extensions;
  if (list === undefined) return { ok: true, head: stamp?.head ?? null, extensions: [] };
  if (!Array.isArray(list)) return { ok: false, reason: 'not_a_list', index: 0 };
  const layers = (Array.isArray(stamp.layers) ? stamp.layers : []).map((l) => l?.layer);
  const fullPaths = config?.tests?.full_paths ?? [];
  let head = stamp.head;
  for (const [index, ext] of list.entries()) {
    const fail = (reason) => ({ ok: false, reason, index });
    if (!ext || typeof ext !== 'object') return fail('shape');
    if (ext.base !== head) return fail('base');
    if (typeof ext.head !== 'string' || !SHA_RE.test(ext.head) || !commitExists(root, ext.head)) return fail('head');
    if (ext.passed !== true || !Array.isArray(ext.layers) || !Array.isArray(ext.files)) return fail('shape');
    const ran = new Set();
    for (const l of ext.layers) {
      if (l?.exit !== 0 || ran.has(l.layer) || !Array.isArray(l.passed) ||
          !Array.isArray(l.failed) || l.failed.length ||
          !Array.isArray(l.reports) || !l.reports.some(r => typeof r === 'string' && r.trim())) return fail('layers');
      ran.add(l.layer);
    }
    if (!layers.length || layers.some(l => !ran.has(l))) return fail('layers');
    const changes = codeChanges(root, ext.base, ext.head, config);
    if (changes === null) return fail('git');
    const real = changes.map((c) => c.path);
    const recorded = [...ext.files].map(String).sort();
    if (real.length !== recorded.length || real.some((p, i) => p !== recorded[i])) return fail('files');
    if (changes.some((c) => c.status === 'D') || real.some((p) => fullPathMatches(p, fullPaths))) return fail('full_paths');
    head = ext.head;
  }
  return { ok: true, head, extensions: list };
}

// Index the latest proof per failure. A list of names alone only proves a
// failure whose original report did not identify a file.
export function resolvedByExtensions(extensions) {
  const out = new Map();
  for (const ext of extensions ?? []) {
    for (const l of Array.isArray(ext?.layers) ? ext.layers : []) {
      if (l?.exit !== 0 || !Array.isArray(l.passed)) continue;
      for (const name of l.passed) if (typeof name === 'string') out.set(`${l.layer}\0${name}\0`, ext);
      for (const f of Array.isArray(l.resolved) ? l.resolved : []) {
        if (f?.file && l.passed.includes(f.name)) out.set(`${l.layer}\0${f.name}\0${f.file}`, ext);
      }
    }
  }
  return out;
}
