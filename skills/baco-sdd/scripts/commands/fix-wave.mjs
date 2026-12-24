import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { deliveryDir, ENT_ID, nextFindingNumber, numberedFiles } from '../lib/delivery.mjs';
import { failure, onDelivery, safePath } from '../lib/delivery-work.mjs';
import { git, isAncestor, localBranches, worktrees } from '../lib/git.mjs';
import { headings, readText } from '../lib/markdown.mjs';
import { parseId } from '../lib/ids.mjs';
import { leanOutcome, parseVerdict, VerdictError } from '../lib/verdict.mjs';
import { t } from '../lib/messages.mjs';
import { parentIssue, taskIssues } from './board.mjs';
import { findingTaskText, leanContext, readFindingTask } from './import-verdict.mjs';

export const usage = 'baco fix-wave ENT-NNN [--final <report>]... [--apply] [--no-github] [--json] [--cwd <dir>]';

const number = n => String(n).padStart(2, '0');
const locationOf = value => value?.replace(/`/g, '').trim() || null;
const filesOf = location => (location ?? '').split(/[,;]\s*/).map(s => s.trim().replace(/:\d+(?:[-:]\d+)*$/, '')).filter(Boolean);
const risky = f => f.severity === 'crítico' || f.impact === 'risco';
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|\.(?:test|spec)\.[^./]+$/i;
const isTestOnlyGroup = (members) => {
  const files = members.flatMap(m => filesOf(m.location));
  return files.length > 0 && files.every(f => TEST_FILE.test(f));
};

function ghRun(args, root) {
  const r = spawnSync(process.env.BACO_GH || 'gh', args, { cwd: root, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { ok: false, error: r.error.message, stdout: '' };
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout || '').trim().split('\n').pop() || `exit ${r.status}`, stdout: r.stdout ?? '' };
  return { ok: true, stdout: r.stdout ?? '' };
}

function upsertTableRow(md, field, value) {
  const rowRe = new RegExp(`^\\|\\s*${field}\\s*\\|.*$`, 'im');
  if (rowRe.test(md)) return md.replace(rowRe, `| ${field} | ${value} |`);
  return md.replace(/^(\|\s*Branch\s*\|.*)$/m, `$1\n| ${field} | ${value} |`);
}

function createGroupIssue(ent, group, members, parentUrl, root) {
  const existingUrl = members.map(m => taskIssues(m.body)[0]).find(Boolean);
  if (existingUrl) return { url: existingUrl, created: false };
  const lead = members[0];
  const heading = headings(lead.body).find(h => h.level === 1)?.title.split(/\s+\|\s+/, 2)[1]?.trim() || group.ids.join(', ');
  const title = `${ent} ${group.ids[0]} | ${heading}`.slice(0, 200);
  const body = [
    `Ajuste de revisão da ${ent}: ${group.ids.join(', ')}.`,
    parentUrl ? `Issue mãe: ${parentUrl}` : '',
    '',
    ...group.files.map(f => `- \`${f}\``),
  ].filter(Boolean).join('\n');
  const created = ghRun(['issue', 'create', '--title', title, '--body', body], root);
  if (!created.ok) return { error: created.error };
  const url = /https:\/\/github\.com\/[^\s]+\/issues\/\d+/.exec(created.stdout)?.[0] ?? null;
  if (!url) return { error: 'URL da issue não retornada pelo gh' };
  const pMatch = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(parentUrl ?? '');
  const cMatch = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(url);
  if (pMatch && cMatch && pMatch[1] === cMatch[1] && pMatch[2] === cMatch[2]) {
    const idRes = ghRun(['api', `repos/${cMatch[1]}/${cMatch[2]}/issues/${cMatch[3]}`, '--jq', '.id'], root);
    if (idRes.ok && /^\d+$/.test(idRes.stdout.trim())) {
      ghRun(['api', `repos/${pMatch[1]}/${pMatch[2]}/issues/${pMatch[3]}/sub_issues`, '-X', 'POST', '-F', `sub_issue_id=${idRes.stdout.trim()}`], root);
    }
  }
  return { url, created: true };
}

function existing(dir, id) {
  const task = readFindingTask(dir, id);
  const body = readText(join(dir, id + '.md'));
  const cited = parseId(task.cite?.toUpperCase());
  const criterion = cited?.kind === 'CA' ? cited.id : null;
  const risk = task.severity === 'crítico' || /^- \*\*Impacto:\*\* risco|^\|\s*Classe\s*\|\s*`?arriscada/im.test(body);
  const mechanical = /^\|\s*Classe\s*\|\s*`?mecânica/im.test(body);
  return { ...task, body, risk, mechanical, criterion, location: locationOf(task.location) };
}

// A task can bridge several previously disjoint groups. Preserve the input order
// even then: the first ID determines the branch on every retry.
function groupTasks(tasks, ent, dir) {
  const owner = new Map();
  const groups = [];
  for (const task of tasks) {
    const keys = filesOf(task.location).map(file => 'file:' + file);
    if (task.criterion) keys.push('ca:' + task.criterion);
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
    return { ids, kind: isTestOnlyGroup(members) ? 'test-only' : 'product',
      class: members.some(x => x.risk) ? 'arriscada' : members.every(x => x.mechanical) ? 'mecânica' : 'padrão',
      branch: 'baco/' + name, worktree: '.worktrees/' + name, files: ids.map(id => join(dir, id + '.md')) };
  });
}

