import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { deliveryDir, ENT_ID } from '../lib/delivery.mjs';
import { githubProject } from '../lib/config.mjs';
import { fold, headings, readText, tables } from '../lib/markdown.mjs';
import { git, isAncestor, refExists, showFile } from '../lib/git.mjs';
import { acquireQueue } from '../lib/queue.mjs';

export const usage = 'baco board <ENT-NNN> [--apply] [--applied "<issue-url>=<status>"]... [--all] [--json] [--cwd <dir>]';

const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });

const ISSUE_URL = /https:\/\/github\.com\/[^\s/<>()`|\]]+\/[^\s/<>()`|\]]+\/issues\/\d+/;
const TASK_FILE = /^([A-Z]+-\d+)\.md$/;
const CORRECTION = /^(FIX|INT)-/;
const clean = (s) => String(s ?? '').replace(/[`*]/g, '').trim().replace(/^_+|_+$/g, '');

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
      const key = fold(clean(r.cells[0]));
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

// True when a correction task explicitly opts out of the board (e.g. test-only adjustments marked
// `| Quadro | fora ... |`), so `baco board` does not create noisy DraftIssues for it.
export function skipBoard(md) {
  for (const tb of tables(md)) {
    for (const r of tb.rows) {
      const key = fold(clean(r.cells[0]));
      const val = fold(clean(r.cells.slice(1).join(' ')));
      if (key === 'quadro' && /^(fora|nao|off)\b/.test(val)) return true;
    }
  }
  return false;
}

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
const MERGED_STEP = /^(juntad|feito|merged|done)/;
const MERGED_LOG = /^FEITO(_COM_RESSALVAS)?(?![A-Z_])/;
function taskState(id, andamento, registro, gitMerged = new Set()) {
  if (gitMerged.has(id)) return 'merged';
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
// per issue (`urls`, or the single `url`) or one draft. A repeated issue keeps its first item.
export function boardItems({ parentUrl, tasks, started, reviewing, merged, andamento, registro, status, gitMerged = new Set() }) {
  const items = [];
  const anyTask = tasks.some((t) => andamento.has(t.id) || registro.has(t.id) || gitMerged.has(t.id));
  if (parentUrl) {
    const state = merged ? 'merged' : reviewing ? 'review' : started || anyTask ? 'started' : 'published';
    items.push({ kind: 'parent', task: null, url: parentUrl, state, status: status[state] });
  }
  for (const t of tasks) {
    const state = merged ? 'merged' : taskState(t.id, andamento, registro, gitMerged);
    if (t.draft) {
      items.push({ kind: 'draft', task: t.id, state, status: status[state], ...t.draft });
      continue;
    }
    for (const url of t.urls ?? [t.url]) {
      if (items.some((it) => it.url === url)) continue;
      items.push({ kind: 'task', task: t.id, url, state, status: status[state] });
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
  const branchNames = [config.branches?.integration, config.branches?.main].filter((b) => typeof b === 'string' && b);
  const targets = branchNames
    .flatMap((b) => [`refs/heads/${b}`, `refs/remotes/origin/${b}`])
    .filter((r) => refExists(r, root));
  return heads.some((h) => matches(h) && targets.some((t) => isAncestor(h, t, root) && showFile(t, planPath, root) !== null));
}

function ghRun(args, root) {
  const r = spawnSync(process.env.BACO_GH || 'gh', args, { cwd: root, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { ok: false, error: r.error.message, stdout: '' };
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout || '').trim().split('\n').pop() || `exit ${r.status ?? r.signal}`, stdout: r.stdout ?? '' };
  return { ok: true, stdout: r.stdout ?? '' };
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

// Fallback read-back for cards omitted by `gh project item-list`: queries the issue or PR directly
// via GraphQL (`projectItems`), matching the configured project and field.
function readBoardItemDirect(url, project, root) {
  const ref = parseItemUrl(url);
  if (!ref) return { ok: false, kind: 'issue', error: 'invalid GitHub issue/PR URL' };
  const res = ghRun([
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
  return { ok: true, kind: ref.kind, found: true, value: extractGraphqlFieldValue(match.fieldValueByName) };
}

// Queries `gh project item-list` with expanding limits based on `totalCount` (or page fill when
// `totalCount` is absent) so large boards (> 200 items) never drop edited cards from read-back.
function listBoardItems(project, root, wantedUrls) {
  let limit = BOARD_LIST_INITIAL_LIMIT;
  let lastItems = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const listArgs = ['project', 'item-list', String(project.number), '--owner', project.owner, '--limit', String(limit), '--format', 'json'];
    if (fold(project.field) !== 'status') listArgs.push('--field', project.field);
    const listed = ghRun(listArgs, root);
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
// { applied: [{ item, url, status, verifiedBy? }], failed: [{ item, url, status, reason?, actual?, verifiedBy?, error }] }.
export function applyBoardChanges(changes, project, root) {
  const edited = [];
  const failed = [];
  for (const it of changes) {
    const editArgs = ['project', 'item-edit', String(project.number), '--owner', project.owner, '--url', it.url, '--field', project.field, '--value', it.status];
    let r = ghRun(editArgs, root);
    if (!r.ok) {
      // If the issue is not yet on the project board, add it once and retry the edit.
      const add = ghRun(['project', 'item-add', String(project.number), '--owner', project.owner, '--url', it.url], root);
      if (add.ok) r = ghRun(editArgs, root);
    }
    if (!r.ok) {
      failed.push({ item: it.task ?? null, url: it.url, status: it.status, error: r.error });
    } else {
      edited.push(it);
    }
  }
  if (!edited.length) return { applied: [], failed };
  const listed = listBoardItems(project, root, edited.map((it) => it.url));
  if (listed.error) {
    for (const it of edited) failed.push({ item: it.task ?? null, url: it.url, status: it.status, error: listed.error });
    return { applied: [], failed };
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
  return { applied, failed };
}

// The stable marker goes in the body so a title edit or a lost local record cannot create a duplicate.
const draftKey = (item) => /<!-- baco-board: (\S+) -->/.exec(item?.content?.body ?? '')?.[1];
const DRAFT_FIELDS = `field(name: $field) {
  ... on ProjectV2SingleSelectField { id options { id name } }
}`;
const DRAFT_CARD = `id
  content { ... on DraftIssue { body } ... on Issue { body } }
  fieldValueByName(name: $field) {
    ... on ProjectV2ItemFieldSingleSelectValue { name }
  }`;
const DRAFT_ITEMS_QUERY = `query($project: ID!, $field: String!, $cursor: String) {
  node(id: $project) {
    ... on ProjectV2 {
      ${DRAFT_FIELDS}
      items(first: 100, after: $cursor, archivedStates: [ARCHIVED, NOT_ARCHIVED]) {
        pageInfo { hasNextPage endCursor }
        nodes { ${DRAFT_CARD} }
      }
    }
  }
}`;
const KNOWN_DRAFTS_QUERY = `query($project: ID!, $field: String!, $cards: [ID!]!) {
  node(id: $project) { ... on ProjectV2 { ${DRAFT_FIELDS} } }
  cards: nodes(ids: $cards) {
    ... on ProjectV2Item { project { id } ${DRAFT_CARD} }
  }
}`;

function projectJson(args, root) {
  const res = ghRun(['project', ...args, '--format', 'json'], root);
  if (!res.ok) throw new Error(`${args[0]}: ${res.error}`);
  return JSON.parse(res.stdout);
}

function readDraftGraphql(query, projectId, fieldName, extra, root) {
  const res = ghRun(['api', 'graphql', '-f', `query=${query}`, '-f', `project=${projectId}`, '-f', `field=${fieldName}`, ...extra], root);
  if (!res.ok) throw new Error(`read-back: ${res.error}`);
  const parsed = JSON.parse(res.stdout);
  if (parsed?.errors?.length || !parsed?.data?.node) throw new Error('read-back: incomplete Project response');
  return parsed.data;
}

function readKnownDraftItems(items, projectId, fieldName, root) {
  const found = new Map();
  let field;
  for (let start = 0; start < items.length; start += 100) {
    const ids = items.slice(start, start + 100).flatMap(({ cardId }) => ['-F', `cards[]=${cardId}`]);
    const data = readDraftGraphql(KNOWN_DRAFTS_QUERY, projectId, fieldName, ids, root);
    if (!Array.isArray(data.cards)) throw new Error('read-back: missing Project items');
    field = data.node.field;
    for (const card of data.cards) {
      const key = draftKey(card);
      if (key && card?.project?.id === projectId) found.set(key, card);
    }
  }
  return { cards: found, field };
}

function readDraftItems(changes, projectId, fieldName, root) {
  const wanted = new Set(changes.map((it) => it.key));
  const cards = new Map();
  let cursor, field;
  do {
    const data = readDraftGraphql(DRAFT_ITEMS_QUERY, projectId, fieldName, cursor ? ['-f', `cursor=${cursor}`] : [], root);
    const page = data.node.items;
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('read-back: incomplete Project items response');
    }
    field = data.node.field;
    for (const card of page.nodes) {
      const key = draftKey(card);
      if (wanted.has(key)) cards.set(key, card);
    }
    const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    if (page.pageInfo.hasNextPage && (!next || next === cursor)) throw new Error('read-back: invalid Project items cursor');
    cursor = next;
  } while (cursor && cards.size < wanted.size);
  return { cards, field };
}

function applyDraftChanges(changes, project, root) {
  const failed = [];
  const applied = [];
  const edited = [];
  const failure = ({ task: item, key, status }, error) => ({ item, key, status, error });
  const success = ({ task: item, key, status }, cardId) => ({ item, key, status, cardId });
  const projectArgs = [String(project.number), '--owner', project.owner];
  const projectId = projectJson(['view', ...projectArgs], root).id;
  if (!projectId) throw new Error('missing project ID');
  const known = readKnownDraftItems(changes.filter((it) => it.cardId), projectId, project.field, root);
  const unmatched = changes.filter((it) => !known.cards.has(it.key));
  const scanned = unmatched.length ? readDraftItems(unmatched, projectId, project.field, root) : null;
  const cards = new Map([...known.cards, ...(scanned?.cards ?? [])]);
  const field = scanned?.field ?? known.field;
  for (const it of changes) {
    try {
      const existing = cards.get(it.key);
      if (existing?.fieldValueByName?.name === it.status) {
        applied.push(success(it, existing.id));
        continue;
      }
      const optionId = field?.options?.find((option) => option.name === it.status)?.id;
      if (!field?.id || !optionId) throw new Error(`missing field or option: ${project.field} = ${it.status}`);
      const cardId = existing
        ? existing.id
        : projectJson(['item-create', ...projectArgs, '--title', it.title, '--body', it.body], root).id;
      if (!cardId) throw new Error('missing project item ID');
      const moved = ghRun(['project', 'item-edit', '--id', cardId, '--project-id', projectId, '--field-id', field.id, '--single-select-option-id', optionId], root);
      if (!moved.ok) throw new Error(moved.error);
      edited.push({ it, cardId });
    } catch (error) {
      failed.push(failure(it, error.message));
    }
  }
  if (!edited.length) return { applied, failed };
  try {
    const verified = readKnownDraftItems(edited, projectId, project.field, root);
    for (const { it, cardId } of edited) {
      const card = verified.cards.get(it.key);
      const actual = card?.fieldValueByName?.name;
      if (card?.id === cardId && actual === it.status) applied.push(success(it, cardId));
      else failed.push(failure(it, `read-back: expected "${it.status}", got "${actual ?? '-'}"`));
    }
  } catch (error) {
    for (const { it } of edited) failed.push(failure(it, error.message));
  }
  return { applied, failed };
}

async function syncDraftChanges(changes, project, root, entId) {
  // Lock across manual calls, the background hook, and linked worktrees of this repository.
  // A second caller that already planned the same draft reads the board again after taking the lock.
  let lock;
  try {
    const lockBase = join(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root), 'baco-board');
    mkdirSync(lockBase, { recursive: true });
    lock = await acquireQueue({ owner: { root, layer: entId }, lockDir: join(lockBase, `${entId}.lock`), timeoutMs: 2000, pollMs: 100 });
    return applyDraftChanges(changes, project, root);
  } catch (error) {
    return { applied: [], failed: changes.map((it) => ({ item: it.task, key: it.key, status: it.status, error: error.message })) };
  } finally {
    lock?.release();
  }
}

function readRecord(path, project) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (data.project?.owner === project.owner && data.project?.number === project.number && (data.project?.field ?? 'Status') === project.field) return data;
  } catch { /* Missing or unreadable record: verify again. */ }
  return {};
}

function saveRecord(path, project, applied, drafts) {
  const temp = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(temp, JSON.stringify({ project: { owner: project.owner, number: project.number, field: project.field }, applied, drafts }, null, 2) + '\n');
  renameSync(temp, path);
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

  const tasks = [];
  const corrections = [];
  const missing = [];
  const taskDir = join(dir, 'tarefas');
  const names = existsSync(taskDir) ? readdirSync(taskDir).filter((n) => TASK_FILE.test(n)) : [];
  names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const name of names) {
    const id = TASK_FILE.exec(name)[1];
    const path = join(taskDir, name);
    const md = readText(path);
    const urls = taskIssues(md);
    if (urls.length) tasks.push({ id, urls });
    else if (CORRECTION.test(id)) {
      if (!skipBoard(md)) corrections.push({ id, path, title: headings(md).find((h) => h.level === 1)?.title.split(/\s+\|\s+/, 2)[1]?.trim() });
    } else missing.push(id);
  }
  const progressPath = join(dir, 'progresso.md');
  const progressMd = existsSync(progressPath) ? readText(progressPath) : '';
  const parentUrl = parentIssue(progressMd);
  const { andamento, registro, started } = readProgress(progressMd);
  const reviewing = /^\s*[-*]\s+\*\*revisao da entrega:\*\*\s+`?em andamento`?\s*$/m.test(fold(progressMd));
  const planPath = relative(ctx.root, join(dir, 'plano.md')).split(sep).join('/');
  const merged = deliveryMerged(ctx.root, ctx.config, entId, planPath);
  const gitMerged = gitMergedTasks(ctx.root, entId, [...(merged ? [] : tasks), ...corrections].map((it) => it.id));
  for (const { id, path, title } of corrections) {
    if (!parentUrl || !(andamento.has(id) || registro.has(id) || gitMerged.has(id))) continue;
    const key = `${parentUrl}/${entId}/${id}`;
    tasks.push({ id, draft: {
      key,
      title: `${entId} ${id}${title ? ` | ${title}` : ''}`.slice(0, 200),
      body: `${parentUrl}\n\n\`${relative(ctx.root, path).split(sep).join('/')}\`\n\n<!-- baco-board: ${key} -->`,
    } });
  }
  const items = boardItems({ parentUrl, tasks, started, reviewing, merged, andamento, registro, status: project.status, gitMerged });

  // --applied <url>=<status>: the conductor set that column and read it back.
  const recordPath = join(ctx.root, '.baco', 'logs', `quadro-${entId}.json`);
  const recordRel = `.baco/logs/quadro-${entId}.json`;
  const { applied = {}, drafts = {} } = readRecord(recordPath, project);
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
    saveRecord(recordPath, project, applied, drafts);
  }

  for (const it of items) {
    it.recorded = (it.kind === 'draft' ? drafts[it.key]?.status : applied[it.url]) ?? null;
    it.change = args.flags.all === true || it.recorded !== it.status;
  }
  const changes = items.filter((it) => it.change);
  const multi = new Set(tasks.filter((t) => t.urls?.length > 1).map((t) => t.id));
  const label = (task, url) => (task ? issueLabel(task, url, multi.has(task)) : entId);
  const command = (it) => it.kind === 'draft'
    ? `baco board ${entId} --apply`
    : `gh project item-edit ${project.number} --owner ${project.owner} --url ${it.url} --field "${project.field}" --value "${it.status}"`;

  if (args.flags.apply === true) {
    const { applied: moved, failed } = applyBoardChanges(changes.filter((it) => it.kind !== 'draft'), project, ctx.root);
    const draftChanges = changes.filter((it) => it.kind === 'draft').map((it) => ({ ...it, cardId: drafts[it.key]?.cardId }));
    if (draftChanges.length) {
      const synced = await syncDraftChanges(draftChanges, project, ctx.root, entId);
      moved.push(...synced.applied);
      failed.push(...synced.failed);
      for (const f of synced.failed) delete drafts[f.key];
    }
    for (const m of moved) {
      if (m.key) drafts[m.key] = { status: m.status, cardId: m.cardId };
      else applied[m.url] = m.status;
    }
    if (moved.length || draftChanges.length) saveRecord(recordPath, project, applied, drafts);
    const messages = [{ key: 'board.summary', params: { ent: entId, owner: project.owner, number: project.number, total: items.length, changes: changes.length } }];
    if (!parentUrl) messages.push({ key: 'board.parent_missing' });
    if (missing.length) messages.push({ key: 'board.tasks_missing', params: { tasks: missing.join(', ') } });
    if (moved.length) messages.push({ key: 'board.applied_ok', params: { n: moved.length, path: recordRel } });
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
      code: failed.length ? 1 : 0,
      data: {
        configured: true,
        apply: true,
        project: { owner: project.owner, number: project.number, field: project.field },
        items,
        changes: changes.map((it) => ({ ...it, command: command(it) })),
        applied: moved,
        applyFailed: failed,
        missing,
        parentMissing: !parentUrl,
        record: recordRel,
      },
      messages,
    };
  }

  const messages = [{ key: 'board.summary', params: { ent: entId, owner: project.owner, number: project.number, total: items.length, changes: changes.length } }];
  if (!parentUrl) messages.push({ key: 'board.parent_missing' });
  if (missing.length) messages.push({ key: 'board.tasks_missing', params: { tasks: missing.join(', ') } });
  for (const it of changes) messages.push({ key: 'board.change', params: { item: label(it.task, it.url), status: it.status, command: command(it) } });
  if (updates.length) messages.push({ key: 'board.recorded', params: { n: updates.length, path: recordRel } });
  if (changes.some((it) => it.kind !== 'draft')) messages.push({ key: 'board.next', params: { ent: entId } });
  return {
    code: 0,
    data: {
      configured: true,
      project: { owner: project.owner, number: project.number, field: project.field },
      items,
      changes: changes.map((it) => ({ ...it, command: command(it) })),
      missing,
      parentMissing: !parentUrl,
      record: recordRel,
    },
    messages,
  };
}
