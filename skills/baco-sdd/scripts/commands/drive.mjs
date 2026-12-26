import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ENT_ID, deliveryDir, latestVerdict, numberedFiles } from '../lib/delivery.mjs';
import { onDelivery, failure } from '../lib/delivery-work.mjs';
import { readPlanApprovalAt } from '../lib/plan-approval.mjs';
import { reviewMode, testLayers } from '../lib/config.mjs';
import { fold, readText, tables } from '../lib/markdown.mjs';
import { mainCheckout, worktrees, revParse, refExists } from '../lib/git.mjs';
import { agentRows, classOf, maxReviews, taskIds, taskRow } from '../lib/planagents.mjs';
import { decide, checkEvents } from '../lib/drive.mjs';
import { freshnessCheck, verdictHolds } from './acceptance-report.mjs';
import { t } from '../lib/messages.mjs';
import { run as progress, retomadaFields } from './progress.mjs';
import { run as fresh } from './plan-freshness.mjs';
import { gitMergedTasks } from './board.mjs';
import { parsePlanTasks } from './publish-tasks.mjs';

export const usage = 'baco drive ENT-NNN [--json] [--cwd <dir>]';

// Keep the declared order, even when a later ID precedes an earlier one.
export function schedule(plan, files, config) {
  const rows = agentRows(plan, config);
  const planned = parsePlanTasks(plan,{includeDependsOn:true}).tasks;
  const lanes = tables(plan).find(tb => fold(tb.headers[0]).trim() === 'faixa'
    && fold(tb.headers[1] ?? '').trim().startsWith('tarefas'));
  if (!lanes || !planned.length) return null;
  const tasks = [];
  for (const { cells } of lanes.rows) {
    const lane = cells[0].replace(/[\x60*]/g,'').trim();
    const ids = cells[1].replace(/[\x60*]/g,'').trim().split(/\s*,\s*/);
    for (const id of ids) {
      const item = planned.find(x => x.id === id);
      const file = files.get(id);
      if (!lane || !item || !file || tasks.some(x => x.id === id)
        || item.lane !== lane || taskRow(file,'Faixa') !== lane) return null;
      const values = [item.deps,taskRow(file,'(?:Dependências|Dependencias|Depende de)')];
      const deps = [...new Set(values.flatMap(value => /^(nenhum[a]?|-)$/.test(fold(value))
        ? [] : value.toUpperCase().replace(/[\x60*]/g,'').split(/\s*,\s*/)))];
      const cls = classOf(taskRow(file,'Classe'));
      if (!cls || deps.some(d => !planned.some(x => x.id === d))) return null;
      tasks.push({id,lane,deps,max:maxReviews(rows, config, cls)});
    }
  }
  return tasks.length === planned.length ? tasks : null;
}

// A batch table adds a constraint to lanes. Never infer a handover from a free slot.
export function batchScope(plan, progressText) {
  const batches = tables(plan).find(tb => fold(tb.headers[0]).trim() === 'trecho');
  if (!batches) return null;
  const where = retomadaFields(progressText)['onde esta'] ?? '';
  const ids = [...where.matchAll(/\btrecho\s+(\d+)\b/gi)];
  const col = batches.headers.findIndex(h => fold(h).trim() === 'tarefas');
  const rows = batches.rows.filter(r => r.cells[0].trim() === ids[0]?.[1]);
  if (ids.length !== 1 || rows.length !== 1 || col < 0) return [];
  return [...taskIds(rows[0].cells[col])];
}

