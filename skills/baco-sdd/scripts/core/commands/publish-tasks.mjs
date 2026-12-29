import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { deliveryDir, ENT_ID } from '../lib/delivery.mjs';
import { failure, safePath } from '../lib/delivery-work.mjs';
import { createIssue, cutTitle, findIssue, gh, ISSUE_URL, issueKey, issueMarker, linkSubIssue, listIssues, repoOf } from '../lib/github-issues.mjs';
import { fold, headings, readText, tables } from '../lib/markdown.mjs';
import { taskIssue, taskIssues, withRow, writeAtomic, writeIssueRow } from '../lib/task-file.mjs';
import { parentIssue } from '../lib/progress-parse.mjs';
import { githubProject } from '../lib/config.mjs';
import { getAdapter, isExtensionEnabled } from '../lib/extensions.mjs';
import { readPlanYamlHeader } from '../lib/plan-yaml.mjs';
import { readState, writeState } from '../lib/state.mjs';

export const usage = 'baco publish-tasks ENT-NNN [--apply] [--no-github] [--json] [--cwd <dir>]';

// As in fix-wave: the conductor waits for this command, whose tool call may be cut at 2 minutes.
const LOCK_WAIT_MS = 60_000;
const strip = (s) => String(s ?? '').replace(/^[`*\s]+|[`*\s]+$/g, '').trim();
const TASK_ID = /^T-\d{3,}$/i;

// Extract optional detailed fields for a task from `### T-NNN` sections in plano.md.
function taskDetails(md) {
  const map = new Map();
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const hs = headings(md);
  for (let i = 0; i < hs.length; i++) {
    const h = hs[i];
    if (h.level !== 3) continue;
    const id = strip(h.title).split(/\s+/)[0].toUpperCase();
    if (!TASK_ID.test(id)) continue;
    const start = h.line;
    const end = hs.slice(i + 1).find((x) => x.level <= h.level)?.line ?? lines.length + 1;
    const body = lines.slice(start, end - 1).join('\n');
    const bullets = (label) => {
      const re = new RegExp(`^\\s*[-*]\\s*\\*\\*\\s*${label}\\s*:?\\s*\\*\\*\\s*:?\\s*(.+)$`, 'gim');
      return [...body.matchAll(re)].map((m) => m[1].trim());
    };
    const bullet = (label) => bullets(label)[0] ?? null;
    map.set(id, {
      resultado: bullet('Resultado esperado'),
      criterio: bullet('Crit[eé]rio de pronto'),
      testes: bullet('Testes(?: da tarefa)?'),
      consome: bullet('Consome'),
      produz: bullet('Produz'),
      // A task may cover several issues, one per line or together in one.
      origens: [...new Set(bullets('Issue de origem').join(' ').match(new RegExp(ISSUE_URL.source, 'g')) ?? [])],
      parada: bullet('Parada humana'),
    });
  }
  return map;
}

function formatYamlImplementer(raw) {
  if (typeof raw?.harness === 'string' && raw.harness.trim()) return raw.harness.trim();
  const impl = raw?.implementer;
  if (impl && typeof impl === 'object') {
    const h = typeof impl.harness === 'string' ? impl.harness.trim() : '';
    const m = typeof impl.model === 'string' ? impl.model.trim() : '';
    const e = typeof impl.effort === 'string' ? impl.effort.trim() : '';
    if (h || m || e) return `${h}${h && m ? ': ' : ''}${m}${(h || m) && e ? ', ' : ''}${e}`;
  }
  return 'conforme tabela de agentes do plano';
}

function joinYamlList(v) {
  if (Array.isArray(v)) return v.filter((x) => x !== null && x !== undefined).map((x) => String(x).trim()).filter(Boolean).join(', ');
  return String(v ?? '').trim();
}

