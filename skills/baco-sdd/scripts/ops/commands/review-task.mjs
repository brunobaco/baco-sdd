import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliveryDir, ENT_ID, numberedFiles, readPlanHeader } from '../../core/lib/delivery.mjs';
import { failure, onDelivery, safePath } from '../../core/lib/delivery-work.mjs';
import { codePathspecs } from '../../core/lib/battery.mjs';
import { loadConfig, protectedBranches, reviewMode, testLayers } from '../../core/lib/config.mjs';
import { readEvents } from '../../core/lib/events.mjs';
import { diffQuiet, git, mainCheckout, refExists, worktrees } from '../../core/lib/git.mjs';
import { globToRegExp } from '../../core/lib/glob.mjs';
import { promptProblems } from '../lib/harnessprompt.mjs';
import { expandRefs } from '../../core/lib/ids.mjs';
import { normFile } from '../../core/lib/junit.mjs';
import { fold, headings, readText } from '../../core/lib/markdown.mjs';
import { t } from '../../core/lib/messages.mjs';
import { reviewBudget } from '../../core/lib/review-budget.mjs';
import { agentRows, builderMaker, carries, makerOf, maxReviews, modelAt, reviewedTask, reviewerFor, reviewerRow, runnable, taskRow } from '../lib/planagents.mjs';
import { qaPathFor, readQa } from '../../core/lib/qa.mjs';
import { readSpec } from '../../core/lib/spec.mjs';
import { alwaysFocus, focusItem, leanOutcome, parseVerdict, VerdictError } from '../../core/lib/verdict.mjs';
import { removeSandboxEmptyStubs } from '../../core/lib/worktree.mjs';
import { run as harnessRun } from './harness-run.mjs';
import { leanContext } from '../../core/commands/import-verdict.mjs';
import { shellQuote } from '../../core/commands/run-tests.mjs';
import { reviewBase, reviewedCommit, uncommitted } from '../../core/commands/task-close.mjs';

export const usage = 'baco review-task ENT-NNN <TASK-ID> [--note "<observação>"]... [--proof "<comando>: <resultado>"]... [--base <commit>] [--harness <entrada>] [--no-tests "<motivo>"] [--start [--wait [--max <segundos>]] [--de <dono>]] [--json] [--cwd <dir>]';

const cli = fileURLToPath(new URL('../../baco.mjs', import.meta.url));
const TEMPLATE = fileURLToPath(new URL('../../../templates/pt-BR/prompt-revisor-tarefa.md', import.meta.url));
const TASK = /^(?:T|INT|FIX|CI)-\d+$/;
const MAX_ARGS = 6;

