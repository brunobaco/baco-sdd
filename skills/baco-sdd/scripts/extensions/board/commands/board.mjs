import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { deliveryDir, ENT_ID } from '../../../core/lib/delivery.mjs';
import { githubProject } from '../../../core/lib/config.mjs';
import { fold, headings, readText, tables } from '../../../core/lib/markdown.mjs';
import { isAncestor, refExists, showFile } from '../../../core/lib/git.mjs';
import { correctionTitle, createCorrectionIssue, findIssue, gh, ISSUE_URL, issueKey, listIssues, repoOf } from '../../../core/lib/github-issues.mjs';
import { clean, CORRECTION, landedTasks, skipBoard, targetRefs, taskIssue, taskIssues, testOnlyCorrection, writeIssueRow } from '../../../core/lib/task-file.mjs';
import { readState } from '../../../core/lib/state.mjs';
import { acquireBoardLock, envMs, linkAndNote, lockError, needsLink, readRecord, recordedIssue, recordRel, rememberIssue, saveRecord } from '../lib/board-state.mjs';

export { taskIssue, taskIssues };
export const usage = 'baco board <ENT-NNN> [--apply] [--applied "<issue-url>=<status>"]... [--all] [--json] [--cwd <dir>]';

const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });

const TASK_FILE = /^([A-Z]+-\d+)\.md$/;
// The hook runs in the background with rounds of up to 5 minutes, so waiting here costs nobody.
const LOCK_WAIT_MS = 120_000;
// The board's own automations add a new sub-issue and write its first column 1 to 3 seconds after it is
// created, over the column set here. A card whose issue is younger than FRESH_MS is read again after
// SETTLE_MS (BACO_BOARD_SETTLE_MS overrides).
const SETTLE_MS = 6_000;
const FRESH_MS = 60_000;

// `T-001 (#6)` for a task with several issues, so a message names the card; the task id otherwise.
const issueLabel = (task, url, multi) => (multi ? `${task} (#${/\/issues\/(\d+)$/.exec(url)?.[1] ?? '?'})` : task);

// Parent issue URL in progresso.md: the first line naming "Issue mãe" that holds an issue URL.
export function parentIssue(md) {
  for (const line of String(md).split(/\r?\n/)) {
    if (!/issue\s+mae\b/.test(fold(line))) continue;
    const m = ISSUE_URL.exec(line);
    if (m) return m[0];
  }
  return null;
}

// First table under the heading whose folded title starts with `title` that has every column in `cols`.
function sectionTable(md, title, cols) {
  const hs = headings(md);
  const i = hs.findIndex((h) => fold(h.title).trim().startsWith(title));
  if (i < 0) return null;
  const start = hs[i].line;
  const end = hs.slice(i + 1).find((h) => h.level <= hs[i].level)?.line ?? Infinity;
  for (const tb of tables(md)) {
    if (tb.line <= start || tb.line >= end) continue;
    const idx = cols.map((c) => tb.headers.findIndex((h) => fold(h).trim().startsWith(c)));
    if (idx.every((x) => x >= 0)) return { rows: tb.rows.map((r) => r.cells), idx };
  }
  return null;
}