export async function run(args, ctx) {
  const [ent] = args._;
  const reports = [].concat(args.flags.final ?? []);
  const apply = args.flags.apply === true;
  const noGithub = args.flags['no-github'] === true;
  if (args._.length !== 1 || !ENT_ID.test(ent) || reports.some(p => typeof p !== 'string' || !p) ||
      (args.flags.apply !== undefined && !apply)) return failure(64, 'cli.usage', { usage });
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
  for (const prefix of ['FIX', 'INT']) {
    for (const { name } of numberedFiles(dir, prefix)) {
      const path = join(dir, name);
      if (!safePath(root, path)) return unsafe(path);
      const task = existing(dir, name.slice(0, -3));
      // A closed FIX stays known, so a finding it already took is never created again.
      if (prefix === 'FIX' && !isOpen(task)) { task.closed = true; tasks.push(task); continue; }
      if (!task.severity) return failure(1, 'wave.invalid', { path });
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
    let parsed;
    try { parsed = parseVerdict(readText(resolve(ctx.cwd, path)), { lean: true }); }
    catch (e) {
      if (!(e instanceof VerdictError)) throw e;
      return failure(1, 'verdict.invalid', { reason: t(ctx.lang, e.reason.key, e.reason.params) });
    }
    if (parsed.verdict === 'bloqueio') return failure(3, 'wave.blocked', { path });
    const outcome = leanOutcome(parsed, context);
    pending.push(...outcome.pending.map(p => ({ ...p, report: path })));
    for (const text of parsed.outOfScope ?? []) pending.push({ report: path, text, reason: 'fora' });
    for (const p of outcome.open ?? []) pending.push({ report: path, text: p.text, reason: 'previous_open' });
    for (const { finding, index } of outcome.fixes) {
      const origin = source + ', achado ' + index + (match?.[2] ? ' (' + match[2].slice(1) + ')' : '');
      const criterion = finding.cite?.criterion;
      const location = locationOf(finding.location);
      const line = '- **Também apontado por:** ' + origin;
      const taken = tasks.find(x => x.closed && x.body.split('\n').includes(line));
      if (taken) { duplicates.push({ id: taken.id, origin }); continue; }
      const fix = tasks.find(x => x.id.startsWith('FIX-') && !x.closed && location && x.location === location &&
        (!criterion || !x.criterion || x.criterion === criterion));
      if (fix) {
        if (!fix.body.split('\n').includes(line)) {
          fix.body = fix.origin ? fix.body.replace(/^(- \*\*Origem:\*\* .*)$/m, m => m + '\n' + line) : fix.body.trimEnd() + '\n' + line + '\n';
          writes.set(fix.id, fix.body);
        }
        fix.risk ||= risky(finding);
        duplicates.push({ id: fix.id, origin });
      } else if (!tasks.some(x => x.origin === origin)) {
        const id = 'INT-' + number(next++);
        const body = findingTaskText(ent, id, finding, origin, config);
        writes.set(id, body);
        tasks.push({ id, origin, body, risk: risky(finding), criterion, location });
        created.push(id);
      }
    }
  }

  // Keep closed INT origins until now so replaying a report never creates them again.
  const open = tasks.filter(task => task.id.startsWith('FIX-') ? !task.closed : isOpen(task));
  const groups = groupTasks(open, ent, relative(root, dir));
  // The branch records which group actually closed an INT, even when the next
  // verdict replaces the group's leading FIX.
  for (const { ids, branch } of groups) {
    for (const task of open.filter(x => ids.includes(x.id))) {
      const body = task.body.replace(/^\|\s*Branch\s*\|.*$/m, '| Branch | `' + branch + '` |');
      if (body !== task.body) writes.set(task.id, body);
    }
  }
  const data = { groups, pending, duplicates, created, applied: false, issues: [], githubWarnings: [] };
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
    const useGithub = !noGithub && Array.isArray(config.tracker) && config.tracker.includes('github');
    const progPath = join(delivery, 'progresso.md');
    const parentUrl = useGithub && existsSync(progPath) ? parentIssue(readText(progPath)) : null;
    for (const g of groups) {
      const members = open.filter(x => g.ids.includes(x.id));
      if (g.kind === 'test-only') {
        for (const task of members) {
          const cur = writes.get(task.id) ?? task.body;
          const nextBody = upsertTableRow(cur, 'Quadro', 'fora (só teste)');
          if (nextBody !== cur) { writes.set(task.id, nextBody); task.body = nextBody; }
        }
      } else if (useGithub && parentUrl) {
        const res = createGroupIssue(ent, g, members, parentUrl, root);
        if (res.url) {
          g.issue = res.url;
          if (res.created) data.issues.push({ group: g.ids[0], ids: g.ids, url: res.url });
          for (const task of members) {
            const cur = writes.get(task.id) ?? task.body;
            const nextBody = upsertTableRow(cur, 'Issue', res.url);
            if (nextBody !== cur) { writes.set(task.id, nextBody); task.body = nextBody; }
          }
        } else if (res.error) {
          data.githubWarnings.push(`${g.ids[0]}: ${res.error}`);
        }
      }
    }
    if (writes.size) mkdirSync(dir, { recursive: true });
    for (const [id, body] of writes) writeFileSync(join(dir, id + '.md'), body, { flag: created.includes(id) ? 'wx' : 'w' });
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
  return { code: 0, data, messages };
}
