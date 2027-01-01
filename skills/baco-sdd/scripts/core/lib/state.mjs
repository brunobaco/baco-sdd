// Structured JSON delivery state store (`.baco/state/<ENT-NNN>.json`) and automatic
// markdown renderer (`progresso.md` + compact `--resume` brief <= 1.5 KB).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { mainCheckout } from './git.mjs';
import { formatZoned } from './time.mjs';

export const STATE_DIR = join('.baco', 'state');
export const STAGES = ['spec', 'architecture', 'plan', 'execute', 'deliver', 'reconcile'];
export const STATUSES = ['running', 'waiting_human', 'handoff', 'done'];
export const TRACKS = ['direta', 'padrao', 'critica'];

export const statePath = (root, entId) => join(mainCheckout(root) ?? root, STATE_DIR, `${entId}.json`);

export function readState(root, entId) {
  const file = statePath(root, entId);
  if (!existsSync(file)) return null;
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || parsed.schema_version !== 2 || parsed.delivery !== entId) {
    throw new Error(`Invalid delivery state file: ${file}`);
  }
  return parsed;
}

export function writeState(root, state) {
  if (!state || typeof state !== 'object' || !state.delivery) throw new Error('Invalid state payload');
  const file = statePath(root, state.delivery);
  mkdirSync(dirname(file), { recursive: true });
  const next = {
    schema_version: 2,
    ...state,
    updated_at: state.updated_at ?? formatZoned(new Date()),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(tmp, file);
  return { file, rel: relative(root, file).replace(/\\/g, '/'), state: next };
}

export function createInitialState({
  delivery,
  slug = '',
  track = 'padrao',
  stage = 'plan',
  status = 'waiting_human',
  branch = null,
  baseSha = null,
  parentIssue = null,
  now = new Date(),
}) {
  return {
    schema_version: 2,
    delivery,
    slug,
    track,
    stage,
    status,
    branch: branch ?? `baco/${delivery}`,
    base_sha: baseSha,
    parent_issue: parentIssue,
    plan_approved: null,
    conductor: { harness: null, session_id: null, handovers: [] },
    tasks: {},
    reviews: { acceptance_validation: null, rounds: [] },
    pending_human: [],
    updated_at: formatZoned(now),
  };
}

const escCell = (v) => String(v ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();

// Deterministically renders human-readable `progresso.md` from `.baco/state/<ENT-NNN>.json`.
export function renderProgressMd(state) {
  const statusMap = {
    running: 'rodando',
    waiting_human: 'aguardando pessoa',
    handoff: 'parado para conversa nova',
    done: 'concluído',
  };
  const lines = [
    `# Progresso | ${state.delivery}${state.slug ? ` ${state.slug}` : ''}`,
    '',
    '<!-- baco:generated-from-state -->',
    ...(state.parent_issue ? ['', `- **Issue mãe:** ${state.parent_issue}`] : []),
    '',
    '## Retomada',
    '',
    `- **Situação:** ${statusMap[state.status] ?? state.status}`,
    `- **Trilho:** ${state.track}`,
    `- **Estágio:** ${state.stage}`,
    `- **Branch:** ${state.branch ?? '-'}`,
    `- **Base:** ${state.base_sha ? state.base_sha.slice(0, 12) : '-'}`,
    `- **Atualizado em:** ${state.updated_at ?? '-'}`,
    ...(state.conductor?.session_id ? [`- **Conversa condutora:** ${state.conductor.harness ? `${state.conductor.harness}:` : ''}${state.conductor.session_id}`] : []),
    '',
    '## Tarefas',
    '',
  ];
  const entries = Object.entries(state.tasks ?? {});
  if (!entries.length) {
    lines.push('Nenhuma tarefa registrada.');
  } else {
    lines.push('| Tarefa | Classe | Faixa | Situação | Revisões | Commit |');
    lines.push('|---|---|---|---|---:|---|');
    for (const [id, t] of entries) {
      lines.push(`| ${id} | ${t.risk ?? '-'} | ${t.lane ?? '-'} | ${t.status ?? '-'} | ${t.reviews ?? 0} | ${t.commit ? String(t.commit).slice(0, 7) : '-'} |`);
    }
  }
  const rounds = state.reviews?.rounds ?? [];
  if (rounds.length || state.reviews?.acceptance_validation) {
    lines.push('', '## Revisões', '');
    if (state.reviews?.acceptance_validation) {
      const av = state.reviews.acceptance_validation;
      lines.push(`- Validação de aceite: ${av.status ?? '-'}${av.file ? ` (${av.file})` : ''}`);
    }
    for (const r of rounds) {
      const summary = (r.passes ?? []).map((p) => `${p.id}=${p.verdict}`).join(', ') || r.verdict || '-';
      lines.push(`- Rodada ${r.round}: ${summary}`);
    }
  }
  lines.push('', '## Esperando a pessoa', '');
  const pending = Array.isArray(state.pending_human) ? state.pending_human : [];
  const hasType = pending.some((item) => item && typeof item === 'object' && typeof item.type === 'string' && item.type.trim() !== '');
  if (hasType) {
    lines.push('| Pedido | Tipo | Situação |');
    lines.push('|---|---|---|');
    for (const item of pending) {
      const text = typeof item === 'string' ? item : item?.text ?? JSON.stringify(item);
      const type = typeof item === 'object' && item?.type ? item.type : '-';
      const st = typeof item === 'object' && item?.status ? item.status : 'pendente';
      lines.push(`| ${escCell(text)} | ${escCell(type)} | ${escCell(st)} |`);
    }
  } else {
    lines.push('| Pedido | Situação |');
    lines.push('|---|---|');
    for (const item of pending) {
      const text = typeof item === 'string' ? item : item?.text ?? JSON.stringify(item);
      const st = typeof item === 'object' && item?.status ? item.status : 'pendente';
      lines.push(`| ${escCell(text)} | ${escCell(st)} |`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

// Compact resumption summary (<= 1.5 KB) for starting a fresh conductor conversation without
// re-reading full markdown logs.
export function renderResumeSummary(state) {
  const tasks = Object.entries(state.tasks ?? {});
  const counts = { merged: 0, open: 0 };
  const openIds = [];
  for (const [id, t] of tasks) {
    if (t.status === 'merged' || t.status === 'done') counts.merged++;
    else { counts.open++; openIds.push(`${id}(${t.status ?? 'pending'})`); }
  }
  const lastRound = (state.reviews?.rounds ?? []).at(-1);
  const lines = [
    `Entrega: ${state.delivery} | trilho=${state.track} | estágio=${state.stage} | situação=${state.status}`,
    `Branch: ${state.branch ?? '-'} | base=${state.base_sha ? state.base_sha.slice(0, 12) : '-'} | atualizado=${state.updated_at ?? '-'}`,
    `Tarefas: ${counts.merged}/${tasks.length} concluídas${openIds.length ? ` | abertas: ${openIds.join(', ')}` : ''}`,
    ...(lastRound ? [`Última revisão: rodada ${lastRound.round} (${(lastRound.passes ?? []).map((p) => `${p.id}:${p.verdict}`).join(', ') || lastRound.verdict || '-'})`] : []),
    ...((state.pending_human ?? []).length ? [`Esperando pessoa (${state.pending_human.length}): ${state.pending_human.slice(0, 3).map((x) => (typeof x === 'string' ? x : x.text)).join('; ')}`] : []),
  ];
  return lines.join('\n').slice(0, 1500);
}
