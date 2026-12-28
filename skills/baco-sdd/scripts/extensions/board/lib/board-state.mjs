// What `board` and `fix-wave` share about the board of one delivery: the lock that keeps two runs from
// creating the same issue, and the local record of what was already done on GitHub.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, GitUnavailableError, mainCheckout } from '../../../core/lib/git.mjs';
import { acquireQueue, QueueTimeoutError } from '../../../core/lib/queue.mjs';
import { issueKey, linkSubIssue } from '../../../core/lib/github-issues.mjs';

// A number of milliseconds from the environment (tests shorten the waits).
export const envMs = (name, fallback) => (/^\d+$/.test(process.env[name] ?? '') ? Number(process.env[name]) : fallback);

// One lock per delivery for every checkout of the repository (it sits in the common git folder): manual
// calls, the background hook and fix-wave wait for each other. Throws when it cannot be taken.
export async function acquireBoardLock(root, ent, timeoutMs) {
  const base = join(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root), 'baco-board');
  mkdirSync(base, { recursive: true });
  return acquireQueue({ owner: { root, layer: ent }, lockDir: join(base, `${ent}.lock`), timeoutMs: envMs('BACO_BOARD_LOCK_MS', timeoutMs), pollMs: 200 });
}

// Why the lock was not taken, in one line. A git that did not answer is the dispatcher's to report.
export function lockError(e) {
  if (e instanceof GitUnavailableError) throw e;
  return e instanceof QueueTimeoutError ? `pid ${e.holder?.pid ?? '?'}, ${Math.round(e.waitedMs / 1000)} s` : e.message;
}

export const recordRel = (ent) => `.baco/logs/quadro-${ent}.json`;
const recordPath = (root, ent) => join(mainCheckout(root) ?? root, recordRel(ent));
const map = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

// The record lives in the main checkout, so every task folder sees the same one. `applied` is the
// column of each card (dropped when the config names another board); `issues` is the issue of each
// correction by its key: { url, at, link }, `at` being when the engine created it or found it on GitHub
// (absent when the URL came from the file), `link` true once it is a sub-issue of the parent, else the
// number of tries. A missing or broken record reads as empty; keys of older versions are ignored.
export function readRecord(root, ent, project) {
  let data = {};
  try { data = map(JSON.parse(readFileSync(recordPath(root, ent), 'utf8'))); } catch { /* verify again */ }
  const p = map(data.project);
  const same = p.owner === project.owner && p.number === project.number && (p.field ?? 'Status') === project.field;
  return { applied: same ? map(data.applied) : {}, issues: map(data.issues) };
}

export function saveRecord(root, ent, project, { applied, issues }) {
  const path = recordPath(root, ent);
  const temp = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(temp, `${JSON.stringify({ project: { owner: project.owner, number: project.number, field: project.field }, applied, issues }, null, 2)}\n`);
  renameSync(temp, path);
}

export const recordedIssue = (record, parentUrl, ent, id) => {
  const url = record.issues[issueKey(parentUrl, ent, id)]?.url;
  return typeof url === 'string' ? url : null;
};

export function rememberIssue(record, parentUrl, ent, ids, url) {
  const at = new Date().toISOString();
  for (const id of ids) record.issues[issueKey(parentUrl, ent, id)] = { url, at, link: 0 };
}

const LINK_TRIES = 3;
export const needsLink = (entry, url) => entry?.url === url && typeof entry.link === 'number' && entry.link < LINK_TRIES;

// Links the issue to the parent and notes the result, so a run that died in between tries again and a
// repository without sub-issues is not asked forever.
export function linkAndNote(record, parentUrl, ent, ids, url, root) {
  const r = linkSubIssue(parentUrl, url, root);
  for (const id of ids) {
    const entry = record.issues[issueKey(parentUrl, ent, id)];
    if (entry) entry.link = r.ok ? true : (Number(entry.link) || 0) + 1;
  }
  return r;
}
