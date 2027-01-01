import { join } from 'node:path';
import { deliveryDir, ENT_ID, readPlanScope } from '../lib/delivery.mjs';
import { readText } from '../lib/markdown.mjs';
import { builderCell, extractPlanYaml, validatePlanYaml, taskReviewerRequired } from '../lib/plan-yaml.mjs';
import { uxIssues } from '../lib/ux.mjs';
import { t } from '../lib/messages.mjs';

export const usage = 'baco plan-summary <ENT-NNN> [--json] [--cwd <dir>]';
const taskHeader = 'Tarefa|O que muda|Frente|Risco|Implementador|Revisor|Dependências';
const roleHeader = 'Papel|Ferramenta|Modelo|Esforço';
const cells = s => s.trim().replace(/^\||\|$/g, '').split('|').map(x => x.trim().replace(/[*\x60]/g, ''));
const exact = ([tool, model, effort]) => !!tool && /\d/.test(model ?? '') &&
  /^(alto|m[eé]dio|baixo|low|medium|high|xhigh|max)$/i.test(effort);
export function validTables(text) {
  const lines = text.split('\n').map(cells);
  const rows = header => {
    const i = lines.findIndex(row => row.join('|') === header);
    if (i < 0 || lines[i + 1]?.length !== lines[i].length || !lines[i + 1].every(x => /^:?-{2,}:?$/.test(x))) return [];
    const list = [];
    for (const row of lines.slice(i + 2)) {
      if (row.length !== lines[i].length) break;
      list.push(row);
    }
    return list;
  };
  const tasks = rows(taskHeader), roles = rows(roleHeader);
  return tasks.length > 0 && new Set(tasks.map(r => r[0])).size === tasks.length && tasks.every(r => /^T-\d+$/.test(r[0]) && exact(r[4].split(' ')) &&
    (r[5] === '-' || exact(r[5].split(' ')))) && roles.every(r => exact(r.slice(1))) &&
    ['Condutor', 'Planejador', 'Revisor de conjunto', 'Reconciliador'].every(label => roles.some(r => r[0].startsWith(label)));
}

const row = cols => '| ' + cols.map(x => String(x ?? '-').replace(/[|\n]/g, ' ')).join(' | ') + ' |';
const header = s => [row(s.split('|')), row(s.split('|').map(() => '---'))];
function assignment(value) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value === 'string') {
    const match = /^([\w.-]+)\s*[:/]\s*(.+?)(?:\s*[@,]\s*(alto|m[eé]dio|baixo|low|medium|high|xhigh|max))?$/.exec(value.split(';')[0].trim());
    const [, tool, model, effort] = match ?? [];
    return [tool, model, effort ?? model?.match(/-(high|low|medium)$/)?.[1]];
  }
  return [value?.harness, value?.model, value?.effort];
}

export async function run(args, ctx) {
  const [id] = args._;
  if (args._.length !== 1 || !ENT_ID.test(id)) return { code: 64, messages: [{ key: 'cli.usage', params: { usage } }] };
  const dir = deliveryDir(ctx.root, ctx.config, id);
  const md = readText(join(dir, 'plano.md'));
  const { plan } = extractPlanYaml(md);
  const { errors, policy } = validatePlanYaml(plan, ctx.config);
  const fail = field => ({ code: 2, data: { field }, messages: [{ key: 'summary.invalid', params: { field } }] });
  if (errors.length || plan.delivery !== id) return fail(errors.join(', ') || 'delivery');
  const warnings = uxIssues(plan, ctx);
  if (warnings.length && ctx.config.ux?.mode === 'required') return { code: 2, data: { warnings }, messages: warnings };
  const roles = { ...ctx.config.roles, ...plan.roles };
  const tasks = plan.tasks;
  const scope = readPlanScope(md);
  const cas = scope.coveredByTask;
  if (scope.contradictions.length) return fail('out_of_scope.cas');
  const lines = [t(ctx.lang ?? 'pt-BR', 'summary.open', { id, tasks: tasks.length, cas: cas.size, track: policy.effective }),
    '', ...header(taskHeader)];
  for (const task of tasks) {
    const builder = assignment(builderCell(task, roles));
    const reviewer = taskReviewerRequired(md, ctx.config) ? assignment(task.reviewer ?? roles.task_reviewer) : null;
    if (!exact(builder) || (reviewer && !exact(reviewer))) return fail(task.id);
    lines.push(row([task.id, task.title, task.part, task.risk, builder.join(' '), reviewer?.join(' ') ?? '-', [].concat(task.depends_on ?? []).join(', ') || '-']));
  }
  lines.push('', ...header(roleHeader));
  const assignments = [['Condutor', roles.conductor], ['Planejador', roles.planner]];
  for (let i = 0; i < policy.reviewPasses; i++) assignments.push(['Revisor de conjunto ' + (i ? 'B' : 'A'),
    plan.review?.reviewers?.[i] ?? roles.final_reviewer]);
  if ((plan.review?.acceptance_validator ?? policy.acceptanceValidator) !== 'off') assignments.push(['Validador de aceite', roles.acceptance_validator]);
  assignments.push(['Reconciliador', roles.reconciler]);
  for (const [label, value] of assignments) {
    const actor = assignment(value);
    if (!exact(actor)) return fail(label);
    lines.push(row([label, ...actor]));
  }
  const exceptions = [
    ['Trilho', policy.triggers],
    ['Fora', [...scope.outOfScope, ...(plan.out_of_scope?.scenarios ?? [])]],
    ['Exceções de teste', [...(plan.guard_allow?.ids ?? []), ...(plan.guard_allow?.untagged ?? [])]],
    ['Manuais herdados', plan.inherited_manuals?.map(m => [m.ct, ...m.sensitive_paths].join(' '))],
  ].filter(([, values]) => values?.length).map(([label, values]) => label + ' (' + values.join(', ') + ')');
  if (exceptions.length) lines.push('', t(ctx.lang ?? 'pt-BR', 'summary.exceptions', { items: exceptions.join(', ') }));
  const text = lines.join('\n');
  return { code: 0, data: { text, warnings }, messages: [{ key: 'cli.raw', params: { text } }, ...warnings] };
}
