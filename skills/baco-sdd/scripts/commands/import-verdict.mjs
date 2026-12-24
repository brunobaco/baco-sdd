import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { computeDeliveryScope, deliveryDir, nextNumber, nextFindingNumber, latestHandoff, numberedFiles, ENT_ID } from '../lib/delivery.mjs';
import { fold, readText } from '../lib/markdown.mjs';
import { t } from '../lib/messages.mjs';
import { cutTitle } from '../lib/github-issues.mjs';
import { parseVerdict, hasScopeSection, requiresFix, stillOpen, VerdictError, readReviewMarker, leanOutcome, citeText, alwaysFocus } from '../lib/verdict.mjs';

export { parseVerdict, VerdictError };
export const usage = 'baco import-verdict <ENT-NNN> <file|-> [--json] [--cwd <dir>]';

const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });

// The same fields every other task file has (templates/pt-BR/tarefa.md). Critical and material
// risk findings are `arriscada`; level and effort come from `models`; the lane is `FIX`. A finding
// that cites a criterion (mode enxuto) fills the CAs field with it.
function fixFields(entId, name, finding, config) {
  const risky = finding.severity === 'crítico' || finding.impact === 'risco';
  const m = config?.models?.[risky ? 'risky' : 'standard'];
  const file = finding.location ? finding.location.replace(/:\d+(?:[-:]\d+)*$/, '') : null;
  return [
    '| Campo | Valor |',
    '|---|---|',
    `| Entrega | \`${entId}\` |`,
    `| CAs | \`${finding.cite?.criterion ?? 'a definir pelo implementador (achado da revisão)'}\` |`,
    `| Classe | \`${risky ? 'arriscada' : 'padrão'}\` |`,
    `| Nível/esforço | \`${m ? `${m.level}/${m.effort}` : risky ? 'forte/medio' : 'medio/medio'}\` |`,
    '| Harness e modelo | `o que o plano dá aos implementadores da classe` |',
    `| Faixa | \`${name.split('-')[0]}\` |`,
    `| Arquivos prováveis | \`${file ?? 'a definir pelo implementador'}\` |`,
    `| Branch | \`baco/${entId}-${name}\` |`,
    '| Dependências | `nenhuma` |',
    '| Parada humana | `não` |',
    '',
    '## Testes da tarefa',
    '',
    '- a escrever: teste que falha antes da correção (achado que pede só prova, como cenário manual, homologação ou registro: troque por "evidência: <o que falta>", sem teste novo)',
    '',
  ];
}

// The header lines of a finding task (`tarefas/FIX-NN.md`, or an `INT-NN.md`/`CI-NN.md` the conductor
// wrote with the same lines): { id, severity, location, text, cite, origin, branch }, severity null when the file has no
// valid `Gravidade` line; null when the file does not exist.
export function readFindingTask(tasksDir, id) {
  const file = join(tasksDir, `${id}.md`);
  if (!existsSync(file)) return null;
  const body = readText(file);
  const lines = body.split('\n');
  const branch = /^\|\s*Branch\s*\|\s*`?(baco\/ENT-\d{3}-(?:FIX|INT)-\d+)/m.exec(body)?.[1];
  const field = (name) => {
    const line = lines.find((l) => fold(l).replace(/[*_`]/g, '').trim().startsWith(`- ${name}:`));
    return line ? line.replace(/^[^:]*:\s*/, '').replace(/^[*_`\s]+|[*_`\s]+$/g, '').trim() : null;
  };
  const sev = fold(field('gravidade') ?? '');
  const severity = sev.startsWith('critic') ? 'crítico' : sev.startsWith('importante') ? 'importante' : sev.startsWith('sugest') ? 'sugestão' : null;
  const location = field('local');
  return { id, branch, severity, location: location && location !== '—' && location !== '-' ? location : null,
    text: field('descricao') ?? id, cite: field('cita'), origin: field('origem') };
}

// Mode enxuto: the acceptance criteria of the delivery (the plan's specs, without the ones marked
// `fora desta entrega`) and the `always` focus items (plus `prompt injection` when the product calls
// an AI model, as the plan adds it) that a mandatory `importante` may cite.
export function leanContext(ctx, dir) {
  let planText = '';
  try { planText = readText(join(dir, 'plano.md')); } catch { /* no plan: no criterion can be cited */ }
  const scope = computeDeliveryScope({ root: ctx.root, planText, config: ctx.config });
  const out = new Set(scope.outOfScope);
  return { criteria: new Set(scope.universeCas.filter((id) => !out.has(id))), focus: alwaysFocus(ctx.config) };
}