const list = (v) => (v === undefined ? [] : [].concat(v));
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const posix = (from, to) => relative(from, to).split('\\').join('/');
const code = (s) => `\`${s}\``;
const joined = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} e ${items.at(-1)}`);
const oneLine = (s) => s.trim().replace(/\s+/g, ' ');

// `{{#NAME}}...{{/NAME}}` stays when NAME has a value, `{{^NAME}}...{{/NAME}}` when it has none (tags
// alone on their lines, or inside one line), then `{{NAME}}` is replaced in one pass, so a value is
// never read as a tag.
function render(template, vars) {
  let out = template;
  for (const re of [/^\{\{([#^])(\w+)\}\}\n([\s\S]*?)^\{\{\/\2\}\}\n/gm, /\{\{([#^])(\w+)\}\}(.*?)\{\{\/\2\}\}/g]) {
    for (let before = null; before !== out;) {
      before = out;
      out = out.replace(re, (_, kind, name, body) => (Boolean(vars[name]) === (kind === '#') ? body : ''));
    }
  }
  return out.replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name]).replace(/\n{3,}/g, '\n\n').trim();
}

// What the engine's reader refuses in a report (the reason in Portuguese, as the request is), or null.
function reportProblem(ctx, dir, file) {
  const reason = (key, params) => {
    const text = oneLine(t('pt-BR', key, params));
    // The refused line may quote a command or a path that no read-only request may carry.
    return params?.line && promptProblems(text, { mode: 'reader', folder: dir }).length ? oneLine(t('pt-BR', key, { ...params, line: '(linha no parecer)' })) : text;
  };
  const lean = reviewMode(ctx.config) === 'enxuto';
  try {
    const parsed = parseVerdict(readText(file), { lean });
    if (!lean || parsed.verdict === 'bloqueio') return null;
    const { fixes, open } = leanOutcome(parsed, leanContext(ctx, dir));
    if (parsed.verdict === 'aprovado' && fixes.length) return reason('verdict.reason.contradictory');
    if (parsed.verdict === 'ajustes' && !fixes.length && !open) return reason('verdict.reason.no_required_fix', { verdict: 'ajustes' });
    return null;
  } catch (e) {
    if (e instanceof VerdictError) return reason(e.reason.key, e.reason.params);
    throw e;
  }
}

const looksLikePath = (p) => /^[^\s-]\S*$/.test(p) && (p.includes('/') || /\.\w+$/.test(p));

// The backticked paths of `Testes da tarefa`.
function testFiles(md) {
  const hs = headings(md);
  const i = hs.findIndex((h) => fold(h.title).startsWith('testes da tarefa'));
  if (i < 0) return [];
  const body = md.split('\n').slice(hs[i].line, (hs.slice(i + 1).find((h) => h.level <= hs[i].level)?.line ?? Infinity) - 1).join('\n');
  return [...body.matchAll(/`([^`\n<>]+)`/g)].map((m) => m[1].trim()).filter(looksLikePath);
}

// Whether a run given `args` covers a test file. Only the arguments that name one of the project's `tests`
// (its path, the end of it or a folder of it) tell which files ran; the others (an option and its value, a
// test name) do not, so a run with none of the first kind counts. A folder right after an option may be the
// value of the option: a bare word is taken for it (`--grep login`), and one written as a path (`--root
// ./test`) only proves the file when it ran either way.
function covers(args, file, tests) {
  const names = (path, arg) => (looksLikePath(arg) ? `/${path}`.includes(`/${arg}`) || `/${arg}`.endsWith(`/${path}`) : `/${path}`.includes(`/${arg}/`));
  const isFile = (a) => tests.some((f) => `/${f}`.endsWith(`/${a}`) || `/${a}`.endsWith(`/${f}`));
  const written = args.map((a) => String(a).replace(/\\/g, '/').replace(/:.*$/, '')); // `a.spec.ts:12`, `test_a.py::test_b`
  const named = written.map((w, i) => ({ arg: normFile(w), path: looksLikePath(w), option: /^-[^=]*$/.test(written[i - 1] ?? '') }))
    .map((w) => ({ ...w, value: w.option && !isFile(w.arg) }))
    .filter((w) => (w.path || !w.value) && tests.some((f) => names(f, w.arg)));
  const sure = named.filter((w) => !w.value);
  return sure.length ? sure.some((w) => names(file, w.arg)) : named.every((w) => names(file, w.arg));
}

// The latest run of each command recorded on code equal to HEAD's, as lines of the request, with the
// arguments of each (`runs`). A run on uncommitted code, or one recorded before events carried the
// commit, proves nothing here.
function testProof(root, ent, folder, config) {
  const same = new Map();
  const current = (commit) => {
    if (!same.has(commit)) same.set(commit, refExists(commit, folder) && diffQuiet(commit, 'HEAD', codePathspecs(config), folder));
    return same.get(commit);
  };
  const runs = new Map();
  for (const e of readEvents(root, ent)) {
    const d = e.detail ?? {};
    if (e.kind !== 'run-tests' || !/^[0-9a-f]{4,64}$/.test(d.commit ?? '') || d.dirty || !current(d.commit)) continue;
    const args = Array.isArray(d.args) ? d.args : [];
    const key = JSON.stringify([d.layers, args, d.affected === true]);
    runs.delete(key);
    runs.set(key, { e, d, args });
  }
  const lines = [...runs.values()].map(({ e, d, args }) => {
    const layers = String(d.layers).split(', ');
    const command = d.affected ? 'baco run-tests --affected' : ['baco run-tests', ...layers.map((l) => `--layer ${l.replace(/ --quick$/, '')}`),
      ...(layers.every((l) => l.endsWith(' --quick')) ? ['--quick'] : []),
      ...(args.length ? ['--', ...args.slice(0, MAX_ARGS).map(shellQuote)] : [])].join(' ');
    const more = d.affected ? ` (só os testes do que mudou desde a bateria completa; camadas: ${d.layers})`
      : args.length > MAX_ARGS ? ` (e mais ${args.length - MAX_ARGS} arquivos)` : '';
    const passed = Number.isInteger(d.passed) ? `${d.passed} teste(s) passaram, ` : '';
    return `- \`${command}\`${more}, no commit ${code(d.commit)}: saída ${e.code}, ${passed}${d.failures} falha(s)`;
  });
  return { lines, runs: [...runs.values()].map(({ args }) => args), failing: [...runs.values()].some(({ e }) => e.code !== 0) };
}

// One line per spec that defines criteria of the task, with the QA scenarios that cover them.
function criteriaLines(folder, specs, cas) {
  const left = new Set(cas);
  const lines = [];
  for (const { path } of specs) {
    const file = resolve(folder, path);
    if (!safePath(folder, file) || !existsSync(file)) continue;
    const defined = new Set(readSpec(file).definitions.filter((d) => d.kind === 'CA').map((d) => d.id));
    const own = cas.filter((id) => defined.has(id));
    if (!own.length) continue;
    own.forEach((id) => left.delete(id));
    const qa = qaPathFor(file);
    const scenarios = existsSync(qa) ? readQa(qa).scenarios.filter((s) => s.contracts.some((id) => own.includes(id))).map((s) => s.id) : [];
    lines.push(`  - ${own.join(', ')} em ${code(posix(folder, file))}${scenarios.length ? `; cenários ${scenarios.join(', ')} em ${code(posix(folder, qa))}` : ''}`);
  }
  if (left.size) lines.push(`  - ${[...left].join(', ')}: sem definição nas specs do plano; registre em "Não verificado"`);
  return lines.join('\n');
}

// Paths of the ADRs named in the texts, from `<docs_root>/arquitetura/adr/`.
function adrPaths(folder, docsRoot, texts) {
  const dir = join(folder, docsRoot, 'arquitetura', 'adr');
  const files = existsSync(dir) ? readdirSync(dir) : [];
  const ids = [...new Set(texts.join('\n').match(/\bADR-\d{3,}/g) ?? [])];
  return ids.map((id) => {
    const name = files.find((f) => f === `${id}.md` || f.startsWith(`${id}-`));
    return name ? code(posix(folder, join(dir, name))) : `${id} (arquivo não encontrado)`;
  });
}

// What the request points at in the plan: the sections of the tasks, the general ones and the lines of
// the review focus that name the task. Line numbers only, never the text.
function planPointers(plan, ids) {
  const hs = headings(plan);
  const lines = plan.split('\n');
  const end = (i) => hs.slice(i + 1).find((h) => h.level <= hs[i].level)?.line ?? lines.length + 1;
  const names = (text) => ids.some((id) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`).test(text));
  const sections = hs.map((h, i) => ({ ...h, i })).filter((h) => h.level === 3 && ids.includes(h.title.replace(/[`*]/g, '').split(/[\s|:]+/)[0]));
  const general = ['restricoes globais', 'foco de revisao', 'decisoes do planejamento']
    .map((name) => hs.findIndex((h) => fold(h.title).startsWith(name))).filter((i) => i >= 0);
  const focus = general.find((i) => fold(hs[i].title).startsWith('foco'));
  const cited = [];
  if (focus !== undefined) for (let n = hs[focus].line + 1; n < end(focus); n++) if (names(lines[n - 1])) cited.push(n);
  return {
    sections: sections.map((h) => `a seção \`### ${h.title.replace(/`/g, '')}\` (linha ${h.line})`),
    text: sections.map((h) => lines.slice(h.line, end(h.i) - 1).join('\n')).join('\n'),
    general: general.map((i) => code(hs[i].title)),
    focus: cited.length ? `${cited.length > 1 ? 'linhas' : 'linha'} ${joined(cited)}` : '',
  };
}

// The level that checks the fix of a report in mode `enxuto` (references/review-protocol.md, "Conferência"):
// `medio`, or `forte` when a finding of it cites an `item` to always look at.
function fixLevel(file, config) {
  const focus = alwaysFocus(config);
  try {
    const { findings } = parseVerdict(readText(file), { lean: true });
    const item = findings.filter((f) => f.severity !== 'sugestão' && f.impact !== 'fora').map((f) => focusItem(f, focus)).find(Boolean);
    return item ? { level: 'forte', item } : { level: 'medio' };
  } catch (e) {
    if (e instanceof VerdictError) return { level: 'medio' };
    throw e;
  }
}

// The first option of the plan's row, or the reserve asked by `--harness` (`antigravity`, or
// `antigravity/carbon` for the reserve of that family), with the model of `level` on its harness when given.
function chooseReviewer(rows, config, { ids, cls, last, harness, builder, level }) {
  const options = reviewerFor(rows, config, { ids, cls, last, builder });
  const [name, pin] = (harness ?? '').split('/');
  const option = harness === undefined ? options[0] : options.find((o) => o.harness === name && (!pin || carries(o.model, pin)));
  if (harness !== undefined && !option) return { error: failure(7, 'rtask.harness_not_planned', { harness, planned: options.map((o) => o.harness).join(', ') || '-' }) };
  if (!runnable(option)) return { reviewer: null };
  const model = level && !pin ? modelAt(rows, config, option, level) : option.model;
  const maker = builderMaker(rows, config, builder, cls);
  return { reviewer: { agent: 'task-reviewer', ...option, model }, planned: option.model, sameMaker: maker !== null && maker === makerOf(config, option.harness, model) };
}

// The task's branch and folder. A group of findings shares the branch of its first one, whose ID names
// the reports (`task-close` reads them by it).
function findTask(main, config, ent, id, rel) {
  const linked = worktrees(main).filter((w) => w.path !== main);
  const file = join(main, rel, 'tarefas', `${id}.md`);
  const own = `baco/${ent}-${id}`;
  const listed = existsSync(file) ? taskRow(readText(file), 'Branch') : '';
  const branch = [own, listed].find((b) => b && !protectedBranches(config).includes(b) && linked.some((w) => w.branch === b));
  const folder = linked.find((w) => branch && w.branch === branch)?.path;
  if (!folder || !existsSync(folder)) return { error: failure(65, 'rtask.worktree', { task: id, branch: listed || own }) };
  const suffix = branch.startsWith(`baco/${ent}-`) ? branch.slice(`baco/${ent}-`.length) : '';
  const task = TASK.test(suffix) ? suffix : id;
  const dir = join(folder, rel);
  const missing = [join(dir, 'plano.md'), join(dir, 'tarefas', `${id}.md`), join(dir, 'tarefas', `${task}.md`)].find((p) => !safePath(folder, p) || !existsSync(p));
  if (missing) return { error: failure(65, 'rtask.missing_file', { path: posix(folder, missing), task: id }) };
  return { folder, task, dir, ...reviewedTask(join(dir, 'tarefas'), task, branch) };
}

function validFlags(f) {
  if (['note', 'proof'].some((k) => list(f[k]).some((v) => !isText(v)))) return false;
  if (list(f.proof).some((v) => !/\S:\s*\S/.test(v))) return false;
  if (['base', 'harness', 'no-tests', 'max', 'de'].some((k) => f[k] !== undefined && !isText(f[k]))) return false;
  if (['start', 'wait'].some((k) => f[k] !== undefined && f[k] !== true)) return false;
  return (f.start || !['wait', 'max', 'de'].some((k) => f[k] !== undefined)) && (f.wait || f.max === undefined);
}

export async function run(args, ctx) {
  const [ent, id] = args._;
  const f = args.flags;
  if (args._.length !== 2 || !ENT_ID.test(ent) || !TASK.test(id) || !validFlags(f)) return failure(64, 'cli.usage', { usage });
  const main = mainCheckout(ctx.root) ?? ctx.root;
  const config = main === ctx.root ? ctx.config : loadConfig(main);
  const here = { ...ctx, root: main, cwd: main, config };
  if (!onDelivery(here, ent)) return failure(65, 'work.checkout', { ent });
  const mainDir = deliveryDir(main, config, ent);
  const rel = posix(main, mainDir);
  const found = findTask(main, config, ent, id, rel);
  if (found.error) return found.error;
  const { folder, task, dir, ids, texts: taskTexts, cls, builder } = found;

  // Nothing may be left out of the review: only the task's own last report can wait for its commit.
  const revDir = join(dir, 'revisao');
  const reports = numberedFiles(revDir, `${task}-revisao`);
  const last = reports.at(-1);
  const reportPath = (r) => posix(folder, join(revDir, r.name));
  removeSandboxEmptyStubs(folder);
  const dirty = uncommitted(folder);
  const lastDirty = Boolean(last && dirty.delete(reportPath(last)));
  if (dirty.size) return failure(5, 'rtask.dirty', { task, files: [...dirty].join(', ') });

  const docsRoot = String(config.docs_root ?? 'docs').replace(/\/+$/, '');
  // Only the records of this delivery stay out, as in `task-close`: a change to another one is reviewed.
  const pathspec = ['.', `:(exclude)${rel}/**`];
  const delivery = `baco/${ent}`;
  const since = (report, changed) => {
    const reviewed = reviewedCommit(folder, reportPath(report), changed);
    if (!reviewed) return { base: null };
    const cmp = reviewBase(folder, reviewed, `refs/heads/${delivery}`);
    return { ...cmp, base: cmp.base ?? reviewed, mixed: cmp.brought && !cmp.base };
  };
  let cmp = last ? since(last, lastDirty) : null;
  const unchanged = Boolean(cmp?.base) && diffQuiet(cmp.base, 'HEAD', pathspec, folder);
  const problem = unchanged ? reportProblem({ ...here, root: folder }, dir, join(revDir, last.name)) : null;
  if (last && !problem) {
    if (unchanged) return failure(4, 'rtask.unchanged', { task, report: reportPath(last) });
    if (lastDirty || !cmp.base) return failure(4, 'rtask.report_uncommitted', { report: reportPath(last) });
  }
  const earlier = problem ? reports.slice(0, -1) : reports;
  if (problem) cmp = earlier.length ? since(earlier.at(-1), false) : null;

  const plan = readText(join(dir, 'plano.md'));
  const rows = agentRows(readText(join(mainDir, 'plano.md')), config);
  if (ids.length > 1 && ids.some(i => i.startsWith('T-'))) return failure(3, 'rtask.group', { task: ids.join(', ') });
  const budget = reviewBudget(here, dir, task, mainDir);
  const max = Math.min(maxReviews(rows, config, cls), budget.max - budget.used);
  const round = problem ? last.num : (last?.num ?? 0) + 1;
  if (round > max) return failure(3, 'rtask.limit', { task: budget.origins.join(', '), max: budget.max });
  const number = String(round).padStart(2, '0');

  if (f.base !== undefined && !refExists(f.base, folder)) return failure(65, 'rtask.base', { base: f.base });
  const short = (ref) => git(['rev-parse', '--short', ref], folder);
  const range = f.base !== undefined ? `${short(`${f.base}^{commit}`)}...HEAD` : cmp?.base ? `${short(cmp.base)} HEAD` : `${delivery}...HEAD`;
  const diff = `git diff ${range} -- . '${pathspec[1]}'`;

  const proof = testProof(main, ent, folder, config);
  const files = [...new Set(taskTexts.flatMap(testFiles))];
  // The test files the task names and has, which no run on this code covered. A fix has its own tests, so
  // only the first review asks for all of them.
  let left = [];
  if (!last && proof.lines.length) {
    const patterns = (config.tests?.patterns ?? []).map(globToRegExp);
    const tests = git(['ls-files', '-z'], folder).split('\0').filter((p) => patterns.some((re) => re.test(p)));
    left = files.map(normFile).filter((p) => tests.includes(p) && !proof.runs.some((args) => covers(args, p, tests)));
  }
  if (!problem && (!proof.lines.length || left.length) && f['no-tests'] === undefined) {
    const layers = testLayers(config, { quick: true });
    const layer = layers.length === 1 ? layers[0] : `<${layers.join('|') || 'camada'}>`;
    const command = `baco run-tests --layer ${layer} --quick -- ${(left.length ? left : files).map(shellQuote).join(' ') || '<arquivos de "Testes da tarefa">'}`;
    const params = { task, commit: short('HEAD'), command, folder: posix(main, folder) };
    return left.length ? failure(6, 'rtask.tests_left', { ...params, files: left.join(', ') }) : failure(6, 'rtask.no_tests', params);
  }

  // The review of a fix, except the last one when the plan gives it a reviewer of its own.
  const ownLast = round === max && reviewerRow(rows, config, { ids, cls, last: true, builder })?.role === 'task-reviewer-last';
  const check = reviewMode(config) === 'enxuto' && earlier.length && !ownLast ? fixLevel(join(revDir, earlier.at(-1).name), config) : null;
  const choice = chooseReviewer(rows, config, { ids, cls, last: round === max, harness: f.harness, builder, level: check?.level });
  if (choice.error) return choice.error;
  const { reviewer } = choice;
  const other = reviewer && reviewer.model !== choice.planned;
  if (f.start && !reviewer) return failure(7, 'rtask.no_reviewer', { task });

  const pointers = planPointers(plan, ids);
  const cas = [...new Set(taskTexts.flatMap((md) => expandRefs(taskRow(md, 'CAs')).filter((c) => c.startsWith('CA-'))))];
  const conflicts = (cmp?.conflicts ?? []).filter((p) => !p.startsWith(`${rel}/`));
  const always = alwaysFocus(config);
  const automatic = f.base === undefined;
  const prompt = (round + budget.used > 1 ? 'Focused review only: verify prior findings and direct regressions in this fix. Do not reopen general review.\n' : '') + render(readText(TEMPLATE), {
    REEMISSAO: Boolean(problem), PARECER: last && reportPath(last), MOTIVO: problem,
    TAREFA: ids.join(', '), ENTREGA: ent, N: round, MAX: max, DIFF: diff,
    JUNCAO: automatic && cmp?.brought && !cmp.mixed, MISTURADO: automatic && cmp?.mixed, CONFLITO: automatic && conflicts.map(code).join(', '),
    ARQUIVOS: ids.map((n) => code(`${rel}/tarefas/${n}.md`)).join(', '), SECAO: joined(pointers.sections), PLANO: `${rel}/plano.md`,
    PLANO_SECOES: joined(pointers.general), FOCO: pointers.focus,
    CRITERIOS: criteriaLines(folder, readPlanHeader(plan).specs, cas), ADRS: adrPaths(folder, docsRoot, [...taskTexts, pointers.text]).join(', '),
    ANTERIORES: earlier.map((r) => code(reportPath(r))).join(', '), PASTA: rel,
    PROVAS: [...proof.lines, ...list(f.proof).map((p) => `- informado por quem conduz: ${oneLine(p)}`)].join('\n'),
    SEM_TESTES: f['no-tests'] && (!proof.lines.length || left.length) ? oneLine(f['no-tests']) : '', SEM_RODAR: left.map(code).join(', '),
    NOTAS: list(f.note).map((n) => `- ${oneLine(n)}`).join('\n'),
    ENXUTO: reviewMode(config) === 'enxuto', SEMPRE_OLHAR: always.map(code).join('; '), CA: cas[0] ?? 'CA-001',
  });
  const env = ctx.env ?? process.env;
  const problems = promptProblems(prompt, { mode: 'reader', folder, home: env.HOME ?? null, allow: [cli] });
  if (problems.length) return { ...failure(7, problems[0].key, problems[0].params), messages: problems.map(({ key, params }) => ({ key, params })) };

  const answer = join(revDir, `${task}-revisao-${number}.md`);
  const request = join(main, '.baco', 'logs', `pedido-revisao-${ent}-${task}-${number}.md`);
  const callsFile = request.replace(/\.md$/, '.json');
  for (const [root, path] of [[folder, answer], [main, request], [main, callsFile]]) if (!safePath(root, path)) return failure(65, 'wave.unsafe', { path });
  mkdirSync(join(main, '.baco', 'logs'), { recursive: true });
  mkdirSync(revDir, { recursive: true });
  writeFileSync(request, prompt);
  let call = null;
  if (reviewer) {
    const { agent, harness, model, effort } = reviewer;
    const note = `${task} revisao ${round}${problem ? ' (reemissao)' : ''}`;
    writeFileSync(callsFile, `${JSON.stringify([{ harness, agent, model, effort, prompt, answer, folder, ent, phase: task.startsWith('T-') ? '6' : '7', note }], null, 2)}\n`);
    call = ['node', cli, 'harness-run', 'start', '--calls', callsFile].map(shellQuote).join(' ');
  }

  const data = {
    task, tasks: ids, round, max, reissue: Boolean(problem), ...(problem ? { reason: problem } : {}), request, answer,
    reviewer, ...(other ? { level: check.level } : {}), calls: reviewer ? callsFile : null, call,
  };
  const shown = { request: posix(main, request), answer: posix(main, answer) };
  const messages = [problem
    ? { key: 'rtask.reissue', params: { task, round, reason: problem, ...shown } }
    : { key: 'rtask.ready', params: { task, round, max, ...shown } }];
  if (proof.failing) messages.push({ key: 'rtask.tests_failing', params: { task } });
  if (other) messages.push(check.item ? { key: 'rtask.fix_strong', params: { model: reviewer.model, item: check.item } } : { key: 'rtask.fix_level', params: { model: reviewer.model } });
  if (choice.sameMaker) messages.push({ key: 'rtask.same_maker', params: { harness: reviewer.harness } });
  if (!reviewer) messages.push({ key: 'rtask.no_reviewer', params: { task } });
  else messages.push({ key: 'rtask.reviewer', params: { ...reviewer, ...shown } });
  if (!f.start) {
    if (call) messages.push({ key: 'round.call', params: { call } });
    return { code: 0, data, messages };
  }
  const flags = { calls: callsFile, ...(f.wait ? { wait: true } : {}), ...(f.max !== undefined ? { max: f.max } : {}), ...(f.wait && f.de !== undefined ? { de: f.de } : {}) };
  const started = await harnessRun({ _: ['start'], flags }, here);
  return { code: started.code, data: { ...data, ...started.data }, messages: [...messages, ...(started.messages ?? [])] };
}