export async function snapshot(ent, ctx) {
  const {root,config} = ctx;
  const dir = deliveryDir(root,config,ent);
  const args = {_: [ent],flags:{}};
  const {data:p} = await progress({...args,flags:{events:String(Number.MAX_SAFE_INTEGER)}},{...ctx,includeCallTasks:true});
  if (/^(fim$|entrega concluída\b)/i.test(p.situation)) return {finished:true};
  if (mainCheckout(root) || !onDelivery(ctx,ent)) return {wrongBranch:true};
  const plan = join(dir,'plano.md');
  if (!existsSync(plan) || !readPlanApprovalAt({root,dir,ref:'HEAD'}) || (await fresh(args,ctx)).code) return {invalid:true};
  const ids = [...p.tasks.done,...p.tasks.pending,...p.tasks.inProgress.map(x => x.id)];
  const files = new Map();
  for (const id of ids.filter(x => /^T-\d+$/.test(x))) {
    const path = join(dir,'tarefas',id+'.md');
    if (existsSync(path)) files.set(id,readText(path));
  }
  const planText = readText(plan);
  const tasks = schedule(planText,files,config);
  if (!tasks || tasks.length !== files.size) return {invalid:true};
  const merged = gitMergedTasks(root,ent,ids);
  const trees = worktrees(root);
  const checks = {};
  for (const id of ids.filter(id => !files.has(id) && !merged.has(id))) {
    if (!/^(INT|FIX|CI)-\d+$/.test(id)) return {invalid:true};
    const path = join(dir,'tarefas',id+'.md');
    if (!existsSync(path)) return {invalid:true};
    const file = readText(path);
    const cls = classOf(taskRow(file,'Classe'));
    // Grouping and dependencies of corrections need a separate review.
    tasks.push({id, lane:taskRow(file,'Faixa'), correction:true,
      max:cls ? maxReviews(agentRows(planText,config),config,cls) : null});
  }
  const rel = relative(root,dir);
  const blocking = p.waiting.blocking;
  if (!p.waiting.readable || !/^rodando$/i.test(p.situation)
    || blocking.some(x => !tasks.some(task => x.includes(task.id)))) return {paused:true};
  for (const task of tasks) {
    const id = task.id;
    task.path = join(rel,'tarefas',id+'.md');
    task.done = merged.has(id);
    if (task.done) continue;
    if (p.tasks.done.includes(id)) return {paused:true};
    const branch = 'baco/'+ent+'-'+id;
    const tree = trees.find(x => x.branch === branch);
    task.waiting = blocking.some(x => x.includes(id));
    task.running = p.activeCalls.some(call => call.tasks.includes(id));
    const ref = 'refs/heads/'+branch;
    const tip = refExists(ref,root) ? revParse(ref,root) : null;
    checks[id] = checkEvents(p.events,id,tip);
    task.active = task.running || task.correction || task.waiting || !!tree || !!tip
      || p.tasks.inProgress.some(x => x.id === id);
    if (!tree) continue;
    const reports = numberedFiles(join(tree.path,rel,'revisao'),id+'-revisao');
    if (reports.length) {
      task.report = join(relative(root,tree.path),rel,'revisao',reports.at(-1).name);
      task.round = reports.at(-1).num;
    }
  }
  const rev = join(dir,'revisao');
  const last = prefix => numberedFiles(rev,prefix).at(-1)?.num ?? 0;
  const parsed = latestVerdict(rev);
  const verdict = parsed?.verdict;
  if (last('veredito') && !verdict) return {paused:true};
  const tests = p.events.filter(e => e.kind === 'run-tests' && !e.task);
  const head = revParse('HEAD',root);
  const isCurrent = freshnessCheck({root,config,head});
  const handoff = last('handoff') > last('veredito');
  const stale = !!parsed && !handoff && !verdictHolds({verdict:parsed,isCurrent,head,root,config}).holds;
  const layers = testLayers(config,{quick:true});
  const quick = tests.some(({code,detail:d}) => code === 0 && !d?.dirty && d?.commit && isCurrent(d.commit)
    && !d.args?.length && layers.length && layers.every(l => d.layers?.split(', ').includes(l+' --quick')));
  return {tasks, parallel:config.parallel, calls:p.activeCalls.map(x => x.id),
    scope:batchScope(planText,readText(join(dir,'progresso.md'))),
    unassigned:p.activeCalls.some(c => !c.tasks.some(id => ids.includes(id))),
    checks, ...checkEvents(p.events,null,head), quick, lean:reviewMode(config)==='enxuto',
    corrections:ids.some(id => /^(INT|FIX)-/.test(id) && !merged.has(id)),
    handoff, stale, verdict, autoFix:config.review.pr.auto_fix,
    human:config.review.pr.reviewer === 'pessoa' && (handoff || !verdict)
      || (config.review.pr.reviewer === 'ambos' && !handoff && verdict === 'aprovado' && parsed.source !== 'person')};
}

export async function run(args,ctx) {
  const [ent] = args._;
  if (args._.length !== 1 || !ENT_ID.test(ent) || args.passthrough?.length
    || Object.keys(args.flags).some(k => !['json','cwd'].includes(k))) return failure(64,'cli.usage',{usage});
  const cards = decide(await snapshot(ent,ctx));
  const messages = cards.map(c => ({key:'drive.card',params:{
    type:c.type, task:c.task ?? '', text:t(ctx.lang,'drive.'+c.action), rule:c.rule,
    detail:c.command ?? c.report ?? c.path ?? '',
  }}));
  return {code:0,data:{delivery:ent,preview:true,cards},messages};
}