export function parsePlanTasks(planMd) {
  const details = taskDetails(planMd);
  const titleLine = /^#\s+Plano\s*\|\s*(.+)$/m.exec(planMd)?.[1]?.trim() ?? '';
  const deliveryTitle = /^\*\*\s*Entrega\s*:\s*\*\*\s*(.+)$/m.exec(planMd)?.[1]?.trim() || titleLine;
  const yh = readPlanYamlHeader(planMd);
  if (yh?.plan && Array.isArray(yh.plan.tasks) && yh.plan.tasks.length) {
    const tasks = [];
    for (const raw of yh.plan.tasks) {
      const id = strip(raw?.id).toUpperCase();
      if (!TASK_ID.test(id) || tasks.some((t) => t.id === id)) continue;
      const det = details.get(id) ?? {};
      const cas = joinYamlList(raw.cas);
      const files = joinYamlList(raw.files);
      const tests = joinYamlList(raw.tests);
      const deps = joinYamlList(raw.depends_on);
      const risk = typeof raw.risk === 'string' && raw.risk.trim() ? raw.risk.trim() : 'padrão';
      const level = typeof raw.level === 'string' && raw.level.trim() ? raw.level.trim() : 'medio/medio';
      const part = typeof raw.part === 'string' && raw.part.trim() ? raw.part.trim() : null;
      tasks.push({
        id,
        cas: cas || 'nenhum',
        resultado: det.resultado || String(raw.title ?? '').trim() || 'a definir conforme plano.md',
        files: files || 'a definir pelo implementador',
        classe: risk,
        level,
        harness: formatYamlImplementer(raw),
        parte: part,
        lane: String(raw.lane ?? 'A').trim(),
        deps: deps || 'nenhuma',
        parada: det.parada || (raw.human_stop ? 'sim' : 'não'),
        criterio: det.criterio || 'todos os CAs e testes da tarefa passando',
        testes: tests || det.testes || 'a definir pelo implementador',
        consome: det.consome || 'código existente e tarefas predecessoras',
        produz: det.produz || 'comportamento descrito no resultado esperado',
        origens: det.origens ?? [],
      });
    }
    if (tasks.length) return { deliveryTitle: deliveryTitle || yh.delivery || '', tasks };
  }
  const tasks = [];
  for (const tb of tables(planMd)) {
    const cols = tb.headers.map((h) => fold(h).trim());
    const idCol = cols.findIndex((c) => c === 'tarefa' || c === 'id');
    if (idCol < 0) continue;
    const hasMeta = cols.some((c) => /^(classe|faixa|arquivos|harness|resultado|nivel|cas|criterios)/.test(c));
    if (!hasMeta) continue;
    const col = (...names) => cols.findIndex((c) => names.some((n) => c.startsWith(n)));
    const caCol = col('cas', 'criterio');
    const resCol = col('resultado', 'o que entrega', 'escopo', 'interfaces');
    const filesCol = col('arquivos');
    const classCol = col('classe', 'risco');
    const levelCol = col('nivel', 'esforco');
    const harnessCol = col('harness', 'modelo');
    const partCol = col('parte');
    const laneCol = col('faixa');
    const depCol = col('dependencia');
    const stopCol = col('parada');
    for (const r of tb.rows) {
      const id = strip(r.cells[idCol]).toUpperCase();
      if (!TASK_ID.test(id)) continue;
      if (tasks.some((t) => t.id === id)) continue;
      const cell = (idx) => (idx >= 0 ? strip(r.cells[idx]) : '');
      const det = details.get(id) ?? {};
      tasks.push({
        id,
        cas: cell(caCol) || 'nenhum',
        resultado: det.resultado || cell(resCol) || 'a definir conforme plano.md',
        files: cell(filesCol) || 'a definir pelo implementador',
        classe: cell(classCol) || 'padrão',
        level: cell(levelCol) || 'medio/medio',
        harness: cell(harnessCol) || 'conforme tabela de agentes do plano',
        parte: cell(partCol) || null,
        lane: cell(laneCol) || 'A',
        deps: cell(depCol) || 'nenhuma',
        parada: det.parada || cell(stopCol) || 'não',
        criterio: det.criterio || 'todos os CAs e testes da tarefa passando',
        testes: det.testes || 'a definir pelo implementador',
        consome: det.consome || 'código existente e tarefas predecessoras',
        produz: det.produz || 'comportamento descrito no resultado esperado',
        origens: det.origens ?? [],
      });
    }
    if (tasks.length) break;
  }
  return { deliveryTitle, tasks };
}

