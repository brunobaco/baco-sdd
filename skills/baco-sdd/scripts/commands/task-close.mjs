import { statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { currentBranch, diffQuiet, git, revParse, worktrees } from '../lib/git.mjs';
import { deliveryDir, ENT_ID, numberedFiles } from '../lib/delivery.mjs';
import { commitFiles, failure, onDelivery, safePath } from '../lib/delivery-work.mjs';
import { layerCommand, loadConfig, protectedBranches, reviewMode, testLayers } from '../lib/config.mjs';
import { readText } from '../lib/markdown.mjs';
import { t } from '../lib/messages.mjs';
import { leanOutcome, parseVerdict, VerdictError } from '../lib/verdict.mjs';
import { leanContext } from './import-verdict.mjs';
import { removeSandboxEmptyStubs } from './cleanup-branches.mjs';
import { run as remove } from './worktree-remove.mjs';
import { run as tests } from './run-tests.mjs';
import { logCommandEvent } from '../lib/events.mjs';

export const usage = 'baco task-close <TASK-ID> --ent ENT-NNN [--json] [--cwd <dir>]';

function approved(ctx, dir, file) {
  try {
    const lean = reviewMode(ctx.config) === 'enxuto';
    const parsed = parseVerdict(readText(file), { lean });
    return parsed.verdict === 'aprovado' && (!lean || !leanOutcome(parsed, leanContext(ctx, dir)).fixes.length);
  } catch (e) {
    if (e instanceof VerdictError) return false;
    throw e;
  }
}

// Queue membership can mean a shared database even for a unit layer.
function fastLayers(config) {
  return testLayers(config, { quick: true }).filter(name =>
    !/^(e2e|browser|navegador|playwright|cypress|mobile|maestro)/i.test(name) &&
    !/\b(playwright|cypress|maestro|selenium)\b/i.test(layerCommand(config, name, true)));
}

const names = (root, args) => git(args, root).split('\0').filter(Boolean);

export async function run(args, ctx) {
  const [task] = args._;
  const { ent } = args.flags;
  if (args._.length !== 1 || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(task) || typeof ent !== 'string' || !ENT_ID.test(ent)) {
    return failure(64, 'cli.usage', { usage });
  }
  const { root } = ctx;
  const branch = 'baco/' + ent + '-' + task;
  const [main, ...linked] = worktrees(root);
  const folder = linked.find(w => w.branch === branch)?.path;
  if (main.path !== root || !onDelivery(ctx, ent) || !folder || currentBranch(folder) !== branch ||
      protectedBranches(ctx.config).includes(branch)) {
    return failure(65, 'close.checkout', { branch, ent });
  }

  const dir = deliveryDir(folder, ctx.config, ent);
  const rev = join(dir, 'revisao');
  const last = numberedFiles(rev, task + '-revisao').at(-1);
  if (!last || !safePath(folder, join(rev, last.name)) || !approved(ctx, dir, join(rev, last.name))) {
    return failure(4, 'close.approval', { task, report: last?.name ?? '-' });
  }
  const report = relative(folder, join(rev, last.name)).split('\\').join('/');
  const data = { task, branch, report, merge: null, removed: false };
  if (!diffQuiet('HEAD', 'refs/heads/' + branch, ['.codex'], root)) return failure(6, 'close.rules', { branch }, data);

  // Never mix staged work into a merge or test code other than the merged tree.
  const exclude = ['--', '.', ':(exclude)' + relative(folder, dir) + '/**', ':(exclude).worktrees/**'];
  const mainChanges = [
    ...names(root, ['diff', '--cached', '--name-only', '-z']),
    ...names(root, ['diff', '--name-only', '-z', 'HEAD', ...exclude]),
    ...names(root, ['ls-files', '-z', '--others', '--exclude-standard', ...exclude]),
  ];
  if (mainChanges.length) return failure(5, 'close.main_dirty', { files: mainChanges.join(', ') }, { ...data, files: mainChanges });

  removeSandboxEmptyStubs(folder);
  const dirty = new Set([
    ...names(folder, ['diff', '--no-renames', '--name-only', '-z', 'HEAD']),
    ...names(folder, ['diff', '--cached', '--no-renames', '--name-only', '-z']),
    ...names(folder, ['ls-files', '-z', '--others', '--exclude-standard']),
  ]);
  const changed = dirty.delete(report);
  if (dirty.size) return failure(5, 'close.dirty', { files: [...dirty].join(', ') }, { ...data, files: [...dirty] });
  const code = ['.', ':(exclude)' + relative(folder, dir) + '/**'];
  if (changed) {
    const lastCode = git(['log', '-1', '--format=%ct', '--', ...code], folder);
    // Commit times have whole seconds: a report written in the same second may predate the code.
    if (Number(lastCode) >= Math.floor(statSync(join(folder, report)).mtimeMs / 1000)) {
      return failure(4, 'close.approval', { task, report }, data);
    }
    data.reportCommit = commitFiles(folder, [report], 'docs(' + task + '): record task review');
  } else {
    const reviewed = git(['log', '-1', '--format=%H', '--', ':(literal)' + report], folder);
    if (!reviewed || !diffQuiet(reviewed, 'HEAD', code, folder)) {
      return failure(4, 'close.approval', { task, report }, data);
    }
  }

  try {
    // Select the branch even if a tag has the same name. Keep the short name
    // in the ordinary task merge subject, as with git merge --no-ff <branch>.
    git(['-c', 'rerere.enabled=false', 'merge', '--no-ff', '--no-edit',
      '-m', "Merge branch '" + branch + "' into baco/" + ent, 'refs/heads/' + branch], root);
  } catch (e) {
    const conflicts = names(root, ['diff', '--name-only', '--diff-filter=U', '-z']);
    if (!conflicts.length) throw e;
    git(['merge', '--abort'], root);
    return failure(7, 'close.conflict', { files: conflicts.join(', ') }, { ...data, conflicts });
  }
  data.merge = revParse('HEAD', root);
  const removal = await remove({ _: [folder], flags: {} }, ctx);
  if (removal.code) return { ...removal, code: 8, data: { ...data, removal: removal.data } };
  data.removed = true;
  let layer, result;
  try {
    const config = loadConfig(root);
    layer = fastLayers(config);
    const testArgs = { _: [], flags: { layer, quick: true, json: true } };
    result = layer.length
      ? await tests(testArgs, { ...ctx, config, cwd: root, io: { stderr: { write() {} } } })
      : { code: 0, data: { runs: [] } };
    logCommandEvent('run-tests', testArgs, ctx, result);
  } catch (e) {
    return failure(9, 'close.tests', { task, failures: e.message }, data);
  }
  data.runs = (result.data?.runs ?? []).map(({ layer, quick, exit, failures, log }) => ({ layer, quick, exit, failures, log }));
  if (result.code) {
    const failed = data.runs.filter(r => r.exit || r.failures.length).map(r => r.layer + ' ' + r.failures.map(f => f.name).join(', ') + ' (' + r.log + ')');
    const issue = result.messages?.[0];
    const failures = failed.join(', ') || (issue && t(ctx.lang, issue.key, issue.params)) || layer.join(', ');
    return failure(9, 'close.tests', { task, failures }, data);
  }
  return { code: 0, data, messages: [{ key: 'close.done', params: { task, ent, layers: layer.join(', ') || '-' } }] };
}
