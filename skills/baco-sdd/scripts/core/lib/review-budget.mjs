import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { numberedFiles } from './delivery.mjs';
import { readText } from './markdown.mjs';
import { extractPlanYaml } from './plan-yaml.mjs';

const correction = /^(INT|FIX|CI)-\d+$/;
const files = dir => existsSync(dir) ? readdirSync(dir) : [];
const read = path => existsSync(path) ? readText(path) : '';

// Count completed review rounds, including merged fixes on the main checkout.
// Unattributed fixes share a bucket instead of resetting the counter on rename.
export function reviewBudget(ctx, dir, id, main = dir, proposed = null) {
  const pa = ctx.adapters?.ops?.planAgents;
  const plan = read(join(main, 'plano.md'));
  const tasks = extractPlanYaml(plan).plan?.tasks ?? [];
  const source = key => (key === id && proposed) || read(join(dir, 'tarefas', key + '.md')) || read(join(main, 'tarefas', key + '.md'));
  const cls = key => pa?.classOf(pa.taskRow(source(key), 'Classe') || tasks.find(t => t.id === key)?.risk || '') ?? 'standard';
  const rows = pa?.agentRows(plan, ctx.config);
  const limit = key => pa?.maxReviews(rows, ctx.config, cls(key)) ?? ctx.config.review?.task_rounds?.[cls(key)] ?? 3;
  const rounds = (folder, key) => numberedFiles(join(folder, 'revisao'), key + '-revisao').at(-1)?.num ?? 0;
  const count = key => Math.max(rounds(dir, key), rounds(main, key));
  if (!correction.test(id)) return { max: limit(id), used: 0, origins: [id] };
  // Include attempts abandoned before a report. A new id costs at least one round.
  const starts = new Map(), builds = new Map();
  const ent = /^ENT-\d+/.exec(basename(main))?.[0];
  if (ctx.root && ent) {
    const runs = join(ctx.root, '.baco', 'logs', 'harness-run');
    for (const name of files(runs).filter(f => f.endsWith('.json'))) {
      try {
        const st = JSON.parse(read(join(runs, name)));
        if (st.ent !== ent || !correction.test(st.correction) || !Array.isArray(st.origins)) continue;
        starts.set(st.correction, st.origins);
        if (st.mode === 'implementer') builds.set(st.correction, (builds.get(st.correction) ?? 0) + 1);
      } catch { /* concurrent replacement */ }
    }
  }
  const originsOf = key => {
    if (starts.has(key)) return starts.get(key);
    const md = source(key);
    const explicit = /^\|\s*Origem\s*\|([^|]+)/im.exec(md)?.[1];
    const refs = (explicit || md).match(/\bT-\d+\b/g) ?? [];
    if (!refs.length) for (const task of tasks) {
      if ([task.files, task.tests, task.cas].flat().some(f => f && md.includes(f))) refs.push(task.id);
    }
    return refs.length ? [...new Set(refs)] : ['unassigned'];
  };
  const origins = originsOf(id);
  const keys = new Set([dir, main].flatMap(d => files(join(d, 'revisao')))
    .map(name => /^((?:INT|FIX|CI)-\d+)-revisao-\d+\.md$/.exec(name)?.[1]).filter(Boolean));
  for (const key of starts.keys()) keys.add(key);
  const budgets = origins.map(origin => {
    const max = limit(origin === 'unassigned' ? id : origin);
    let used = origin === 'unassigned' ? 0 : count(origin);
    for (const key of keys) if (key !== id && originsOf(key).includes(origin)) used += Math.max(1, count(key), builds.get(key) ?? 0);
    return { max: Math.min(max, used + limit(id)), used, origins, builds: builds.get(id) ?? 0 };
  });
  return budgets.sort((a, b) => (a.max - a.used) - (b.max - b.used))[0];
}
