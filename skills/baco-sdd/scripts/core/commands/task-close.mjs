import { existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { currentBranch, diffQuiet, git, isAncestor, mergeBases, mergeTree, revParse, worktrees } from '../lib/git.mjs';
import { deliveryDir, ENT_ID, numberedFiles } from '../lib/delivery.mjs';
import { commitFiles, failure, onDelivery, safePath } from '../lib/delivery-work.mjs';
import { affectedCommand, layerCommand, loadConfig, protectedBranches, reviewMode, testLayers } from '../lib/config.mjs';
import { codeChanges, fullPathMatches } from '../lib/battery.mjs';
import { readText } from '../lib/markdown.mjs';
import { t } from '../lib/messages.mjs';
import { taskReviewerRequired } from '../lib/plan-yaml.mjs';
import { leanOutcome, leftOpen, parseVerdict, VerdictError } from '../lib/verdict.mjs';
import { leanContext } from './import-verdict.mjs';
import { removeSandboxEmptyStubs, removeTaskWorktree } from '../lib/worktree.mjs';
import { run as tests, runCustomLayer, shellQuote } from './run-tests.mjs';
import { transition } from './state.mjs';
import { reviewBudget } from '../lib/review-budget.mjs';
import { logCommandEvent } from '../lib/events.mjs';

export const usage = 'baco task-close <TASK-ID>... --ent ENT-NNN [--json] [--cwd <dir>]';

// What a report that approves its task leaves for the conductor to see: earlier findings still open and the
// number of lines read as observations. null when it does not approve.
function readApproval(ctx, dir, file, final) {
  try {
    const lean = reviewMode(ctx.config) === 'enxuto';
    const parsed = parseVerdict(readText(file), { lean });
    const open = [...parsed.findings, ...leftOpen(parsed), ...(parsed.checks ?? []).filter(c => !c.resolved)];
    const fixes = lean ? leanOutcome(parsed, leanContext(ctx, dir)).fixes : [];
    if (final && ctx.config.review.last_round_importante === 'seguir' && parsed.verdict === 'ajustes'
        && open.some(f => f.severity === 'importante') && open.every(f => ['importante', 'sugestão'].includes(f.severity))) {
      return { open: open.filter(f => f.severity === 'importante').map(f => f.text), observations: parsed.observations?.length ?? 0 };
    }
    if (parsed.verdict !== 'aprovado' || fixes.length) return null;
    return { open: leftOpen(parsed).map((p) => p.text), observations: parsed.observations?.length ?? 0 };
  } catch (e) {
    if (e instanceof VerdictError) return null;
    throw e;
  }
}

// Browser and timing/benchmark layers stay out of per-task close checks.
function fastLayers(config) {
  return testLayers(config, { quick: true }).filter(name =>
    !/^(e2e|browser|navegador|playwright|cypress|mobile|maestro|tempo|timing|perf|benchmark|load)/i.test(name) &&
    !/\b(playwright|cypress|maestro|selenium)\b/i.test(layerCommand(config, name, true)));
}

const names = (root, args) => git(args, root).split('\0').filter(Boolean);

// Every file of a task folder that is not in HEAD as it is on disk (staged, changed or untracked).
export const uncommitted = (folder) => new Set([
  ...names(folder, ['diff', '--no-renames', '--name-only', '-z', 'HEAD']),
  ...names(folder, ['diff', '--cached', '--no-renames', '--name-only', '-z']),
  ...names(folder, ['ls-files', '-z', '--others', '--exclude-standard']),
]);

// What HEAD is compared with to see what the task changed since the commit `reviewed`: that commit
// or, when the delivery branch was brought into the task folder after it, the tree of the clean merge of
// both, so what came from the delivery does not count. `base` is null when git cannot compute that merge.
export function reviewBase(folder, reviewed, delivery) {
  const brought = mergeBases('HEAD', delivery, folder).filter(base => !isAncestor(base, reviewed, folder));
  if (!brought.length) return { base: reviewed, brought: false, conflicts: [] };
  const merged = brought.length === 1 ? mergeTree(reviewed, brought[0], folder) : null;
  return { base: merged?.tree ?? null, brought: true, conflicts: merged?.conflicts ?? [] };
}

// True when the task's code at HEAD is still the code reviewed at `reviewed`. Bringing the delivery
// branch into the task folder after the review (for browser tests, say) keeps the approval only when
// HEAD's code is exactly a clean merge of the reviewed commit with the newest delivery commit HEAD
// contains: the same result `task-close` would give by merging the reviewed commit into the delivery.
// Any other change after the review fails, including a conflict resolved by hand (even one that kept
// the task's side), a change slipped into the merge commit and a merge of another branch.
function reviewedCodeIsCurrent(folder, reviewed, delivery, code, docs) {
  if (!reviewed) return false;
  const { base, conflicts } = reviewBase(folder, reviewed, delivery);
  if (!base || conflicts.some(path => !path.startsWith(docs + '/'))) return false;
  return diffQuiet(base, 'HEAD', code, folder);
}

// The newest commit of HEAD's first-parent line made before the uncommitted report was last written
// (the commit the reviewer saw); a commit in the report's own second counts as later.
function commitBefore(folder, seconds) {
  return git(['rev-list', '--first-parent', '-1', '--before=@' + (seconds - 1), 'HEAD'], folder) || null;
}

// The commit a report judged: the one before it was last written while uncommitted (`changed`), else
// the commit that recorded it.
export const reviewedCommit = (folder, report, changed) => (changed
  ? commitBefore(folder, Math.floor(statSync(join(folder, report)).mtimeMs / 1000))
  : git(['log', '-1', '--format=%H', '--', ':(literal)' + report], folder) || null);

function validateTask(task, ent, ctx, linked, { needTaskReview = true } = {}) {
  const { root } = ctx;
  const branch = 'baco/' + ent + '-' + task;
  const folder = linked.find(w => w.branch === branch)?.path;
  if (!folder || currentBranch(folder) !== branch || protectedBranches(ctx.config).includes(branch)) {
    return { error: failure(65, 'close.checkout', { branch, ent }) };
  }
  const dir = deliveryDir(folder, ctx.config, ent);
  const rev = join(dir, 'revisao');
  const last = numberedFiles(rev, task + '-revisao').at(-1);
  const { used, max, origins } = reviewBudget(ctx, dir, task, deliveryDir(root, ctx.config, ent));
  const round = used + (last?.num ?? 1);
  if (round > max && /^(INT|FIX|CI)-/.test(task)) return { error: failure(3, 'rtask.limit', { task: origins.join(', '), max }) };
  if (!last && !needTaskReview) {
    const data = { task, branch, report: null, taskReviewerSkipped: true, merge: null, removed: false };
    if (!diffQuiet('HEAD', 'refs/heads/' + branch, ['.codex'], root)) return { error: failure(6, 'close.rules', { branch }, data) };
    removeSandboxEmptyStubs(folder);
    const dirty = uncommitted(folder);
    if (dirty.size) return { error: failure(5, 'close.dirty', { files: [...dirty].join(', ') }, { ...data, files: [...dirty] }) };
    return { task, branch, folder, dir, report: null, changed: false, data, notes: [] };
  }
  const approval = last && safePath(folder, join(rev, last.name)) ? readApproval(ctx, dir, join(rev, last.name), round === max) : null;
  if (!approval) return { error: failure(4, 'close.approval', { task, report: last?.name ?? '-' }) };
  const report = relative(folder, join(rev, last.name)).split('\\').join('/');
  const data = { task, branch, report, merge: null, removed: false, ...(approval.open.length ? { open: approval.open } : {}), ...(approval.observations ? { observations: approval.observations } : {}) };
  const notes = approval.open.map(text => ({ key: 'close.still_open', params: { task, text } }));
  if (approval.observations) notes.push({ key: 'close.observations', params: { report: last.name, n: approval.observations } });
  if (!diffQuiet('HEAD', 'refs/heads/' + branch, ['.codex'], root)) return { error: failure(6, 'close.rules', { branch }, data) };
  removeSandboxEmptyStubs(folder);
  const dirty = uncommitted(folder);
  const changed = dirty.delete(report);
  if (dirty.size) return { error: failure(5, 'close.dirty', { files: [...dirty].join(', ') }, { ...data, files: [...dirty] }) };
  const docs = relative(folder, dir).split('\\').join('/');
  const code = ['.', ':(exclude)' + docs + '/**'];
  const reviewed = reviewedCommit(folder, report, changed);
  if (!reviewedCodeIsCurrent(folder, reviewed, 'refs/heads/baco/' + ent, code, docs)) {
    return { error: failure(4, 'close.approval', { task, report }, data) };
  }
  return { task, branch, folder, dir, report, changed, data, notes };
}

export async function run(args, ctx) {
  const tasks = args._;
  const { ent } = args.flags;
  if (!tasks.length || tasks.some(id => !/^[A-Za-z][A-Za-z0-9_-]*$/.test(id)) || new Set(tasks).size !== tasks.length ||
      typeof ent !== 'string' || !ENT_ID.test(ent)) {
    return failure(64, 'cli.usage', { usage });
  }
  const { root } = ctx;
  const [main, ...linked] = worktrees(root);
  if (main.path !== root || !onDelivery(ctx, ent)) {
    return failure(65, 'close.checkout', { branch: 'baco/' + ent + '-' + tasks[0], ent });
  }

  let needTaskReview = true;
  try {
    const planFile = join(deliveryDir(root, ctx.config, ent), 'plano.md');
    if (existsSync(planFile)) needTaskReview = taskReviewerRequired(readText(planFile), ctx.config);
  } catch {
    needTaskReview = true;
  }

  // Validate every task before modifying any branch or merging.
  const prepared = [];
  for (const task of tasks) {
    const v = validateTask(task, ent, ctx, linked, { needTaskReview });
    if (v.error) return v.error;
    prepared.push(v);
  }
  const firstDir = prepared[0].dir;
  const exclude = ['--', '.', ':(exclude)' + relative(prepared[0].folder, firstDir) + '/**', ':(exclude).worktrees/**'];
  const mainChanges = [
    ...names(root, ['diff', '--cached', '--name-only', '-z']),
    ...names(root, ['diff', '--name-only', '-z', 'HEAD', ...exclude]),
    ...names(root, ['ls-files', '-z', '--others', '--exclude-standard', ...exclude]),
  ];
  if (mainChanges.length) return failure(5, 'close.main_dirty', { files: mainChanges.join(', ') }, { ...prepared[0].data, files: mainChanges });

  const beforeHead = revParse('HEAD', root);
  for (const item of prepared) {
    if (item.changed) item.data.reportCommit = commitFiles(item.folder, [item.report], 'docs(' + item.task + '): record task review');
    try {
      git(['-c', 'rerere.enabled=false', 'merge', '--no-ff', '--no-edit',
        '-m', "Merge branch '" + item.branch + "' into baco/" + ent, 'refs/heads/' + item.branch], root);
    } catch (e) {
      const conflicts = names(root, ['diff', '--name-only', '--diff-filter=U', '-z']);
      if (!conflicts.length) throw e;
      git(['merge', '--abort'], root);
      return failure(7, 'close.conflict', { files: conflicts.join(', ') }, { ...item.data, conflicts });
    }
    item.data.merge = revParse('HEAD', root);
    await transition(ctx, ent, item.task, 'merged');
    const removal = removeTaskWorktree(item.folder, ctx);
    if (removal.code) return { ...removal, code: 8, data: { ...item.data, removal: removal.data } };
    item.data.removed = true;
  }

  const afterHead = revParse('HEAD', root);
  const notes = prepared.flatMap(p => p.notes);
  const merged = result => ({ ...result, messages: [...result.messages, ...notes] });
  const data = tasks.length === 1
    ? prepared[0].data
    : { task: tasks.join(', '), tasks: prepared.map(p => p.data), merge: afterHead, removed: true };

  let layers = [];
  const runs = [];
  let testCode = 0;
  let firstIssue = null;
  try {
    const config = loadConfig(root);
    layers = fastLayers(config);
    const changes = codeChanges(root, beforeHead, afterHead, config);
    const files = changes ? changes.map(c => c.path) : null;
    const mustRunFull = !changes || changes.some(c => c.status === 'D' || fullPathMatches(c.path, config.tests?.full_paths));
    const quickLayers = [];
    const affectedLayers = [];
    for (const layer of layers) {
      const hasExplicitQuick = layerCommand(config, layer, true) !== layerCommand(config, layer, false);
      const aff = affectedCommand(config, layer);
      if (hasExplicitQuick || !aff || mustRunFull) quickLayers.push(layer);
      else if (files.length > 0) affectedLayers.push({ layer, command: `${aff} ${files.map(shellQuote).join(' ')}` });
    }
    if (quickLayers.length) {
      const testArgs = { _: [], flags: { layer: quickLayers, quick: true, json: true } };
      const result = await tests(testArgs, { ...ctx, config, cwd: root, preserveJunit: true, io: { stderr: { write() {} } } });
      logCommandEvent('run-tests', testArgs, ctx, result);
      runs.push(...(result.data?.runs ?? []));
      if (result.code) { testCode = Math.max(testCode, result.code); firstIssue ??= result.messages?.[0]; }
    }
    for (const step of affectedLayers) {
      const result = await runCustomLayer({ ...ctx, config, cwd: root }, {
        layer: step.layer, command: step.command,
        envExtra: { BACO_AFFECTED_BASE: beforeHead, BACO_AFFECTED_HEAD: afterHead, BACO_AFFECTED_FILES: files.join('\n'), BACO_AFFECTED_FAILED: '' },
      });
      logCommandEvent('run-tests', { _: [], flags: { layer: [step.layer], quick: true } }, ctx, result);
      runs.push(...(result.data?.runs ?? []));
      if (result.code) testCode = Math.max(testCode, result.code);
    }
  } catch (e) {
    return merged(failure(9, 'close.tests', { task: data.task, failures: e.message }, data));
  }
  data.runs = runs.map(({ layer, quick, affected, exit, failures, log }) => ({ layer, quick, ...(affected ? { affected: true } : {}), exit, failures, log }));
  if (testCode) {
    const failed = data.runs.filter(r => r.exit || r.failures.length).map(r => r.layer + ' ' + r.failures.map(f => f.name).join(', ') + ' (' + r.log + ')');
    const failures = failed.join(', ') || (firstIssue && t(ctx.lang, firstIssue.key, firstIssue.params)) || layers.join(', ');
    return merged(failure(9, 'close.tests', { task: data.task, failures }, data));
  }
  const executed = data.runs.map(r => r.layer).join(', ') || '-';
  return merged({ code: 0, data, messages: [tasks.length === 1
    ? { key: 'close.done', params: { task: tasks[0], ent, layers: executed } }
    : { key: 'close.done_batch', params: { tasks: tasks.join(', '), ent, layers: executed } }] });
}
