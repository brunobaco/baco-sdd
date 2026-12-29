// The effort a plan approved for a task against the effort a call is about to run with. The plan's
// row `Harness e modelo` of a task file (templates/pt-BR/tarefa.md) reads like
// `claude-code: sonnet, medium; reserva: codex: gpt-5, high`: one entry per harness, separated by `;`,
// each `<harness>: <model>[, <effort>]`. In Antigravity the effort is part of the model name
// (`gemini-4-neon-high`), so the row may carry no separate effort there.
const WORDS = { alto: 'high', medio: 'medium', 'médio': 'medium', baixo: 'low', high: 'high', medium: 'medium', low: 'low', xhigh: 'xhigh', max: 'max' };
const SUFFIX = /-(low|medium|high|xhigh|max)$/i;

export const normalizeEffort = (word) => WORDS[String(word ?? '').trim().toLowerCase()] ?? null;

// The effort an Antigravity model name carries, or null.
export const modelEffort = (model) => SUFFIX.exec(String(model ?? '').trim())?.[1].toLowerCase() ?? null;

// The task file's cell of `Harness e modelo`, or null.
export function planCell(md) {
  for (const line of String(md).split('\n')) {
    const m = /^\|\s*Harness e modelo\s*\|(.*)\|\s*$/i.exec(line);
    if (m) return m[1].replace(/`/g, '').trim();
  }
  return null;
}

// The planned `{ model, effort }` of the entry whose harness is one of `names` (the config entry name or
// its tool), or null when the row does not list it. `effort` is null when the plan states none.
export function plannedFor(cell, names, tool) {
  const wanted = names.filter(Boolean).map((n) => String(n).toLowerCase());
  for (const raw of String(cell ?? '').split(';')) {
    const m = /^\s*(?:reserva\s*:\s*)?([A-Za-z0-9._-]+)\s*:\s*(.+?)\s*$/i.exec(raw);
    if (!m || !wanted.includes(m[1].toLowerCase())) continue;
    const parts = m[2].split(',').map((p) => p.trim()).filter(Boolean);
    const model = parts[0] ?? null;
    const word = parts.slice(1).map(normalizeEffort).find(Boolean) ?? null;
    return { model, effort: word ?? (tool === 'antigravity' ? modelEffort(model) : null) };
  }
  return null;
}

// What the call would run with: Antigravity reads it from the model suffix when present, falling back to `--effort`.
export const effectiveEffort = ({ tool, model, effort }) => (tool === 'antigravity' ? (modelEffort(model) ?? normalizeEffort(effort)) : normalizeEffort(effort));

// `ok` is false only when both efforts are known and differ. An unknown side proves nothing.
export function compareEffort({ planned, tool, model, effort }) {
  const effective = effectiveEffort({ tool, model, effort });
  return { planned: planned?.effort ?? null, effective, ok: !planned?.effort || !effective || planned.effort === effective };
}
