// Pure markdown/git progress parsing helpers shared by core commands and optional extensions.
import { spawnSync } from 'node:child_process';
import { fold, headings, tables } from './markdown.mjs';
import { refExists } from './git.mjs';
import { ISSUE_URL } from './github-issues.mjs';
import { clean } from './task-file.mjs';

// Parent issue URL in progresso.md: the first line naming "Issue mãe" that holds an issue URL.
export function parentIssue(md) {
  for (const line of String(md).split(/\r?\n/)) {
    if (!/issue\s+mae\b/.test(fold(line))) continue;
    const m = ISSUE_URL.exec(line);
    if (m) return m[0];
  }
  return null;
}

function sectionTable(md, title, cols) {
  const hs = headings(md);
  const i = hs.findIndex((h) => fold(h.title).trim().startsWith(title));
  if (i < 0) return null;
  const start = hs[i].line;
  const end = hs.slice(i + 1).find((h) => h.level <= hs[i].level)?.line ?? Infinity;
  for (const tb of tables(md)) {
    if (tb.line <= start || tb.line >= end) continue;
    const idx = cols.map((c) => tb.headers.findIndex((h) => fold(h).trim().startsWith(c)));
    if (idx.every((x) => x >= 0)) return { rows: tb.rows.map((r) => r.cells), idx };
  }
  return null;
}

export function readProgress(md) {
  const andamento = new Map();
  const a = sectionTable(md, 'tarefas em andamento', ['tarefa', 'etapa']);
  for (const cells of a?.rows ?? []) {
    const id = clean(cells[a.idx[0]]);
    if (/^[A-Z]+-\d+$/.test(id)) andamento.set(id, fold(clean(cells[a.idx[1]])));
  }
  const registro = new Map();
  const r = sectionTable(md, 'registro das tarefas', ['tarefa', 'estado']);
  for (const cells of r?.rows ?? []) {
    const id = clean(cells[r.idx[0]]);
    if (/^[A-Z]+-\d+$/.test(id)) registro.set(id, clean(cells[r.idx[1]]).toUpperCase());
  }
  let started = false;
  for (const line of String(md).split(/\r?\n/)) {
    const m = /^\s*[-*]\s*\*\*\s*Situa[çc][ãa]o\s*:?\s*\*\*\s*:?\s*(.*)$/i.exec(line);
    if (!m) continue;
    const value = m[1].replace(/`/g, '').trim();
    started = value !== '' && !value.startsWith('<');
    break;
  }
  return { andamento, registro, started };
}

export function gitMergedTasks(root, entId, ids) {
  const out = new Set();
  const delivery = `refs/heads/baco/${entId}`;
  if (!ids.length || !refExists(delivery, root)) return out;
  const r = spawnSync('git', ['rev-list', '--merges', '--parents', delivery], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status !== 0) return out;
  const mergedParents = new Set();
  for (const line of r.stdout.split('\n')) for (const sha of line.trim().split(/\s+/).slice(2)) mergedParents.add(sha);
  if (!mergedParents.size) return out;
  for (const id of ids) {
    const ref = `refs/heads/baco/${entId}-${id}`;
    if (!refExists(ref, root)) continue;
    const tip = spawnSync('git', ['rev-parse', ref], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (tip.status === 0 && mergedParents.has(tip.stdout.trim())) out.add(id);
  }
  return out;
}