// What progresso.md says about the run: the step of each task in `Tarefas em andamento`, the last
// state of each task in `Registro das tarefas`, and whether phase 6 started (Retomada's `Situação`
// filled, not the template placeholder).
export function readProgress(md) {
  const andamento = new Map();
  const a = sectionTable(md, 'tarefas em andamento', ['tarefa', 'etapa']);
  for (const cells of a?.rows ?? []) {
    const id = clean(cells[a.idx[0]]);
    if (/^[A-Z]+-\d+$/.test(id)) andamento.set(id, fold(clean(cells[a.idx[1]])));
  }
  const registro = new Map();
  const r = sectionTable(md, 'registro das tarefas', ['tarefa', 'estado']);
  for (const cells of r?.rows ?? []) {
    const id = clean(cells[r.idx[0]]);
    if (/^[A-Z]+-\d+$/.test(id)) registro.set(id, clean(cells[r.idx[1]]).toUpperCase());
  }
  let started = false;
  for (const line of String(md).split(/\r?\n/)) {
    const m = /^\s*[-*]\s*\*\*\s*Situa[çc][ãa]o\s*:?\s*\*\*\s*:?\s*(.*)$/i.exec(line);
    if (!m) continue;
    const value = m[1].replace(/`/g, '').trim();
    started = value !== '' && !value.startsWith('<');
    break;
  }
  return { andamento, registro, started };
}

// The state of one task. Git first: a task in `gitMerged` (its branch tip is a merged parent on the
// delivery branch) is merged. Then `Tarefas em andamento`: a step that starts with "juntada" (or
// "feito", "merged") is merged, one that mentions review or a human check is review, any other is
// started (building, fix round). Out of the table, merged when its last log row starts with FEITO or
// FEITO_COM_RESSALVAS (a note may follow the state), started for any other logged state, published
// otherwise. States are read by their leading word, so a note after them never holds the board back.
// Maps a task status stored in `.baco/state/<ENT-NNN>.json` to a board column state.
export function stateTaskStatus(raw) {
  const s = fold(String(raw ?? '')).trim().replace(/[\s-]+/g, '_');
  if (!s || s === 'pending' || s === 'backlog' || s === 'published' || s === 'aguardando') return 'published';
  if (s === 'merged' || s === 'done' || s === 'concluido' || s === 'concluida' || s === 'feito' || s === 'juntada') return 'merged';
  if (s === 'reviewing' || s === 'review' || s === 'in_review' || s === 'revisao' || s === 'waiting_human' || s === 'esperando') return 'review';
  return 'started';
}

const MERGED_STEP = /^(juntad|feito|merged|done)/;
const MERGED_LOG = /^FEITO(_COM_RESSALVAS)?(?![A-Z_])/;
function taskState(id, andamento, registro, gitMerged = new Set(), stateTasks = new Map()) {
  if (gitMerged.has(id)) return 'merged';
  if (stateTasks.has(id)) return stateTasks.get(id);
  if (andamento.has(id)) {
    const step = andamento.get(id);
    if (MERGED_STEP.test(step)) return 'merged';
    return /revis|esperando/.test(step) ? 'review' : 'started';
  }
  const last = registro.get(id);
  if (last === undefined) return 'published';
  return MERGED_LOG.test(last) ? 'merged' : 'started';
}

// Tasks whose branch `baco/<ENT>-<task>` has its tip as a merged (non-first) parent of a merge commit
// on the delivery branch `baco/<ENT>`: proof from git that the task was merged with --no-ff, whatever
// progresso.md says. A fix round after the merge moves the tip, and the task leaves the set. A branch
// already deleted gives no proof, and progresso.md decides.
export function gitMergedTasks(root, entId, ids) {
  const out = new Set();
  const delivery = `refs/heads/baco/${entId}`;
  if (!ids.length || !refExists(delivery, root)) return out;
  const r = spawnSync('git', ['rev-list', '--merges', '--parents', delivery], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status !== 0) return out;
  const mergedParents = new Set();
  for (const line of r.stdout.split('\n')) for (const sha of line.trim().split(/\s+/).slice(2)) mergedParents.add(sha);
  if (!mergedParents.size) return out;
  for (const id of ids) {
    const ref = `refs/heads/baco/${entId}-${id}`;
    if (!refExists(ref, root)) continue;
    const tip = spawnSync('git', ['rev-parse', ref], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (tip.status === 0 && mergedParents.has(tip.stdout.trim())) out.add(id);
  }
  return out;
}

// Pure mapping from the parsed delivery to the board items, the parent first. A task gives one item
// per issue (`urls`, or the single `url`). A repeated issue keeps its first item. In a merged delivery
// a task is merged when its file is already in the target branch (`landed`); one that is not there yet
// (an adjustment asked for after the merge) follows its own state, and the parent stays merged.
// `closed` marks delivered work: its card is never added to the board again.
export function boardItems({ parentUrl, tasks, started, reviewing, merged, andamento, registro, status, gitMerged = new Set(), stateTasks = new Map() }) {
  const items = [];
  const anyTask = tasks.some((t) => andamento.has(t.id) || registro.has(t.id) || gitMerged.has(t.id) || (stateTasks.has(t.id) && stateTasks.get(t.id) !== 'published'));
  if (parentUrl) {
    const state = merged ? 'merged' : reviewing ? 'review' : started || anyTask ? 'started' : 'published';
    items.push({ kind: 'parent', task: null, url: parentUrl, state, status: status[state], closed: merged });
  }
  for (const t of [...tasks].sort((a, b) => Number(CORRECTION.test(a.id)) - Number(CORRECTION.test(b.id)))) {
    const state = merged && t.landed ? 'merged' : taskState(t.id, andamento, registro, gitMerged, stateTasks);
    for (const url of t.urls ?? [t.url]) {
      if (items.some((it) => it.url === url)) continue;
      items.push({ kind: 'task', task: t.id, url, state, status: status[state], closed: t.landed === true && state === 'merged' });
    }
  }
  return items;
}

// The delivery is merged when its branch, or the tag `entrega/ENT-NNN` that cleanup-branches leaves,
// is contained in the integration branch (local or origin/<integration>) or in the main branch, and
// that same target holds the delivery's plano.md in its tree. A delivery branch with no commit of its
// own (never built, plan not committed) is contained in the integration just by being cut from it, so
// containment alone is not proof of a merge.
export function deliveryMerged(root, config, entId, planPath, matches = () => true) {
  const heads = [`refs/heads/baco/${entId}`, `refs/tags/entrega/${entId}`].filter((r) => refExists(r, root));
  const targets = targetRefs(root, config);
  return heads.some((h) => matches(h) && targets.some((t) => isAncestor(h, t, root) && showFile(t, planPath, root) !== null));
}

// The merge told by the records when the branch is gone and no tag proves it (another clone, where the
// local tag never arrived, or a squash): the progresso.md of the target branch has work logged and
// nothing in progress.
function recordsLanded(root, config, entId, progressPath) {
  if (refExists(`refs/heads/baco/${entId}`, root)) return false;
  return targetRefs(root, config).some((ref) => {
    const { andamento, registro } = readProgress(showFile(ref, progressPath, root) ?? '');
    return registro.size > 0 && andamento.size === 0;
  });
}

function fieldValueOf(item, fieldName) {
  if (!item || typeof item !== 'object') return null;
  const want = fold(fieldName);
  for (const [k, v] of Object.entries(item)) {
    if (fold(k) !== want) continue;
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object' && typeof v.name === 'string') return v.name;
  }
  return null;
}

const BOARD_LIST_INITIAL_LIMIT = 100;
const BOARD_LIST_MAX_LIMIT = 10000;
const ITEM_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/;

function parseItemUrl(url) {
  const m = ITEM_URL.exec(String(url ?? '').trim());
  if (!m) return null;
  return {
    owner: m[1],
    repo: m[2],
    kind: m[3] === 'pull' ? 'pullRequest' : 'issue',
    number: Number(m[4]),
  };
}

const directItemQuery = (kind) => `query($owner: String!, $repo: String!, $number: Int!, $field: String!) {
  repository(owner: $owner, name: $repo) {
    ${kind}(number: $number) {
      projectItems(first: 50, includeArchived: true) {
        nodes {
          isArchived
          project {
            number
            owner {
              ... on User { login }
              ... on Organization { login }
            }
          }
          fieldValueByName(name: $field) {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
            ... on ProjectV2ItemFieldTextValue { text }
            ... on ProjectV2ItemFieldIterationValue { title }
          }
        }
      }
    }
  }
}`;

const DIRECT_ITEM_QUERIES = {
  issue: directItemQuery('issue'),
  pullRequest: directItemQuery('pullRequest'),
};

function extractGraphqlFieldValue(fv) {
  if (!fv || typeof fv !== 'object') return null;
  if (typeof fv.name === 'string') return fv.name;
  if (typeof fv.text === 'string') return fv.text;
  if (typeof fv.title === 'string') return fv.title;
  return null;
}

function matchesProject(nodeProject, project) {
  if (!nodeProject || Number(nodeProject.number) !== Number(project.number)) return false;
  const wantOwner = typeof project.owner === 'string' ? project.owner.trim() : '';
  const gotOwner = typeof nodeProject.owner?.login === 'string' ? nodeProject.owner.login.trim() : '';
  if (!wantOwner || wantOwner === '@me' || !gotOwner) return true;
  return fold(gotOwner) === fold(wantOwner);
}

// The card of one issue or PR, asked directly via GraphQL (`projectItems`, archived ones included),
// matching the configured project and field. The read-back uses it for cards `item-list` omits.
function readBoardItemDirect(url, project, root) {
  const ref = parseItemUrl(url);
  if (!ref) return { ok: false, kind: 'issue', error: 'invalid GitHub issue/PR URL' };
  const res = gh([
    'api', 'graphql',
    '-f', `query=${DIRECT_ITEM_QUERIES[ref.kind]}`,
    '-f', `owner=${ref.owner}`,
    '-f', `repo=${ref.repo}`,
    '-F', `number=${ref.number}`,
    '-f', `field=${project.field}`,
  ], root);
  if (!res.ok) return { ok: false, kind: ref.kind, error: res.error };
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch (e) { return { ok: false, kind: ref.kind, error: `JSON: ${e.message}` }; }
  const gqlErr = Array.isArray(parsed?.errors) && parsed.errors.length
    ? parsed.errors.map((e) => e?.message).filter(Boolean).join('; ')
    : null;
  const itemNode = parsed?.data?.repository?.[ref.kind];
  if (!itemNode) return { ok: false, kind: ref.kind, error: gqlErr || 'item not found' };
  const nodes = Array.isArray(itemNode?.projectItems?.nodes) ? itemNode.projectItems.nodes : [];
  const match = nodes.find((n) => matchesProject(n?.project, project));
  if (!match) {
    if (gqlErr) return { ok: false, kind: ref.kind, error: gqlErr };
    return { ok: true, kind: ref.kind, found: false, value: null };
  }
  return { ok: true, kind: ref.kind, found: true, archived: match.isArchived === true, value: extractGraphqlFieldValue(match.fieldValueByName) };
}

// Queries `gh project item-list` with expanding limits based on `totalCount` (or page fill when
// `totalCount` is absent) so large boards (> 200 items) never drop edited cards from read-back.
function listBoardItems(project, root, wantedUrls) {
  let limit = BOARD_LIST_INITIAL_LIMIT;
  let lastItems = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const listArgs = ['project', 'item-list', String(project.number), '--owner', project.owner, '--limit', String(limit), '--format', 'json'];
    if (fold(project.field) !== 'status') listArgs.push('--field', project.field);
    const listed = gh(listArgs, root);
    if (!listed.ok) return { error: `read-back: ${listed.error}` };
    let parsed;
    try { parsed = JSON.parse(listed.stdout); } catch (e) { return { error: `read-back JSON: ${e.message}` }; }
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    lastItems = items;
    const foundUrls = new Set(items.map((item) => item?.content?.url ?? item?.url).filter((u) => typeof u === 'string'));
    if (wantedUrls.every((u) => foundUrls.has(u))) return { items };
    const total = typeof parsed?.totalCount === 'number' ? parsed.totalCount : null;
    if (total !== null) {
      if (total <= items.length || limit >= Math.min(total, BOARD_LIST_MAX_LIMIT)) return { items };
      limit = Math.min(total, BOARD_LIST_MAX_LIMIT);
    } else {
      if (items.length < limit || limit >= BOARD_LIST_MAX_LIMIT) return { items };
      limit = Math.min(limit * 2, BOARD_LIST_MAX_LIMIT);
    }
  }
  return { items: lastItems };
}

// Applies the pending board moves via gh, reads the board back to verify each move (falling back to
// a direct GraphQL lookup on the issue/PR when `item-list` omits an edited card), and returns
// { applied: [{ item, url, status, verifiedBy? }], failed: [{ item, url, status, reason?, actual?, verifiedBy?, error }], kept }.
// Delivered work (`closed`) is read before it is touched: the board archives finished cards by itself,
// so an archived card, one taken off the board or one already in its column is `kept` as it is, with no
// write, and it is never added again (`item-add` would bring an archived card back).
export function applyBoardChanges(changes, project, root) {
  const edited = [];
  const failed = [];
  const kept = [];
  for (const it of changes) {
    if (it.closed) {
      const card = readBoardItemDirect(it.url, project, root);
      if (card.ok && (!card.found || card.archived || card.value === it.status)) {
        kept.push({ item: it.task ?? null, url: it.url, status: it.status });
        continue;
      }
    }
    const editArgs = ['project', 'item-edit', String(project.number), '--owner', project.owner, '--url', it.url, '--field', project.field, '--value', it.status];
    let r = gh(editArgs, root);
    if (!r.ok && !it.closed) {
      // If the issue is not yet on the project board, add it once and retry the edit.
      const add = gh(['project', 'item-add', String(project.number), '--owner', project.owner, '--url', it.url], root);
      if (add.ok) r = gh(editArgs, root);
    }
    if (!r.ok) {
      failed.push({ item: it.task ?? null, url: it.url, status: it.status, error: r.error });
    } else {
      edited.push(it);
    }
  }
  if (!edited.length) return { applied: [], failed, kept };
  const listed = listBoardItems(project, root, edited.map((it) => it.url));
  if (listed.error) {
    for (const it of edited) failed.push({ item: it.task ?? null, url: it.url, status: it.status, error: listed.error });
    return { applied: [], failed, kept };
  }
  const byUrl = new Map();
  for (const item of listed.items) {
    const u = item?.content?.url ?? item?.url;
    if (typeof u === 'string') byUrl.set(u, fieldValueOf(item, project.field));
  }
  const applied = [];
  for (const it of edited) {
    if (byUrl.has(it.url)) {
      const actual = byUrl.get(it.url);
      if (actual === it.status) applied.push({ item: it.task ?? null, url: it.url, status: it.status });
      else failed.push({ item: it.task ?? null, url: it.url, status: it.status, reason: 'mismatch', actual: actual ?? null, error: `read-back: expected "${it.status}", got "${actual ?? '-'}"` });
      continue;
    }
    const direct = readBoardItemDirect(it.url, project, root);
    if (direct.ok && direct.found && direct.value === it.status) {
      applied.push({ item: it.task ?? null, url: it.url, status: it.status, verifiedBy: direct.kind });
    } else if (direct.ok && direct.found) {
      failed.push({
        item: it.task ?? null,
        url: it.url,
        status: it.status,
        reason: 'mismatch_direct',
        actual: direct.value ?? null,
        verifiedBy: direct.kind,
        error: `read-back (via ${direct.kind}): expected "${it.status}", got "${direct.value ?? '-'}"`,
      });
    } else if (direct.ok) {
      failed.push({
        item: it.task ?? null,
        url: it.url,
        status: it.status,
        reason: 'missing_direct',
        verifiedBy: direct.kind,
        error: `read-back: absent from board listing and not found in project #${project.number} via ${direct.kind}`,
      });
    } else {
      failed.push({
        item: it.task ?? null,
        url: it.url,
        status: it.status,
        reason: 'direct_error',
        verifiedBy: direct.kind,
        directError: direct.error,
        error: `read-back: absent from board listing; ${direct.kind} lookup failed: ${direct.error}`,
      });
    }
  }
  return { applied, failed, kept };
}

