import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { deliveryDir, ENT_ID, nextFindingNumber, numberedFiles } from '../lib/delivery.mjs';
import { reviewBudget } from '../lib/review-budget.mjs';
import { failure, onDelivery, safePath } from '../lib/delivery-work.mjs';
import { git, isAncestor, localBranches, worktrees } from '../lib/git.mjs';
import { headings, readText } from '../lib/markdown.mjs';
import { criteriaOf, leanOutcome, parseVerdict, VerdictError } from '../lib/verdict.mjs';
import { t } from '../lib/messages.mjs';
import { githubProject } from '../lib/config.mjs';
import { createCorrectionIssue, findIssue, linkSubIssue, listIssues, repoOf } from '../lib/github-issues.mjs';
import { landedTasks, skipBoard, taskIssue, testOnlyCorrection, withRow, writeAtomic } from '../lib/task-file.mjs';
import { parentIssue } from '../lib/progress-parse.mjs';
import { getAdapter } from '../lib/extensions.mjs';
import { findingTaskText, leanContext, readFindingTask } from './import-verdict.mjs';

// Shorter than board's: the conductor waits for this command, whose tool call may be cut at 2 minutes.
const LOCK_WAIT_MS = 60_000;

export const usage = 'baco fix-wave ENT-NNN [--final <report>]... [--apply] [--no-github] [--json] [--cwd <dir>]';

