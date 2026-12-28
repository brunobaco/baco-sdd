// Pure timestamp formatting and cost-table agent-run summary reader for core commands.
// Keeps core completely decoupled from the optional cost extension.
import { fold, headings, tables } from './markdown.mjs';

const pad = (n) => String(n).padStart(2, '0');

// Local date and time `YYYY-MM-DD HH:MM`.
export function formatTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Local date and time with its zone, e.g. `2026-11-02 14:10 (UTC-03:00, America/Sao_Paulo)`.
export function formatZoned(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const offset = `UTC${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  let zone = null;
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { /* no Intl zone data */ }
  return `${formatTimestamp(d)} (${zone ? `${offset}, ${zone}` : offset})`;
}

// Reads the first cost ledger table from `custo.md` and aggregates runs per (agent, model, effort, harness).
function costTable(md) {
  const hs = headings(md);
  const measured = hs.find((h) => /^medido\b/.test(fold(h.title).trim()))?.line ?? Infinity;
  return tables(md).find((t) => {
    if (t.line >= measured) return false;
    const f = t.headers.map((h) => fold(h).trim());
    return f.includes('fase') && f.includes('agente') && f.includes('modelo');
  }) ?? null;
}

export function agentRuns(md) {
  const table = costTable(md);
  if (!table) return [];
  const f = table.headers.map((h) => fold(h).trim());
  const harnessCol = f.indexOf('harness');
  const byKey = new Map();
  for (const { cells } of table.rows) {
    const [, , agent = '', model = '', effort = ''] = cells;
    const rawH = harnessCol >= 0 ? (cells[harnessCol] ?? '').trim() : '';
    const harness = rawH && rawH !== '—' && rawH !== '-' ? rawH : null;
    const key = JSON.stringify([agent, model, effort, harness]);
    if (!byKey.has(key)) byKey.set(key, { agent, model, effort, harness, runs: 0 });
    byKey.get(key).runs++;
  }
  return [...byKey.values()];
}