// Reads the cards of just-created issues again once the board's automations had time to run, and puts
// back, once, the ones that changed. Same answer as applyBoardChanges, with the count of put back.
async function settle(items, project, root) {
  await new Promise((done) => { setTimeout(done, envMs('BACO_BOARD_SETTLE_MS', SETTLE_MS)); });
  const applied = [];
  const failed = [];
  const again = [];
  for (const it of items) {
    const card = readBoardItemDirect(it.url, project, root);
    if (card.ok && card.found && card.value === it.status) applied.push({ item: it.task, url: it.url, status: it.status });
    else if (card.ok) again.push(it);
    else failed.push({ item: it.task, url: it.url, status: it.status, reason: 'direct_error', verifiedBy: card.kind, directError: card.error, error: card.error });
  }
  if (!again.length) return { applied, failed, recovered: 0 };
  const redo = applyBoardChanges(again, project, root);
  return { applied: [...applied, ...redo.applied], failed: [...failed, ...redo.failed], recovered: redo.applied.length };
}

// The delivery as its files and git tell it, with the board items worked out from them. A correction
// with no issue is `toCreate` when it is accepted (in progresso.md, or merged by git), except a
// test-only one (`| Quadro | fora |`, or only test files) and history (its file already in the target
// branch), which stay off GitHub. `restore`: the file lost its Issue row but the record has the issue.
function readDelivery(ctx, entId, dir, project, record) {
  const { root, config } = ctx;
  const progressPath = join(dir, 'progresso.md');
  const progressMd = existsSync(progressPath) ? readText(progressPath) : '';
  let state = null;
  try { state = readState(root, entId); } catch { state = null; }
  const stateParent = typeof state?.parent_issue === 'string' ? ISSUE_URL.exec(state.parent_issue)?.[0] ?? null : null;
  const parentUrl = stateParent || parentIssue(progressMd);
  const { andamento, registro, started: progressStarted } = readProgress(progressMd);
  const stateTasks = new Map();
  if (state?.tasks && typeof state.tasks === 'object') {
    for (const [id, info] of Object.entries(state.tasks)) {
      if (info && typeof info === 'object' && typeof info.status === 'string') {
        stateTasks.set(id, stateTaskStatus(info.status));
      }
    }
  }
  const stateStarted = Boolean(state && (
    state.status === 'running' ||
    ['execute', 'deliver', 'reconcile'].includes(state.stage) ||
    [...stateTasks.values()].some((v) => v !== 'published')
  ));
  const stateReviewing = Boolean(state && (
    state.stage === 'deliver' ||
    (Array.isArray(state.reviews?.rounds) && state.reviews.rounds.length > 0 && state.stage !== 'reconcile')
  ));
  const started = progressStarted || stateStarted;
  const reviewing = stateReviewing || /^\s*[-*]\s+\*\*revisao da entrega:\*\*\s+`?em andamento`?\s*$/m.test(fold(progressMd));
  const taskDir = join(dir, 'tarefas');
  const names = existsSync(taskDir) ? readdirSync(taskDir).filter((n) => TASK_FILE.test(n)) : [];
  names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const landed = names.length ? landedTasks(root, config, taskDir) : new Set();
  const tasks = [];
  const missing = [];
  const restore = [];
  for (const name of names) {
    const id = TASK_FILE.exec(name)[1];
    const path = join(taskDir, name);
    const md = readText(path);
    const task = { id, path, rel: relative(root, path).split(sep).join('/'), urls: taskIssues(md), landed: landed.has(id) };
    if (!task.urls.length) {
      if (!CORRECTION.test(id)) { missing.push(id); continue; }
      if (skipBoard(md)) continue;
      const known = parentUrl ? recordedIssue(record, parentUrl, entId, id) : null;
      if (known) { task.urls = [known]; restore.push(task); }
      else if (task.landed || testOnlyCorrection(md, config)) continue;
      else task.heading = headings(md).find((h) => h.level === 1)?.title.split(/\s+\|\s+/, 2)[1]?.trim() ?? null;
    }
    tasks.push(task);
  }
  const relOf = (name) => relative(root, join(dir, name)).split(sep).join('/');
  const merged = deliveryMerged(root, config, entId, relOf('plano.md')) || recordsLanded(root, config, entId, relOf('progresso.md'));
  const gitMerged = gitMergedTasks(root, entId, tasks.filter((t) => !(merged && t.landed)).map((t) => t.id));
  const activeInState = (id) => stateTasks.has(id) && stateTasks.get(id) !== 'published';
  const noIssue = tasks.filter((t) => !t.urls.length && (activeInState(t.id) || andamento.has(t.id) || registro.has(t.id) || gitMerged.has(t.id)));
  const toCreate = parentUrl ? noIssue : [];
  for (const t of toCreate) t.state = taskState(t.id, andamento, registro, gitMerged, stateTasks);
  const items = () => boardItems({
    parentUrl, tasks: tasks.filter((t) => t.urls.length), started: started || toCreate.length > 0,
    reviewing, merged, andamento, registro, status: project.status, gitMerged, stateTasks,
  });
  return { parentUrl, tasks, missing, restore, toCreate, noParent: parentUrl ? [] : noIssue.map((t) => t.id), items };
}

