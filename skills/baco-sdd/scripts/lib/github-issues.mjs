// Everything the engine does with GitHub issues, in one place for `board`, `fix-wave` and
// `publish-tasks`: run gh, find the issue a task already has, create it, link it to its parent.
import { spawnSync } from 'node:child_process';
import { t } from './messages.mjs';

export const ISSUE_URL = /https:\/\/github\.com\/[^\s/<>()`|\]]+\/[^\s/<>()`|\]]+\/issues\/\d+/;

// Runs gh (BACO_GH overrides the binary). `error` is the last line gh printed, or why it did not run.
export function gh(args, root) {
  const r = spawnSync(process.env.BACO_GH || 'gh', args, { cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { ok: false, error: r.error.message, stdout: '' };
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout || '').trim().split('\n').pop() || `exit ${r.status ?? r.signal}`, stdout: r.stdout ?? '' };
  return { ok: true, stdout: r.stdout ?? '' };
}

export function parseIssueUrl(url) {
  const m = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)/.exec(String(url ?? '').trim());
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null;
}
export const repoOf = (url) => { const p = parseIssueUrl(url); return p ? `${p.owner}/${p.repo}` : null; };

// The identity of a task on GitHub. It goes in the issue body as a hidden marker, so an edited title or
// a lost local record never leads to a second issue.
export const issueKey = (parentUrl, ent, id) => `${parentUrl}/${ent}/${id}`;
export const issueMarker = (key) => `<!-- baco-board: ${key} -->`;

// Cuts a title at a word boundary; a cut never leaves a lone backtick or asterisk behind.
export function cutTitle(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const at = s.lastIndexOf(' ', max);
  let out = at > 0 ? s.slice(0, at) : s.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  const dropLast = (re) => {
    const all = [...out.matchAll(re)];
    if (all.length % 2) { const m = all.at(-1); out = out.slice(0, m.index) + out.slice(m.index + m[0].length); }
  };
  dropLast(/`/g);
  dropLast(/\*\*/g);
  dropLast(/(?<!\*)\*(?=[^\s*])|(?<=[^\s*])\*(?!\*)/g);
  return out.replace(/\s+/g, ' ').replace(/[\s,;:([-]+$/, '').trim();
}

// Every issue of the repository, open or closed. Without `--search`: the search index lags behind, and
// an issue created seconds ago would be missed and created again.
export function listIssues(repo, root) {
  const r = gh(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '1000', '--json', 'url,title,body'], root);
  if (!r.ok) return { ok: false, error: r.error, issues: [] };
  try {
    const issues = JSON.parse(r.stdout);
    if (!Array.isArray(issues)) throw new Error('unexpected answer');
    return { ok: true, issues };
  } catch (e) {
    return { ok: false, error: `issue list: ${e.message}`, issues: [] };
  }
}

// The issue of a task: by its marker first, then by a title that starts with `ENT-NNN <ID>`.
export function findIssue(issues, { parentUrl, ent, id }) {
  const marker = issueMarker(issueKey(parentUrl, ent, id));
  const title = new RegExp(`^${ent}\\s+${id}(?![\\w-])`);
  const hit = issues.find((i) => String(i?.body ?? '').includes(marker)) ?? issues.find((i) => title.test(String(i?.title ?? '')));
  return hit?.url ?? null;
}

export function createIssue({ repo, title, body }, root) {
  const r = gh(['issue', 'create', '--repo', repo, '--title', title, '--body', body], root);
  if (!r.ok) return { url: null, error: r.error };
  const url = ISSUE_URL.exec(r.stdout)?.[0] ?? null;
  return url ? { url } : { url: null, error: 'gh returned no issue URL' };
}

export function correctionTitle(ent, ids, heading) {
  const what = heading || (ids.length > 1 ? ids.join(', ') : '');
  return cutTitle(`${ent} ${ids[0]}${what ? ` | ${what}` : ''}`, 200);
}

// The issue of one or more corrections (a fix group shares one), with one marker per correction.
export function createCorrectionIssue({ ent, ids, heading, files, parentUrl, lang }, root) {
  return createIssue({
    repo: repoOf(parentUrl),
    title: correctionTitle(ent, ids, heading),
    body: [
      t(lang, 'issue.correction', { ent, ids: ids.join(', ') }),
      t(lang, 'issue.parent', { url: parentUrl }),
      '',
      ...files.map((f) => `- \`${f}\``),
      '',
      ...ids.map((id) => issueMarker(issueKey(parentUrl, ent, id))),
    ].join('\n'),
  }, root);
}

// Links `childUrl` as a sub-issue of `parentUrl` (same repository). An existing link counts as done.
export function linkSubIssue(parentUrl, childUrl, root) {
  const parent = parseIssueUrl(parentUrl);
  const child = parseIssueUrl(childUrl);
  if (!parent || !child || repoOf(parentUrl) !== repoOf(childUrl)) return { ok: false, error: 'the issues are in different repositories' };
  const id = gh(['api', `repos/${child.owner}/${child.repo}/issues/${child.number}`, '--jq', '.id'], root);
  if (!id.ok) return { ok: false, error: id.error };
  if (!/^\d+$/.test(id.stdout.trim())) return { ok: false, error: 'gh returned no issue id' };
  const linked = gh(['api', `repos/${parent.owner}/${parent.repo}/issues/${parent.number}/sub_issues`, '-X', 'POST', '-F', `sub_issue_id=${id.stdout.trim()}`], root);
  if (linked.ok || /duplicate|already/i.test(`${linked.error} ${linked.stdout}`)) return { ok: true };
  return { ok: false, error: linked.error };
}