const reasonText = (lang, reason) => t(lang, `verdict.lean.reason.${reason}`);

// Parses a verdict text and records it for the delivery: veredito-NN.md with the parsed footer and one
// FIX task per required finding. Shared by import-verdict and import-pr-verdict.
// `requireScope` (the agent reviewer's answer, `import-pr-verdict`): the answer must also say, in a
// non-empty "O que foi conferido" section, what the reviewer checked. `source`: who gave the verdict,
// recorded in the footer (`agent` from import-pr-verdict, `person` from import-verdict); a footer
// written before it existed has none, read as unknown. `handoffText`: the answered handoff as
// committed (import-pr-verdict); otherwise it is read from disk.
// Mode enxuto is decided by the answered handoff (its second line, `readReviewMarker`), never by the
// current config, so a request and its answer always follow the same rules. There an `importante` is a
// fix only with a valid citation; a conferência checks the findings it lists. For the agent reviewer
// the recorded verdict follows the rule (`ajustes` exactly when a fix was created, `bloqueio` kept) and
// the reviewer's own word is kept as `reviewerVerdict`; a person's verdict is never changed: one that
// contradicts the rule is refused, to be asked again.
export function importVerdictText(text, entId, ctx, { requireScope = false, requireImpact = false, source = null, handoffText = null } = {}) {
  const dir = deliveryDir(ctx.root, ctx.config, entId);
  const revDir = join(dir, 'revisao');
  const tasksDir = join(dir, 'tarefas');
  // R21: this verdict answers the latest handoff that exists now; its head is what was reviewed.
  const answered = latestHandoff(revDir);
  const marker = readReviewMarker(handoffText ?? (answered ? readFileSync(join(revDir, answered.name), 'utf8') : null));
  let parsed;
  let outcome = null;
  try {
    parsed = parseVerdict(text, { requireImpact, lean: Boolean(marker) });
    if (requireScope && !hasScopeSection(text)) throw new VerdictError({ key: 'verdict.reason.no_scope' });
    if (marker) {
      if (!marker.conference && parsed.checks?.length) throw new VerdictError({ key: 'verdict.reason.check_unknown', params: { id: parsed.checks[0].id } });
      // A finding under check whose task lost its severity counts as `crítico`: never weaker than written.
      const conference = marker.conference
        ? marker.checks.map((id) => { const task = readFindingTask(tasksDir, id); return { id, severity: task?.severity ?? 'crítico', location: task?.location ?? null, text: task?.text ?? id, cite: task?.cite ?? null }; })
        : null;
      outcome = leanOutcome(parsed, { ...leanContext(ctx, dir), conference });
      if (source !== 'agent') {
        if (parsed.verdict === 'aprovado' && outcome.fixes.length) throw new VerdictError({ key: 'verdict.reason.contradictory' });
        if (parsed.verdict !== 'aprovado' && !outcome.fixes.length && !outcome.open) throw new VerdictError({ key: 'verdict.reason.no_required_fix', params: { verdict: parsed.verdict } });
      }
    }
  } catch (e) {
    if (e instanceof VerdictError) return { code: 1, data: {}, messages: [{ key: 'verdict.invalid', params: { reason: t(ctx.lang, e.reason.key, e.reason.params) } }] };
    throw e;
  }

  let verdict = parsed.verdict;
  // An earlier finding the reviewer left open keeps its `ajustes`, even with no new task to create.
  if (outcome && source === 'agent' && verdict !== 'bloqueio') {
    verdict = outcome.fixes.length || (outcome.open && parsed.verdict !== 'aprovado') ? 'ajustes' : 'aprovado';
  }
  // Earlier findings still open get no new task (under check, the conferência decides): say so.
  const checked = new Set(marker?.checks ?? []);
  const leftOpen = (parsed.previous ?? []).filter((p) => stillOpen(p) && !checked.has(p.id));
  const lean = outcome ? {
    mode: 'enxuto',
    ...(verdict !== parsed.verdict ? { reviewerVerdict: parsed.verdict } : {}),
    pending: outcome.pending, residuals: outcome.residuals, outOfScope: parsed.outOfScope ?? [],
  } : null;

  mkdirSync(revDir, { recursive: true });
  const num = nextNumber(revDir, 'veredito');
  const footer = { ...parsed, verdict, handoff: answered?.name ?? null, reviewedHead: answered?.head ?? null, ...(source ? { source } : {}), ...(lean ?? {}) };
  writeFileSync(join(revDir, `veredito-${num}.md`), `${text.replace(/\s+$/, '')}\n\n<!-- baco:parsed ${JSON.stringify(footer).replace(/--/g, '-\\u002d')} -->\n`);
  const round = numberedFiles(revDir, 'veredito').length;

  // One task per fix: a finding of this answer, or (conferência) a `crítico` or cited `importante` still open.
  const toFix = outcome
    ? outcome.fixes.map((x) => (x.check
      ? { severity: x.check.severity, ...(x.check.cite ? { cite: x.check.cite } : {}), location: x.check.location ?? x.check.original.location, text: `${x.check.original.text} (na conferência: ${x.check.text})`, title: x.check.original.text, origin: `conferência de ${x.check.id}` }
      : { ...x.finding, origin: `achado ${x.index}` }))
    : parsed.findings.map((f, i) => (requiresFix(f) ? { ...f, origin: `achado ${i + 1}` } : null)).filter(Boolean);
  const fixes = [];
  const messages = [];
  for (const f of toFix) {
    mkdirSync(tasksDir, { recursive: true });
    const n = nextFindingNumber(dir, 'FIX', entId, ctx.root);
    const name = `FIX-${n}`;
    writeFileSync(join(tasksDir, `${name}.md`), findingTaskText(entId, name, f, `veredito-${num}, ${f.origin}`, ctx.config));
    fixes.push(`${name}.md`);
    messages.push({ key: 'verdict.fix_created', params: { file: `${name}.md` } });
  }

  const max = ctx.config.review?.external_rounds_max ?? 3;
  const observations = parsed.observations ?? [];
  const data = { verdict, round, fixes, ...(observations.length ? { observations } : {}), ...(lean ? { mode: lean.mode, ...(lean.reviewerVerdict ? { reviewerVerdict: lean.reviewerVerdict } : {}), pending: lean.pending, residuals: lean.residuals, outOfScope: lean.outOfScope } : {}) };
  messages.unshift({ key: 'verdict.imported', params: { verdict, round, fixes: fixes.length } });
  for (const p of leftOpen) messages.push({ key: 'verdict.previous_open', params: { text: p.text } });
  parsed.findings.forEach((f, i) => {
    if (f.unknownImpact) messages.push({ key: 'verdict.unknown_impact', params: { n: i + 1, label: f.unknownImpact } });
  });
  if (observations.length) messages.push({ key: 'verdict.observations', params: { n: observations.length } });
  if (lean) {
    if (lean.reviewerVerdict) messages.push({ key: 'verdict.lean.derived', params: { reviewer: lean.reviewerVerdict, verdict } });
    for (const p of lean.pending) messages.push({ key: 'verdict.lean.pending', params: { n: p.finding, severity: p.severity, reason: reasonText(ctx.lang, p.reason) } });
    for (const r of lean.residuals) messages.push({ key: 'verdict.lean.residual', params: { ref: r.ref, severity: r.severity, text: r.text } });
    for (const o of lean.outOfScope) messages.push({ key: 'verdict.lean.out_of_scope', params: { text: o } });
  }
  // The limit: rounds 1 to max may each open a fix cycle; round max + 1 still not approved asks the person.
  if (verdict !== 'aprovado') {
    if (round > max) {
      messages.push({ key: 'verdict.rounds_exceeded', params: { round, max } });
      return { code: 3, data, messages };
    }
    messages.push({ key: 'verdict.cycles', params: { round, max, decision: max + 1 } });
  }
  return { code: 0, data, messages };
}

export function findingTaskText(entId, name, f, origin, config) {
  return [
    `# ${name} | ${cutTitle(f.title ?? f.text, 60)}`,
    `- **Origem:** ${origin}`,
    `- **Gravidade:** ${f.severity}`,
    ...(f.impact ? [`- **Impacto:** ${f.impact}`] : []),
    ...(f.cite ? [`- **Cita:** ${citeText(f.cite)}`] : []),
    `- **Local:** ${f.location ?? '—'}`,
    `- **Descrição:** ${f.text}`,
    '',
    ...fixFields(entId, name, f, config),
  ].join('\n');
}

export async function run(args, ctx) {
  const [entId, source] = args._;
  if (!entId || !ENT_ID.test(entId) || !source) return usageError();
  deliveryDir(ctx.root, ctx.config, entId); // a missing delivery fails before stdin is read
  const text = source === '-' ? readFileSync(0, 'utf8') : readText(resolve(ctx.cwd, source));
  return importVerdictText(text, entId, ctx, { source: 'person' });
}