// Gives each correction in `toCreate` its issue, one at a time and in an order a crash cannot break: an
// existing issue is looked for first; the record is saved before the task file; the link comes last. When
// the listing fails nothing is created, because a duplicate could not be ruled out.
function giveIssues(view, record, save, ctx, entId) {
  const { root, lang } = ctx;
  const { parentUrl } = view;
  const out = { created: [], reused: [], failed: [], rowFailed: [], linkFailed: [] };
  const listed = listIssues(repoOf(parentUrl), root);
  for (const task of view.toCreate) {
    if (!listed.ok) { out.failed.push({ item: task.id, error: listed.error }); continue; }
    let url = findIssue(listed.issues, { parentUrl, ent: entId, id: task.id });
    const created = !url;
    if (created) {
      const made = createCorrectionIssue({ ent: entId, ids: [task.id], heading: task.heading, files: [task.rel], parentUrl, lang }, root);
      if (!made.url) { out.failed.push({ item: task.id, error: made.error }); continue; }
      url = made.url;
    }
    rememberIssue(record, parentUrl, entId, [task.id], url);
    save();
    task.urls = [url];
    (created ? out.created : out.reused).push({ item: task.id, url });
    writeRow(task, root, out.rowFailed);
  }
  return out;
}

function writeRow(task, root, failed) {
  try {
    writeIssueRow(root, task.path, task.urls[0]);
    return true;
  } catch (e) {
    failed.push({ item: task.id, url: task.urls[0], path: task.rel, error: e.message });
    return false;
  }
}