export function renderTaskFile(entId, t, issueUrl = null) {
  const shortTitle = cutTitle(t.resultado.replace(/[`*]/g, ''), 72);
  const rows = [
    `| Entrega | \`${entId}\` |`,
    `| CAs | \`${t.cas}\` |`,
    `| Classe | \`${t.classe}\` |`,
    `| Nível/esforço | \`${t.level}\` |`,
    `| Harness e modelo | \`${t.harness}\` |`,
    ...(t.parte ? [`| Parte | \`${t.parte}\` |`] : []),
    `| Faixa | \`${t.lane}\` |`,
    `| Arquivos prováveis | \`${t.files}\` |`,
    `| Branch | \`baco/${entId}-${t.id}\` |`,
    `| Dependências | \`${t.deps}\` |`,
    `| Parada humana | \`${t.parada}\` |`,
    ...(issueUrl ? [`| Issue | ${issueUrl} |`] : []),
  ];
  return [
    `# ${t.id} | ${shortTitle}`,
    '',
    '| Campo | Valor |',
    '|---|---|',
    ...rows,
    '',
    '## Resultado esperado',
    '',
    t.resultado,
    '',
    '## Critério de pronto',
    '',
    `- ${t.criterio}`,
    '',
    '## Testes da tarefa',
    '',
    `- ${t.testes}`,
    '',
    '## Interfaces',
    '',
    `- **Consome:** ${t.consome}`,
    `- **Produz:** ${t.produz}`,
    '',
  ].join('\n');
}

// The line of progresso.md the board reads the parent issue from. One that names no issue yet (the
// placeholder of the template) is replaced; one that does is never touched.
function ensureParentLine(progressFile, url) {
  if (!existsSync(progressFile)) return;
  const body = readFileSync(progressFile, 'utf8');
  if (parentIssue(body)) return;
  const row = `- **Issue mãe:** ${url}`;
  const lines = body.split('\n');
  const empty = lines.findIndex((l) => /^\s*-\s*\*\*Issue mãe:\*\*/i.test(l));
  const title = lines.findIndex((l) => /^#\s+/.test(l));
  if (empty >= 0) lines[empty] = row;
  else if (title >= 0) lines.splice(title + 1, 0, '', row);
  else lines.unshift(row, '');
  writeFileSync(progressFile, lines.join('\n'));
}

// The GitHub side of the publication: the parent issue, then the issue of each task, written in its file
// and linked to the parent. What a run that was cut left undone the next one completes. Returns why GitHub
// could not be used, or null.
function publishIssues({ ent, root, dir, planPath, deliveryTitle, planned, data }) {
  const auth = gh(['auth', 'status'], root);
  const progressFile = join(dir, 'progresso.md');
  let deliveryState = null;
  try { deliveryState = readState(root, ent); } catch { deliveryState = null; }
  const stateParent = typeof deliveryState?.parent_issue === 'string' ? ISSUE_URL.exec(deliveryState.parent_issue)?.[0] ?? null : null;
  let parentUrl = stateParent ?? (existsSync(progressFile) ? parentIssue(readText(progressFile)) : null);
  // The parent issue names the repository; without one yet, it is the repository of this folder.
  const view = auth.ok && !parentUrl ? gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], root) : null;
  const repo = auth.ok ? repoOf(parentUrl) ?? view.stdout.trim() : null;
  // Without the list a duplicate could not be ruled out, so nothing is created.
  const listed = repo ? listIssues(repo, root) : { ok: false, error: auth.error ?? view?.error };
  if (!listed.ok) return listed.error || 'gh unavailable';
  parentUrl ??= listed.issues.find((i) => new RegExp(`^${ent}\\s*\\|`).test(i.title))?.url ?? null;
  if (!parentUrl) {
    // Always `ENT-NNN | <name>`: the search above finds it again by that form.
    const title = `${ent} | ${deliveryTitle.replace(new RegExp(`^${ent}[\\s|:-]*`), '') || 'Entrega'}`;
    const body = `Plano: \`${relative(root, planPath).split('\\').join('/')}\`\nTarefas: ${planned.map((t) => t.id).join(', ')}`;
    parentUrl = createIssue({ repo, title, body }, root).url;
  }
  if (parentUrl) {
    data.parentIssue = parentUrl;
    if (deliveryState && deliveryState.parent_issue !== parentUrl) {
      deliveryState.parent_issue = parentUrl;
      writeState(root, deliveryState);
    }
    ensureParentLine(progressFile, parentUrl);
  }
  for (const t of planned) {
    let url = taskIssue(readText(t.file)) ?? t.origens[0] ?? findIssue(listed.issues, { parentUrl, ent, id: t.id });
    const reused = Boolean(url);
    if (!url) {
      const title = `${ent} ${t.id} | ${cutTitle(t.resultado.replace(/[`*]/g, ''), 68)}`;
      const marker = parentUrl ? `\n\n${issueMarker(issueKey(parentUrl, ent, t.id))}` : '';
      const body = `Arquivo canônico: \`${t.rel}\`\nCAs: \`${t.cas}\`\nClasse: \`${t.classe}\`\n\n${t.resultado}${marker}`;
      url = createIssue({ repo, title, body }, root).url;
    }
    if (!url) continue;
    writeIssueRow(root, t.file, url);
    const text = readText(t.file);
    const related = t.origens.filter((u) => !taskIssues(text).includes(u));
    // An issue of the row may be written as `#51`.
    if (related.length) writeAtomic(t.file, withRow(text, 'Issues relacionadas', related.join(', '), /https?:|#\d/i));
    data.issues.push({ task: t.id, url, reused });
    if (parentUrl) for (const u of new Set([url, ...t.origens])) linkSubIssue(parentUrl, u, root);
  }
  return null;
}

