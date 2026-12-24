import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliveryDir, ENT_ID, nextNumber, readPlanHeader } from '../lib/delivery.mjs';
import { commitFiles, failure, onDelivery, safePath } from '../lib/delivery-work.mjs';
import { fold, readText } from '../lib/markdown.mjs';
import { qaPathFor } from '../lib/qa.mjs';
import { t } from '../lib/messages.mjs';
import { agentRows, modelAt, runnable, wholeReviewer } from '../lib/planagents.mjs';
import { logCommandEvent } from '../lib/events.mjs';
import { alwaysFocus, citationProblem } from '../lib/verdict.mjs';
import { readFindingTask } from './import-verdict.mjs';
import { run as trace } from './trace.mjs';
import { MODES, run as handoff } from './build-handoff.mjs';
import { shellQuote } from './run-tests.mjs';

export const usage = 'baco review-round ENT-NNN [--mode pacote|repositorio|pr] [--check <ID>]... [--json] [--cwd <dir>]';
const cli = fileURLToPath(new URL('../baco.mjs', import.meta.url));

function planMode(plan) {
  const header = fold(plan).replace(/[*`]/g, '');
  const value = /^\s*(?:revisao externa|modo de revisao|handoff)\s*:\s*(.*)$/m.exec(header)?.[1];
  return /\b(pr|repositorio|pacote)\b/.exec(value ?? '')?.[1] ?? 'pr';
}

// The calls of this round, from the primary entry of each row of the approved agents table, and the reviews
// with none (`uncalled`): no row, a review split by part or a row the engine cannot read. Never picks a
// reserve or invents a model or effort.
function reviewerCalls(ctx, plan, ent, data, brief) {
  const { root, config, lang } = ctx;
  const calls = [];
  const uncalled = [];
  const focus = alwaysFocus(config);
  const strong = data.conference?.some(id => {
    const cite = readFindingTask(join(root, dirname(brief.plan), 'tarefas'), id)?.cite;
    const item = /^foco:\s*(.+)/i.exec(cite)?.[1];
    return item && !citationProblem({ focus: item }, { focus });
  });
  const rows = agentRows(plan, config);
  for (const agent of ['final-reviewer', 'pr-reviewer']) {
    const final = agent === 'final-reviewer';
    if (final && data.conference) continue;
    if (!final && (data.mode !== 'pr' || config.review.pr.reviewer === 'pessoa')) continue;
    const [option] = wholeReviewer(rows, agent);
    if (!runnable(option)) { uncalled.push(agent); continue; }
    const { harness, effort } = option;
    const model = data.conference ? modelAt(rows, config, option, strong ? 'forte' : 'medio') : option.model;
    const answer = final ? data.finalReport : relative(root, data.answer);
    const prompt = final ? t(lang, 'round.final', brief) : t(lang, 'round.pr', {
      request: relative(root, data.request),
      focus: focus.length || config.review.focus.suggestion.length ? t(lang, 'round.focus') : '',
    });
    const note = t(lang, final ? 'round.final_note' : 'round.pr_note', { round: final ? brief.round : data.round });
    calls.push(['node', cli, 'harness-run', 'start', '--harness', harness, '--agent', agent,
      '--model', model, '--prompt', prompt, '--answer', answer, '--effort', effort,
      '--ent', ent, '--phase', '7', '--note', note].map(shellQuote).join(' '));
  }
  return { calls, uncalled };
}

export async function run(args, ctx) {
  const [ent] = args._;
  if (args._.length !== 1 || !ENT_ID.test(ent) || (args.flags.mode !== undefined && !MODES.includes(args.flags.mode)) ||
      [].concat(args.flags.check ?? []).some(id => typeof id !== 'string')) return failure(64, 'cli.usage', { usage });
  if (!onDelivery(ctx, ent)) return failure(65, 'work.checkout', { ent });
  const { root, config, lang } = ctx;
  const dir = deliveryDir(root, config, ent);
  const rev = join(dir, 'revisao');
  const planPath = relative(root, join(dir, 'plano.md'));
  const plan = readText(join(root, planPath));
  const { specs, baseRef } = readPlanHeader(plan);
  const mode = args.flags.mode ?? planMode(plan);
  const traces = [], qa = [];
  const data = { mode, traces };
  const local = { ...ctx, cwd: root };
  const fail = (code, detail) => failure(code, 'round.failed', { step: data.step, detail }, data);
  data.step = 'trace';
  if (!specs.length) return fail(1, planPath);
  try {
    for (const { path: spec } of specs) {
      const file = join(rev, 'trace-' + basename(spec, '.md') + '.json');
      const out = relative(root, file);
      const scenarios = relative(root, qaPathFor(resolve(root, spec)));
      if (!safePath(root, file) || traces.includes(out)) return fail(1, out);
      const input = { _: [], flags: { spec, qa: scenarios, delivery: ent, out } };
      const result = await trace(input, local);
      logCommandEvent('trace', input, local, result);
      if (result.code) {
        data.failedTrace = result.data;
        return { ...fail(1, spec), messages: result.messages };
      }
      traces.push(out);
      qa.push(scenarios);
    }
    data.step = 'commit';
    data.traceCommit = commitFiles(root, traces, 'docs(' + ent + '): record delivery traces');
    data.step = 'build-handoff';
    const target = join(rev, 'handoff-' + nextNumber(rev, 'handoff') + '.md');
    if (!safePath(root, target)) return fail(4, target);
    const adr = [...new Set(plan.match(/(?:[\w.-]+\/)+ADR-[\w.-]+\.md/gi) ?? [])];
    if (adr.some(path => !safePath(root, resolve(root, path)))) return fail(4, adr.join(', '));
    const flags = { mode, trace: traces, check: args.flags.check, adr, qa: mode === 'pr' ? qa : undefined };
    const result = await handoff({ _: [ent], flags }, local);
    if (result.code) return fail(4, result.messages.map(m => t(lang, m.key, m.params)).join(' '));
    Object.assign(data, result.data);
    data.step = 'commit';
    data.handoffCommit = commitFiles(root, [relative(root, data.file)], 'docs(' + ent + '): prepare review round ' + data.round);
    delete data.step;
    data.request ??= mode === 'repositorio' ? join(data.dest, 'REVISAO.md') : data.file;
    const round = nextNumber(rev, 'revisao-final');
    data.finalReport = relative(root, join(rev, 'revisao-final-' + round + '.md'));
    Object.assign(data, reviewerCalls(ctx, plan, ent, data, { plan: planPath, base: baseRef, round, qa: qa.join(', '), adr: adr.join(', ') || '-' }));
    return { code: 0, data, messages: [
      { key: 'round.ready', params: { request: data.request, traces: traces.join(', ') } },
      ...data.calls.map(call => ({ key: 'round.call', params: { call } })),
      ...data.uncalled.map(agent => ({ key: 'round.no_call', params: { agent } })),
    ] };
  } catch (e) {
    if (!data.step) throw e;
    return fail(data.step === 'trace' ? 1 : data.step === 'commit' ? 5 : 4, e.message);
  }
}