// A row the file has and the record does not (written by fix-wave or by hand) is learned, so it can be
// put back later; an issue whose link to the parent is still open is linked, one try per run even when
// several corrections share it.
function noteAndLink(view, record, save, ctx, entId, linkFailed) {
  const { parentUrl } = view;
  if (!parentUrl) return;
  let changed = false;
  const tried = new Set();
  for (const task of view.tasks) {
    if (!CORRECTION.test(task.id) || !task.urls.length || task.landed) continue;
    const [url] = task.urls;
    const key = issueKey(parentUrl, entId, task.id);
    if (record.issues[key]?.url !== url) { record.issues[key] = { url, link: true }; changed = true; }
    if (tried.has(url) || !needsLink(record.issues[key], url)) continue;
    tried.add(url);
    const same = view.tasks.filter((t) => record.issues[issueKey(parentUrl, entId, t.id)]?.url === url).map((t) => t.id);
    const linked = linkAndNote(record, parentUrl, entId, same, url, ctx.root);
    if (!linked.ok) linkFailed.push({ item: task.id, url, error: linked.error });
    changed = true;
  }
  if (changed) save();
}

export async function run(args, ctx) {
  const entId = args._[0];
  if (!entId || args._.length > 1 || !ENT_ID.test(entId)) return usageError();
  const appliedArgs = [].concat(args.flags.applied ?? []);
  if (appliedArgs.some((a) => typeof a !== 'string' || !a.includes('='))) return usageError();
  const dir = deliveryDir(ctx.root, ctx.config, entId); // not found -> 65 in the dispatcher

  const project = githubProject(ctx.config);
  if (!project) {
    return { code: 0, data: { configured: false, items: [], changes: [] }, messages: [{ key: 'board.not_configured' }] };
  }

  // The preview only reads. Whatever writes takes the lock before reading the tasks and the record.
  if (args.flags.apply !== true && !appliedArgs.length) return sync(entId, dir, project, appliedArgs, args, ctx);
  let lock;
  try {
    lock = await acquireBoardLock(ctx.root, entId, LOCK_WAIT_MS);
  } catch (e) {
    const error = lockError(e);
    return { code: 1, data: { configured: true, items: [], changes: [], locked: error }, messages: [{ key: 'board.locked', params: { ent: entId, error } }] };
  }
  try {
    return await sync(entId, dir, project, appliedArgs, args, ctx);
  } finally {
    lock.release();
  }
}

