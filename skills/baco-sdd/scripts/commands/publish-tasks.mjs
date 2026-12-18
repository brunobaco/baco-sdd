import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { deliveryDir, ENT_ID } from '../lib/delivery.mjs';
import { failure, safePath } from '../lib/delivery-work.mjs';
import { fold, headings, readText, tables } from '../lib/markdown.mjs';
import { run as board } from './board.mjs';

export const usage = 'baco publish-tasks ENT-NNN [--apply] [--no-github] [--json] [--cwd <dir>]';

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
    const bullet = (label) => {
      const re = new RegExp(`^\\s*[-*]\\s*\\*\\*\\s*${label}\\s*:?\\s*\\*\\*\\s*:?\\s*(.+)$`, 'im');
      return re.exec(body)?.[1]?.trim() ?? null;
    };
    map.set(id, {
      resultado: bullet('Resultado esperado'),
      criterio: bullet('Crit[eé]rio de pronto'),
      testes: bullet('Testes(?: da tarefa)?'),
      consome: bullet('Consome'),
      produz: bullet('Produz'),
      issueOrigem: bullet('Issue de origem'),
      parada: bullet('Parada humana'),
    });
  }
  return map;
}

export function parsePlanTasks(planMd) {
  const details = taskDetails(planMd);
  const titleLine = /^#\s+Plano\s*\|\s*(.+)$/m.exec(planMd)?.[1]?.trim() ?? '';
  const deliveryTitle = /^\*\*\s*Entrega\s*:\s*\*\*\s*(.+)$/m.exec(planMd)?.[1]?.trim() || titleLine;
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
        issueOrigem: det.issueOrigem || null,
      });
    }
    if (tasks.length) break;
  }
  return { deliveryTitle, tasks };
}

export function renderTaskFile(entId, t, issueUrl = null) {
  const shortTitle = t.resultado.replace(/[`*]/g, '').slice(0, 72);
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

function gh(args, root) {
  const r = spawnSync('gh', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: r.status === 0, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

function appendIssueRow(file, url) {
  const body = readFileSync(file, 'utf8');
  if (/^\|\s*Issue\s*\|/im.test(body)) return false;
  const updated = body.replace(/(^\|\s*Parada humana\s*\|[^\n]*$)/im, `$1\n| Issue | ${url} |`);
  if (updated === body) return false;
  writeFileSync(file, updated);
  return true;
}

function ensureParentLine(progressFile, url) {
  if (!existsSync(progressFile)) return false;
  const body = readFileSync(progressFile, 'utf8');
  if (/^-\s*\*\*Issue mãe:\*\*/im.test(body)) return false;
  const lines = body.split('\n');
  const idx = lines.findIndex((l) => /^#\s+/.test(l));
  if (idx >= 0) lines.splice(idx + 1, 0, '', `- **Issue mãe:** ${url}`);
  else lines.unshift(`- **Issue mãe:** ${url}`, '');
  writeFileSync(progressFile, lines.join('\n'));
  return true;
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
  if (!noGithub && trackers.includes('github')) {
    const auth = gh(['auth', 'status'], root);
    const repoRes = auth.ok ? gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], root) : { ok: false, stderr: auth.stderr || 'not logged in' };
    if (!auth.ok || !repoRes.ok || !repoRes.stdout) {
      messages.push({ key: 'publish.gh_fallback', params: { reason: repoRes.stderr || auth.stderr || 'gh unavailable' } });
    } else {
      const repo = repoRes.stdout;
      const listRes = gh(['issue', 'list', '--state', 'all', '--limit', '100', '--search', `${ent} in:title`, '--json', 'number,title,url'], root);
      const foundIssues = listRes.ok ? JSON.parse(listRes.stdout || '[]') : [];
      const progressFile = join(dir, 'progresso.md');
      const existingParentFromProgress = existsSync(progressFile)
        ? /^-\s*\*\*Issue mãe:\*\*\s*(https?:\/\/\S+)/im.exec(readFileSync(progressFile, 'utf8'))?.[1]
        : null;
      let parentUrl = existingParentFromProgress
        ?? foundIssues.find((i) => new RegExp(`^${ent}\\s*\\|`).test(i.title))?.url
        ?? null;
      if (!parentUrl) {
        const title = deliveryTitle.startsWith(ent) ? deliveryTitle : `${ent} | ${deliveryTitle || 'Entrega'}`;
        const body = `Plano: \`${relative(root, planPath).split('\\').join('/')}\`\nTarefas: ${planned.map((t) => t.id).join(', ')}`;
        const createdParent = gh(['issue', 'create', '--title', title, '--body', body], root);
        if (createdParent.ok) parentUrl = createdParent.stdout.split('\n').pop().trim();
      }
      if (parentUrl) {
        data.parentIssue = parentUrl;
        ensureParentLine(progressFile, parentUrl);
      }
      const parentNum = parentUrl ? /\/issues\/(\d+)$/.exec(parentUrl)?.[1] : null;
      for (const t of planned) {
        const content = readFileSync(t.file, 'utf8');
        const already = /^\|\s*Issue\s*\|\s*(https?:\/\/\S+)/im.exec(content)?.[1];
        if (already) { data.issues.push({ task: t.id, url: already, reused: true }); continue; }
        let url = (t.issueOrigem && /^https?:\/\//.test(t.issueOrigem) ? t.issueOrigem : null)
          ?? foundIssues.find((i) => new RegExp(`^${ent}\\s+${t.id}\\b`).test(i.title))?.url
          ?? null;
        let reused = Boolean(url);
        if (!url) {
          const title = `${ent} ${t.id} | ${t.resultado.replace(/[`*]/g, '').slice(0, 68)}`;
          const body = `Arquivo canônico: \`${t.rel}\`\nCAs: \`${t.cas}\`\nClasse: \`${t.classe}\`\n\n${t.resultado}`;
          const created = gh(['issue', 'create', '--title', title, '--body', body], root);
          if (created.ok) url = created.stdout.split('\n').pop().trim();
        }
        if (url) {
          appendIssueRow(t.file, url);
          data.issues.push({ task: t.id, url, reused });
          const childNum = /\/issues\/(\d+)$/.exec(url)?.[1];
          if (parentNum && childNum && !reused) {
            const idRes = gh(['api', `repos/${repo}/issues/${childNum}`, '--jq', '.id'], root);
            if (idRes.ok && /^\d+$/.test(idRes.stdout)) {
              gh(['api', `repos/${repo}/issues/${parentNum}/sub_issues`, '-X', 'POST', '-F', `sub_issue_id=${idRes.stdout}`], root);
            }
          }
        }
      }
      if (config.github?.project) {
        try {
          const b = await board({ _: [ent], flags: { apply: true } }, ctx);
          data.board = { code: b.code };
        } catch (e) {
          data.board = { code: 1, error: e.message };
        }
      }
    }
  }

  messages.unshift({
    key: 'publish.done',
    params: { ent, count: planned.length, created: toCreate.length, existing: existingCount, issues: data.issues.length },
  });
  return { code: 0, data, messages };
}
