import { DEFAULTS } from './config.mjs';

// Read-only previews. A review on disk is never permission to merge.
const card = (type, action, rule, details = {}) => ({ type, action, rule, ...details });
const check = (action, rule, details) => card('decidir', action, rule, details);

// Older events without a commit are hints to investigate, never proof.
export function checkEvents(events, task, tip) {
  const checks = {};
  const seen = new Set();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if ((e.task ?? null) !== task || !['guard-tests','run-tests','trace','task-close'].includes(e.kind)) continue;
    if (seen.has(e.kind)) continue;
    seen.add(e.kind);
    if (!e.code || (e.detail?.commit && tip && !tip.startsWith(e.detail.commit))) continue;
    if (e.kind === 'guard-tests' && e.code === 2) checks.guard = 2;
    else checks.failure ??= e;
  }
  return checks;
}

function review(s) {
  if (s.stale) return check('stale','review.md §7');
  if (s.handoff) return s.human ? card('pessoa','personReview','review.md §4') : check('review','review.md §3');
  if (s.verdict === 'bloqueio') return card('pessoa','block','review.md §5');
  if (!s.lean) return check('complete','review.md §2');
  if (s.human && s.verdict === 'aprovado') return card('pessoa','personReview','review.md §4');
  if (s.verdict === 'ajustes' || s.corrections) {
    return s.autoFix === false ? card('pessoa','hold','review.md §5') : check('wave','review.md §2A');
  }
  if (s.verdict === 'aprovado') return check('evidence','review.md §7');
  return check('triage','review.md §1');
}

export function decide(s) {
  if (s.finished) return [card('fim','finish','review.md §7')];
  if (s.wrongBranch) return [check('checkout','implementation.md §1')];
  const parallel = s.parallel ?? DEFAULTS.parallel;
  if (s.invalid || !Number.isSafeInteger(parallel) || parallel < 0) return [check('plan','implementation.md §1')];
  if (s.paused) return [check('resume','implementation.md §10')];
  const cards = [];
  if (s.guard === 2) cards.push(check('guard','implementation.md §5'));
  const active = s.tasks.filter(t => t.active && !t.done);
  const done = new Set(s.tasks.filter(t => t.done).map(t => t.id));
  const lanes = new Set(active.map(t => t.lane));
  let slots = s.unassigned ? 0 : Math.max(1, parallel) - active.length;
  if (s.failure) cards.push(check('failure','implementation.md §6', {event:s.failure}));
  for (const t of active) {
    const info = {task:t.id, report:t.report, round:t.round, max:t.max};
    if (t.waiting) cards.push(card('pessoa','hold','implementation.md §3',info));
    if (t.waiting || t.running) continue;
    const checks = s.checks?.[t.id];
    if (checks?.guard) cards.push(check('guard','implementation.md §5',info));
    if (checks?.failure) cards.push(check('failure','implementation.md §6',{...info,event:checks.failure}));
    if (t.report) cards.push(check(t.max && t.round >= t.max ? 'limit' : 'findings','implementation.md §6',info));
    else if (t.correction) cards.push(check('wave','review.md §2A',info));
    else if (!checks?.failure && !checks?.guard) cards.push(check('inspect','implementation.md §4',info));
  }
  for (const t of s.tasks) {
    if (t.done || lanes.has(t.lane)) continue;
    lanes.add(t.lane); // Even a blocked predecessor holds its lane.
    if (slots <= 0 || (s.scope && !s.scope.includes(t.id)) || t.deps?.some(id => !done.has(id))) continue;
    cards.push(card('despachar','start','implementation.md §2',{task:t.id, path:t.path, max:t.max}));
    slots--;
  }
  if (s.calls?.length) cards.push(card('esperar','wait','dispatch.md §5',{
    command:'baco harness-run wait --max 540' + s.calls.map(id => ' --id ' + id).join(''),
  }));
  if (cards.length) return cards;
  if (s.scope && done.size !== s.tasks.length) return [check('resume','implementation.md §10')];
  if (!s.tasks.length || done.size !== s.tasks.length) return [check('plan','implementation.md §2')];
  if (!s.quick && !s.handoff && !s.verdict) return [check('quick','implementation.md §9')];
  return [review(s)];
}