const number = n => String(n).padStart(2, '0');
const locationOf = value => value?.replace(/`/g, '').trim() || null;
const filesOf = location => (location ?? '').split(/[,;]\s*/).map(s => s.trim().replace(/:\d+(?:[-:]\d+)*$/, '')).filter(Boolean);
const risky = f => f.severity === 'crítico' || f.impact === 'risco';
const bodyOf = (task, writes) => writes.get(task.id) ?? task.body;

// Gives the issue of a product group to its product `members` that have none, without touching a row that
// is already there: each member's own issue first (the board record, then GitHub), else the group's, else a
// new one with a marker per member. Members kept off the board get nothing. Returns
// { url, created, rows: Map(id -> url), error }.
function groupIssue({ ent, group, members, writes, parentUrl, index, record, save, root, lang, boardExt }) {
  const own = new Map(members.map(m => [m.id, taskIssue(bodyOf(m, writes))]));
  const need = members.filter(m => !own.get(m.id) && !skipBoard(bodyOf(m, writes)));
  const rows = new Map();
  let shared = [...own.values()].find(Boolean) ?? null;
  for (const m of need) {
    const known = record && boardExt?.recordedIssue ? boardExt.recordedIssue(record, parentUrl, ent, m.id) : null;
    if (known) rows.set(m.id, known);
  }
  const unknown = need.filter(m => !rows.has(m.id));
  shared ??= rows.values().next().value ?? null;
  if (!unknown.length) return { url: shared, rows };
  const listed = index();
  if (!listed.ok) return { url: shared, rows, error: listed.error };
  for (const m of unknown) {
    const url = findIssue(listed.issues, { parentUrl, ent, id: m.id });
    if (url) rows.set(m.id, url);
  }
  shared ??= rows.values().next().value ?? null;
  const rest = unknown.filter(m => !rows.has(m.id));
  let created = false;
  if (!shared) {
    const heading = headings(rest[0].body).find(h => h.level === 1)?.title.split(/\s+\|\s+/, 2)[1]?.trim();
    const ids = rest.map(m => m.id);
    const made = createCorrectionIssue({ ent, ids, heading, files: group.files.filter(f => ids.includes(basename(f, '.md'))), parentUrl, lang }, root);
    if (!made.url) return { url: null, rows, error: made.error };
    shared = made.url;
    created = true;
  }
  for (const m of rest) rows.set(m.id, shared);
  for (const url of new Set(unknown.map(m => rows.get(m.id)))) {
    const ids = unknown.filter(m => rows.get(m.id) === url).map(m => m.id);
    if (!record || !boardExt?.rememberIssue) { linkSubIssue(parentUrl, url, root); continue; }
    boardExt.rememberIssue(record, parentUrl, ent, ids, url);
    save();
    boardExt.linkAndNote(record, parentUrl, ent, ids, url, root);
    save();
  }
  return { url: shared, created, rows };
}

function existing(dir, id) {
  const task = readFindingTask(dir, id);
  const body = readText(join(dir, id + '.md'));
  const risk = task.severity === 'crítico' || /^- \*\*Impacto:\*\* risco|^\|\s*Classe\s*\|\s*`?arriscada/im.test(body);
  const mechanical = /^\|\s*Classe\s*\|\s*`?mecânica/im.test(body);
  return { ...task, body, risk, mechanical, criteria: criteriaOf(task), location: locationOf(task.location) };
}

// A task can bridge several previously disjoint groups. Preserve the input order
// even then: the first ID determines the branch on every retry.
function groupTasks(tasks, ent, dir, config) {
  const owner = new Map();
  const groups = [];
  for (const task of tasks) {
    const keys = [...filesOf(task.location).map(file => 'file:' + file), ...task.criteria.map(ca => 'ca:' + ca)];
    const hits = new Set(keys.map(k => owner.get(k)).filter(Boolean));
    const group = groups.find(g => hits.has(g)) ?? new Set();
    if (!hits.size) groups.push(group);
    for (const other of hits) {
      if (other === group) continue;
      for (const k of other) { group.add(k); owner.set(k, group); }
      groups.splice(groups.indexOf(other), 1);
    }
    for (const k of [...keys, task.id]) { group.add(k); owner.set(k, group); }
  }
  return groups.map(group => {
    const members = tasks.filter(task => group.has(task.id));
    const ids = members.map(task => task.id);
    const name = ent + '-' + ids[0];
    return { ids, kind: members.every(x => testOnlyCorrection(x.body, config)) ? 'test-only' : 'product',
      class: members.some(x => x.risk) ? 'arriscada' : members.every(x => x.mechanical) ? 'mecânica' : 'padrão',
      branch: 'baco/' + name, worktree: '.worktrees/' + name, files: ids.map(id => join(dir, id + '.md')) };
  });
}

export async function run(args, ctx) {
  const [ent] = args._;
  const reports = [].concat(args.flags.final ?? []);
  const apply = args.flags.apply === true;
  if (args._.length !== 1 || !ENT_ID.test(ent) || reports.some(p => typeof p !== 'string' || !p) ||
      (args.flags.apply !== undefined && !apply)) return failure(64, 'cli.usage', { usage });
  deliveryDir(ctx.root, ctx.config, ent); // a missing delivery fails before the wait
  if (!apply || !Array.isArray(ctx.config.tracker) || !ctx.config.tracker.includes('github')) return wave(ent, reports, { apply }, ctx);
  // The background board run writes Issue rows in the same task files: read and write them alone. Without
  // the lock the wave still goes on, off GitHub, and board creates the issues later.
  const boardExt = getAdapter(ctx, 'board');
  let lock = null, locked = null;
  if (boardExt?.acquireBoardLock) {
    try { lock = await boardExt.acquireBoardLock(ctx.root, ent, LOCK_WAIT_MS); } catch (e) { locked = boardExt.lockError(e); }
  }
  try {
    return wave(ent, reports, { apply, github: args.flags['no-github'] !== true, locked, boardExt }, ctx);
  } finally {
    lock?.release();
  }
}

function wave(ent, reports, { apply, github = false, locked = null, boardExt = null }, ctx) {
  const { root, config } = ctx;
  const delivery = deliveryDir(root, config, ent);
  const dir = join(delivery, 'tarefas');
  const rev = join(delivery, 'revisao');
  const unsafe = path => failure(65, 'wave.unsafe', { path });
  if (!safePath(root, dir) || !safePath(root, rev)) return unsafe(delivery);
  const branches = new Set(localBranches(root));
  const checkout = worktrees(root);
  const isOpen = task => {
    const branch = task.branch ?? 'baco/' + ent + '-' + task.id;
    return !branches.has(branch) || checkout.some(w => w.branch === branch) ||
      !isAncestor('refs/heads/' + branch, 'refs/heads/baco/' + ent, root);
  };
  const tasks = [];
  const landed = landedTasks(root, config, dir);
  for (const prefix of ['FIX', 'INT']) {
    for (const { name } of numberedFiles(dir, prefix)) {
      const path = join(dir, name);
      if (!safePath(root, path)) return unsafe(path);
      const task = existing(dir, name.slice(0, -3));
      // A closed task stays known, so a finding it already took is never created again. Delivered work is
      // closed even with its branch gone: it is not built again, and its closed issue goes to nobody else.
      task.closed = landed.has(task.id) || (prefix === 'FIX' && !isOpen(task));
      if (!task.closed && !task.severity) return failure(1, 'wave.invalid', { path });
      tasks.push(task);
    }
  }

  const pending = [], duplicates = [], created = [];
  const writes = new Map();
  let next = Number(nextFindingNumber(delivery, 'INT', ent, root));
  const context = reports.length ? leanContext(ctx, delivery) : null;
  for (const [i, path] of reports.entries()) {
    const match = /revisao-final-(\d+)(-(?:back|front)-end)?\.md$/i.exec(basename(path));
    const round = number(match ? Number(match[1]) : i + 1);
    const source = 'revisão final ' + round;
    let parsed, outcome;
    try {
      parsed = parseVerdict(readText(resolve(ctx.cwd, path)), { lean: true });
      if (parsed.verdict === 'bloqueio') return failure(3, 'wave.blocked', { path });
      outcome = leanOutcome(parsed, context);
    } catch (e) {
      if (!(e instanceof VerdictError)) throw e;
      return failure(1, 'verdict.invalid', { reason: t(ctx.lang, e.reason.key, e.reason.params) });
    }
    pending.push(...outcome.pending.map(p => ({ ...p, report: path })));
    for (const text of parsed.outOfScope ?? []) pending.push({ report: path, text, reason: 'fora' });
    for (const p of outcome.open ?? []) pending.push({ report: path, text: p.text, reason: 'previous_open' });
    for (const { finding, index } of outcome.fixes) {
      const origin = source + ', achado ' + index + (match?.[2] ? ' (' + match[2].slice(1) + ')' : '');
      const criteria = criteriaOf(finding);
      const location = locationOf(finding.location);
      const line = '- **Também apontado por:** ' + origin;
      const taken = tasks.find(x => x.closed && x.body.split('\n').includes(line));
      if (taken) { duplicates.push({ id: taken.id, origin }); continue; }
      const fix = tasks.find(x => x.id.startsWith('FIX-') && !x.closed && location && x.location === location &&
        (!criteria.length || !x.criteria.length || x.criteria.some(ca => criteria.includes(ca))));
      if (fix) {
        if (!fix.body.split('\n').includes(line)) {
          fix.body = fix.origin ? fix.body.replace(/^(- \*\*Origem:\*\* .*)$/m, m => m + '\n' + line) : fix.body.trimEnd() + '\n' + line + '\n';
          writes.set(fix.id, fix.body);
        }
        fix.risk ||= risky(finding);
        duplicates.push({ id: fix.id, origin });
      } else if (!tasks.some(x => x.origin === origin)) {
        const id = 'INT-' + number(next++);
        let body = findingTaskText(ent, id, finding, origin, config);
        const { max, used, origins } = reviewBudget(ctx, delivery, id, delivery, body);
        if (used >= max) return failure(3, 'rtask.limit', { task: origins.join(', '), max });
        if (origins[0] !== 'unassigned') body = withRow(body, 'Origem', origins.join(', '));
        writes.set(id, body);
        tasks.push({ id, origin, body, risk: risky(finding), criteria, location });
        created.push(id);
      }
    }
  }

  // Keep closed INT origins until now so replaying a report never creates them again.
  const open = tasks.filter(task => !task.closed && (task.id.startsWith('FIX-') || isOpen(task)));
  const groups = groupTasks(open, ent, relative(root, dir), config);
  // The branch records which group actually closed an INT, even when the next
  // verdict replaces the group's leading FIX.
  for (const { ids, branch } of groups) {
    for (const task of open.filter(x => ids.includes(x.id))) {
      const body = task.body.replace(/^\|\s*Branch\s*\|.*$/m, '| Branch | `' + branch + '` |');
      if (body !== task.body) writes.set(task.id, body);
    }
  }
  const data = { groups, pending, duplicates, created, applied: false, issues: [], githubWarnings: [] };
  const warnings = [];
  if (apply) {
    if (!onDelivery(ctx, ent) || checkout[0]?.path !== root) return failure(65, 'work.checkout', { ent });
    const add = [];
    for (const g of groups) {
      const path = join(root, g.worktree);
      if (!safePath(root, path)) return unsafe(path);
      const wt = checkout.find(w => w.branch === g.branch);
      if (wt?.path === path && existsSync(path)) continue;
      if (wt || existsSync(path) || branches.has(g.branch)) return unsafe(path);
      add.push(g);
    }
    const progPath = join(delivery, 'progresso.md');
    const parentUrl = github && existsSync(progPath) ? parentIssue(readText(progPath)) : null;
    if (locked && parentUrl) {
      data.githubWarnings.push(locked);
      warnings.push({ key: 'wave.github_locked', params: { ent, error: locked } });
    }
    const setRow = (task, field, value) => {
      const cur = bodyOf(task, writes);
      const nextBody = withRow(cur, field, value);
      if (nextBody !== cur) { writes.set(task.id, nextBody); task.body = nextBody; }
    };
    const project = githubProject(config);
    const record = parentUrl && project && !locked && boardExt?.readRecord ? boardExt.readRecord(root, ent, project) : null;
    // The record only spares questions to GitHub: without it the wave goes on, with the rows in the files.
    let unsaved = null;
    const save = () => { if (!boardExt?.saveRecord) return; try { boardExt.saveRecord(root, ent, project, record); } catch (e) { unsaved ??= e.message; } };
    let listed;
    const index = () => (listed ??= listIssues(repoOf(parentUrl), root));
    for (const g of groups) {
      // A test-only correction stays off the board, also in the group of a product one.
      const members = [];
      for (const task of open.filter(x => g.ids.includes(x.id))) {
        if (testOnlyCorrection(task.body, config)) setRow(task, 'Quadro', 'fora (só teste)');
        else members.push(task);
      }
      if (!members.length || !parentUrl || locked) continue;
      const res = groupIssue({ ent, group: g, members, writes, parentUrl, index, record, save, root, lang: ctx.lang, boardExt });
      if (res.url) g.issue = res.url;
      if (res.created) data.issues.push({ group: g.ids[0], ids: members.map(m => m.id), url: res.url });
      for (const task of members) if (res.rows.has(task.id)) setRow(task, 'Issue', res.rows.get(task.id));
      if (res.error) {
        data.githubWarnings.push(`${g.ids[0]}: ${res.error}`);
        warnings.push({ key: 'wave.github_failed', params: { ent, group: g.ids[0], error: res.error } });
      }
    }
    if (unsaved && boardExt?.recordRel) {
      data.githubWarnings.push(unsaved);
      warnings.push({ key: 'wave.record_failed', params: { path: boardExt.recordRel(ent), error: unsaved } });
    }
    if (writes.size) mkdirSync(dir, { recursive: true });
    for (const [id, body] of writes) {
      const path = join(dir, id + '.md');
      if (created.includes(id)) { writeFileSync(path, body, { flag: 'wx' }); continue; }
      // Without the lock another run may have written the Issue row since the file was read: keep it.
      const disk = locked ? taskIssue(readText(path)) : null;
      writeAtomic(path, disk && !taskIssue(body) ? withRow(body, 'Issue', disk) : body);
    }
    for (const g of add) {
      git(['worktree', 'add', '-q', '-b', g.branch, g.worktree, 'baco/' + ent], root);
      // A checkout of HEAD lacks the uncommitted findings. Give each worker its
      // own records without moving the delivery ref or touching a resumed folder.
      const folder = join(root, g.worktree);
      for (const file of g.files) {
        const dest = join(folder, file);
        if (!safePath(folder, dest)) return unsafe(dest);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readText(join(root, file)));
      }
    }
    data.applied = true;
  }
  const messages = [{ key: 'wave.summary', params: { count: groups.length, pending: pending.length, apply } }];
  for (const g of groups) messages.push({ key: 'wave.group', params: { ...g, files: g.files.join(', ') } });
  for (const p of pending) messages.push({ key: 'wave.pending', params: { text: p.text, reason: t(ctx.lang, 'verdict.lean.reason.' + p.reason) } });
  if (data.issues.length) messages.push({ key: 'wave.issues', params: { n: data.issues.length, items: data.issues.map(i => `${i.ids.join(', ')} (${i.url})`).join('; ') } });
  messages.push(...warnings);
  return { code: 0, data, messages };
}
