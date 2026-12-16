// The model and effort a call REALLY ran with (read from the transcripts and usage logs) next to the
// ones the plan or `baco cost add` recorded. This only reports the difference; it never blocks.

const norm = (s) => String(s ?? '').toLowerCase().trim();
// `baco:task-reviewer`, `task_reviewer` and `task-reviewer` are the same role.
export const roleOf = (who) => norm(who).replace(/^baco[:-]/, '').replace(/_/g, '-');
// Loose model match: a planned alias (`opus`) is inside the real id (`claude-opus-4-7`) and the other way round.
const sameModel = (a, b) => {
  const x = norm(a), y = norm(b);
  return Boolean(x) && Boolean(y) && (x === y || x.includes(y) || y.includes(x));
};

// effective: [{ harness, who, model, effort|null, responses, total }];
// planned: [{ agent, model, effort, harness|null }] (the runs of `baco cost add`).
// status: `ok`, `diferente` (a planned run of the role exists and none matches), `sem-plano`.
export function compareEffective(effective, planned) {
  return effective.map((e) => {
    const mine = planned.filter((p) => roleOf(p.agent) === roleOf(e.who) && (!p.harness || !e.harness || p.harness === e.harness));
    if (!mine.length) return { ...e, planned: [], status: 'sem-plano' };
    const match = mine.some((p) => sameModel(p.model, e.model) && (!e.effort || !p.effort || norm(p.effort) === norm(e.effort)));
    return { ...e, planned: mine.map((p) => `${p.model}/${p.effort}`), status: match ? 'ok' : 'diferente' };
  });
}