export async function run(args, ctx) {
  const [ent] = args._;
  const apply = args.flags.apply === true;
  const noGithub = args.flags['no-github'] === true;
  if (args._.length !== 1 || !ENT_ID.test(ent) ||
      (args.flags.apply !== undefined && !apply) ||
      (args.flags['no-github'] !== undefined && !noGithub)) {
    return failure(64, 'cli.usage', { usage });
  }
  const { root, config } = ctx;
  const dir = deliveryDir(root, config, ent);
  const planPath = join(dir, 'plano.md');
  if (!existsSync(planPath)) return failure(65, 'publish.no_plan', { path: relative(root, planPath) });
  if (config.gates?.plan !== false && !existsSync(join(dir, 'aprovacao-plano.md'))) {
    return failure(4, 'publish.unapproved', { ent });
  }
  const planMd = readText(planPath);
  const { deliveryTitle, tasks } = parsePlanTasks(planMd);
  if (!tasks.length) return failure(1, 'publish.no_tasks', { path: relative(root, planPath) });

  const tasksDir = join(dir, 'tarefas');
  if (!safePath(root, tasksDir)) return failure(65, 'wave.unsafe', { path: tasksDir });
  const planned = tasks.map((t) => {
    const file = join(tasksDir, `${t.id}.md`);
    return { ...t, file, rel: relative(root, file).split('\\').join('/'), exists: existsSync(file) };
  });
  const toCreate = planned.filter((t) => !t.exists);
  const existingCount = planned.length - toCreate.length;
  const data = {
    ent,
    applied: apply,
    count: planned.length,
    created: toCreate.map((t) => t.id),
    existing: planned.filter((t) => t.exists).map((t) => t.id),
    files: planned.map((t) => t.rel),
    parentIssue: null,
    issues: [],
    board: null,
  };
  if (!apply) {
    return {
      code: 0,
      data,
      messages: [{ key: 'publish.preview', params: { ent, count: planned.length, created: toCreate.length, existing: existingCount } }],
    };
  }

  mkdirSync(tasksDir, { recursive: true });
  for (const t of toCreate) {
    if (!safePath(root, t.file)) return failure(65, 'wave.unsafe', { path: t.file });
    writeFileSync(t.file, renderTaskFile(ent, t), { flag: 'wx' });
    // Read back to confirm write persisted.
    readFileSync(t.file, 'utf8');
  }

  const messages = [];
  const trackers = Array.isArray(config.tracker) ? config.tracker : [config.tracker ?? 'files'];
  const boardExt = getAdapter(ctx, 'board');
  if (!noGithub && trackers.includes('github')) {
    // The lock of the delivery: a second run would not see the issues this one is creating.
    let lock = { release() {} };
    if (boardExt?.acquireBoardLock) {
      lock = null;
      try { lock = await boardExt.acquireBoardLock(root, ent, LOCK_WAIT_MS); } catch (e) { messages.push({ key: 'publish.locked', params: { ent, error: boardExt.lockError(e) } }); }
    }
    let reason = null;
    if (lock) {
      try { reason = publishIssues({ ent, root, dir, planPath, deliveryTitle, planned, data }); } finally { lock.release(); } // board takes it too
    }
    if (reason) messages.push({ key: 'publish.gh_fallback', params: { reason } });
    if (lock && !reason && isExtensionEnabled(config, 'board') && githubProject(config) && boardExt?.run) {
      try {
        const b = await boardExt.run({ _: [ent], flags: { apply: true } }, ctx);
        data.board = { code: b.code };
      } catch (e) {
        data.board = { code: 1, error: e.message };
      }
    }
  }

  messages.unshift({
    key: 'publish.done',
    params: { ent, count: planned.length, created: toCreate.length, existing: existingCount, issues: data.issues.length },
  });
  return { code: 0, data, messages };
}
