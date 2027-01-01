import { existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deliveryDir, readPlanHeader, computeDeliveryScope, unmarkedCriteria, ENT_ID } from '../lib/delivery.mjs';
import { readSpec, numeric } from '../lib/spec.mjs';
import { readText } from '../lib/markdown.mjs';
import { git } from '../lib/git.mjs';
import { globToRegExp } from '../lib/glob.mjs';
import { idsInTitle } from '../lib/junit.mjs';
import { getAdapter } from '../lib/extensions.mjs';
import { parsePlanTasks } from './publish-tasks.mjs';

export const usage = 'baco plan-freshness <ENT-NNN | path/to/plano.md> [--json] [--cwd <dir>]';

const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });

export async function run(args, ctx) {
  const arg = args._[0];
  if (!arg) return usageError();
  let planPath;
  let planLabel = arg;
  if (/\.md$/i.test(arg) || /[\\/]/.test(arg)) {
    planPath = resolve(ctx.cwd, arg);
  } else {
    if (!ENT_ID.test(arg)) return usageError();
    planPath = join(deliveryDir(ctx.root, ctx.config, arg), 'plano.md');
    planLabel = arg;
  }
  const planText = readText(planPath); // ENOENT -> 65 in the dispatcher
  const { specs } = readPlanHeader(planText);
  // A plan that names no spec cannot be fresh: nothing was checked.
  if (!specs.length) return { code: 1, data: { stale: [], noSpecs: true }, messages: [{ key: 'freshness.no_specs', params: { plan: planLabel } }] };
  const specRoot = ctx.root ?? ctx.cwd;
  const stale = [];
  for (const s of specs) {
    const file = resolve(specRoot, s.path);
    const current = existsSync(file) ? readSpec(file).version : null;
    const a = numeric(s.version);
    const b = numeric(current);
    if (current === null || a === null || b === null || a !== b) {
      stale.push({ path: s.path, planned: s.version, current });
    }
  }
  const messages = [{ key: 'freshness.summary', params: { plan: planLabel, total: specs.length, stale: stale.length } }];
  for (const s of stale) messages.push({ key: 'freshness.stale', params: { path: s.path, planned: s.planned ?? '-', current: s.current ?? '-' } });
  messages.push({ key: stale.length ? 'freshness.stale_plan' : 'freshness.fresh' });
  if (stale.length) return { code: 1, data: { stale }, messages };
  // Check exclusions before reporting any non-blocking scope and staffing warnings.
  const scope = computeDeliveryScope({ root: specRoot, planText, config: ctx.config });
  const unmarked = unmarkedCriteria(scope);
  // A test tag can cover an earlier slice. Ask the planner to separate regression
  // from future work before trace has to reject an out-of-scope proof.
  if (ctx.root && scope.outOfScope.length) {
    const patterns = ctx.config.tests.patterns.map(globToRegExp);
    const tagged = new Set();
    for (const path of git(['ls-files', '-z'], ctx.root).split('\0')) {
      if (!patterns.some(p => p.test(path)) || !lstatSync(join(ctx.root, path), { throwIfNoEntry: false })?.isFile()) continue;
      for (const id of idsInTitle(readText(join(ctx.root, path)))) tagged.add(id);
    }
    const taggedOutside = scope.outOfScope.filter(id => tagged.has(id));
    if (taggedOutside.length) {
      messages.push({ key: 'freshness.tagged', params: { ids: taggedOutside.join(', ') } });
      return { code: 1, data: { stale, taggedOutside }, messages };
    }
  }
  if (unmarked.length) messages.push({ key: 'approve_plan.unmarked', params: { ids: unmarked.join(', ') } });
  const opsExt = getAdapter(ctx, 'ops');
  const { agents, messages: unread } = opsExt?.agentWarnings ? opsExt.agentWarnings(planText, ctx.config, parsePlanTasks(planText, ctx.config.roles).tasks) : { agents: null, messages: [] };
  return { code: 0, data: { stale, ...(unmarked.length ? { unmarked } : {}), ...(agents ? { agents } : {}) }, messages: [...messages, ...unread] };
}