async function sync(entId, dir, project, appliedArgs, args, ctx) {
  const record = readRecord(ctx.root, entId, project);
  const save = () => saveRecord(ctx.root, entId, project, record);
  const { applied } = record;
  const path = recordRel(entId);
  const view = readDelivery(ctx, entId, dir, project, record);
  const { parentUrl, missing } = view;
  let items = view.items();

  // --applied <url>=<status>: the conductor set that column and read it back.
  const columns = Object.values(project.status);
  const updates = [];
  for (const a of appliedArgs) {
    const i = a.lastIndexOf('=');
    const url = a.slice(0, i).trim();
    const status = a.slice(i + 1).trim();
    if (!items.some((it) => it.url === url)) return { code: 64, data: {}, messages: [{ key: 'board.applied_unknown_issue', params: { url } }] };
    if (!columns.includes(status)) return { code: 64, data: {}, messages: [{ key: 'board.applied_unknown_status', params: { status, columns: columns.join(', ') } }] };
    updates.push([url, status]);
  }
  if (updates.length) {
    for (const [url, status] of updates) applied[url] = status;
    save();
  }

  const applying = args.flags.apply === true;
  const restored = [];
  let issues = { created: [], reused: [], failed: [], rowFailed: [], linkFailed: [] };
  if (applying) {
    if (view.toCreate.length) issues = giveIssues(view, record, save, ctx, entId);
    for (const task of view.restore) if (writeRow(task, ctx.root, issues.rowFailed)) restored.push(task.id);
    noteAndLink(view, record, save, ctx, entId, issues.linkFailed);
    items = view.items();
  }

  for (const it of items) {
    it.recorded = applied[it.url] ?? null;
    it.change = args.flags.all === true || it.recorded !== it.status;
  }
  const changes = items.filter((it) => it.change);
  const multi = new Set(view.tasks.filter((t) => t.urls.length > 1).map((t) => t.id));
  const label = (task, url) => (task ? issueLabel(task, url, multi.has(task)) : entId);
  const command = (it) => `gh project item-edit ${project.number} --owner ${project.owner} --url ${it.url} --field "${project.field}" --value "${it.status}"`;
  const messages = [{ key: 'board.summary', params: { ent: entId, owner: project.owner, number: project.number, total: items.length, changes: changes.length } }];
  if (!parentUrl) messages.push({ key: 'board.parent_missing' });
  if (missing.length) messages.push({ key: 'board.tasks_missing', params: { tasks: missing.join(', ') } });
  if (view.noParent.length) messages.push({ key: 'board.corrections_no_parent', params: { tasks: view.noParent.join(', ') } });

  if (applying) {
    const { applied: moved, failed, kept } = applyBoardChanges(changes, project, ctx.root);
    for (const m of kept) applied[m.url] = m.status;
    // A card whose issue was just created counts only after it is read again: until then the board's
    // automation may still move it, so the first answer about it is dropped.
    const young = new Set(Object.values(record.issues).filter((i) => Date.now() - Date.parse(i?.at) < FRESH_MS).map((i) => i.url));
    const fresh = changes.filter((it) => young.has(it.url));
    const drop = (list) => list.splice(0, list.length, ...list.filter((m) => !young.has(m.url)));
    drop(moved);
    drop(failed);
    for (const m of moved) applied[m.url] = m.status;
    if (moved.length || kept.length) save();
    let recovered = 0;
    if (fresh.length) {
      const settled = await settle(fresh, project, ctx.root);
      for (const m of settled.applied) applied[m.url] = m.status;
      if (settled.applied.length) save();
      moved.push(...settled.applied);
      failed.push(...settled.failed);
      recovered = settled.recovered;
    }
    const names = (list) => list.map((c) => issueLabel(c.item, c.url, true)).join(', ');
    if (issues.created.length) messages.push({ key: 'board.created', params: { n: issues.created.length, items: names(issues.created) } });
    if (issues.reused.length) messages.push({ key: 'board.reused', params: { n: issues.reused.length, items: names(issues.reused) } });
    if (restored.length) messages.push({ key: 'board.restored', params: { items: restored.join(', ') } });
    for (const f of issues.failed) messages.push({ key: 'board.issue_failed', params: f });
    for (const f of issues.rowFailed) messages.push({ key: 'board.row_failed', params: f });
    for (const f of issues.linkFailed) messages.push({ key: 'board.link_failed', params: f });
    if (moved.length) messages.push({ key: 'board.applied_ok', params: { n: moved.length, path } });
    if (recovered) messages.push({ key: 'board.recovered', params: { n: recovered } });
    if (kept.length) messages.push({ key: 'board.kept', params: { n: kept.length } });
    for (const m of moved) {
      if (!m.verifiedBy) continue;
      const key = m.verifiedBy === 'pullRequest' ? 'board.verified_by_pr' : 'board.verified_by_issue';
      messages.push({ key, params: { item: label(m.item, m.url), status: m.status } });
    }
    for (const f of failed) {
      const item = label(f.item, f.url);
      const source = f.verifiedBy === 'pullRequest' ? 'PR' : 'issue';
      if (f.reason === 'mismatch') {
        messages.push({ key: 'board.apply_failed_mismatch', params: { item, status: f.status, actual: f.actual ?? '-' } });
      } else if (f.reason === 'mismatch_direct') {
        messages.push({ key: 'board.apply_failed_mismatch_direct', params: { item, source, status: f.status, actual: f.actual ?? '-' } });
      } else if (f.reason === 'missing_direct') {
        messages.push({ key: 'board.apply_failed_missing_direct', params: { item, source, number: project.number } });
      } else if (f.reason === 'direct_error') {
        messages.push({ key: 'board.apply_failed_direct_error', params: { item, source, error: f.directError ?? f.error } });
      } else {
        messages.push({ key: 'board.apply_failed', params: { item, status: f.status, error: f.error } });
      }
    }
    return {
      code: failed.length || issues.failed.length || issues.rowFailed.length ? 1 : 0,
      data: {
        configured: true,
        apply: true,
        project: { owner: project.owner, number: project.number, field: project.field },
        items,
        changes: changes.map((it) => ({ ...it, command: command(it) })),
        created: issues.created,
        reused: issues.reused,
        restored,
        issueFailed: [...issues.failed, ...issues.rowFailed],
        linkFailed: issues.linkFailed,
        applied: moved,
        applyFailed: failed,
        kept,
        recovered,
        missing,
        noParent: view.noParent,
        parentMissing: !parentUrl,
        record: path,
      },
      messages,
    };
  }

  const toCreate = view.toCreate.map((task) => ({
    task: task.id, title: correctionTitle(entId, [task.id], task.heading), state: task.state, status: project.status[task.state],
    command: `baco board ${entId} --apply`,
  }));
  for (const it of changes) messages.push({ key: 'board.change', params: { item: label(it.task, it.url), status: it.status, command: command(it) } });
  for (const c of toCreate) messages.push({ key: 'board.create', params: { item: c.task, title: c.title, status: c.status, command: c.command } });
  if (updates.length) messages.push({ key: 'board.recorded', params: { n: updates.length, path } });
  if (changes.length) messages.push({ key: 'board.next', params: { ent: entId } });
  return {
    code: 0,
    data: {
      configured: true,
      project: { owner: project.owner, number: project.number, field: project.field },
      items,
      changes: changes.map((it) => ({ ...it, command: command(it) })),
      toCreate,
      missing,
      noParent: view.noParent,
      parentMissing: !parentUrl,
      record: path,
    },
    messages,
  };
}
