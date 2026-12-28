// Data that can survive the local log. Rebuild every field from an allowlist, including
// when re-reading a snapshot. Notes, commands, paths, account and session ids stay local.
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { readEventFile, readEvents, recordEvent } from '../../../core/lib/events.mjs';

export const taskId = /^(?:T|INT|FIX|CI)-\d+$/;
const incidents = ['quota', 'login', 'network', 'sandbox', 'dependency', 'timeout', 'other'];
const engine = ['cost', 'run-tests', 'guard-tests', 'trace', 'import-verdict', 'import-pr-verdict',
  'merge-check', 'worktree-remove', 'harness-answer', 'approve-plan', 'ci-wait'];
const profile = /^(claude-code|codex|antigravity|opencode):([A-Za-z0-9][A-Za-z0-9._+-]{0,95}):([a-z0-9_-]{1,20})$/;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const textMatch = (re, value) => typeof value === 'string' && re.test(value);

function detailOf(kind, d) {
  if (kind === 'environment') return incidents.includes(d?.kind) ? { kind: d.kind } : null;
  if (kind === 'review') {
    if (!textMatch(profile, d?.implementer) || !textMatch(profile, d?.reviewer)) return null;
    const { implementer, reviewer, round, accepted, rejected, code = 0, tests = 0, both = 0,
      risk = 'unknown', complexity = 'unknown' } = d;
    if (![round, accepted, rejected, code, tests, both].every(count) || !round || code + tests + both > accepted) return null;
    if (!['mecanica', 'padrao', 'arriscada', 'unknown'].includes(risk)) return null;
    if (!['low', 'medium', 'high', 'unknown'].includes(complexity)) return null;
    return { implementer, reviewer, risk, complexity, round, accepted, rejected, code, tests, both };
  }
  if (!engine.includes(kind)) return null;
  const detail = {};
  for (const k of ['round', 'fixes', 'failures', 'seconds', 'waited']) if (count(d?.[k])) detail[k] = d[k];
  for (const k of ['ok', 'merged', 'removed']) if (typeof d?.[k] === 'boolean') detail[k] = d[k];
  return detail;
}

// These are explicit writes: unlike the dispatcher's best-effort log, failure must be visible.
export function addMetric(ctx, ent, kind, flags) {
  const { task = null } = flags;
  const input = { ...flags };
  if (kind === 'review') {
    for (const k of ['round', 'accepted', 'rejected', 'code', 'tests', 'both']) {
      if (input[k] === undefined) continue;
      input[k] = textMatch(/^\d+$/, input[k]) ? Number(input[k]) : NaN;
    }
  }
  const detail = detailOf(kind, input);
  if (!detail || ((kind === 'review' || task !== null) && !textMatch(taskId, task))) return null;
  const log = recordEvent(ctx.root, ent, { kind, task, code: 0, detail }, ctx.now?.() ?? new Date());
  if (!log) return { code: 1, data: { recorded: false }, messages: [{ key: 'cost.event_failed' }] };
  return { code: 0, data: { recorded: true, ent, kind, task, detail },
    messages: [{ key: 'event.logged', params: { time: log.local, file: log.rel } }] };
}

function sanitized(root, ent, dir) {
  const events = new Map();
  for (const e of [...readEventFile(join(dir, 'eventos.jsonl')), ...readEvents(root, ent)]) {
    if (e?.ent !== ent || !count(e.code) || !Number.isFinite(Date.parse(e.at))) continue;
    const detail = detailOf(e.kind, e.detail);
    const task = textMatch(taskId, e.task) ? e.task : null;
    if (!detail || (e.kind === 'review' && !task)) continue;
    const clean = { ent, at: new Date(e.at).toISOString(), kind: e.kind, task, code: e.code, detail };
    events.set(JSON.stringify(clean), clean);
  }
  return [...events.values()].sort((a, b) => a.at.localeCompare(b.at));
}

export function snapshot(root, ent, dir) {
  const events = sanitized(root, ent, dir);
  const file = join(dir, 'eventos.jsonl');
  if (events.length) writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return { code: 0, data: { ent, events: events.length, file: events.length ? file : null },
    messages: [{ key: 'cost.snapshot', params: { events: events.length, ent } }] };
}

export function deliveryMetrics(root, ent, dir) {
  const rounds = new Map(), environment = {};
  for (const e of sanitized(root, ent, dir)) {
    if (e.kind === 'environment') environment[e.detail.kind] = (environment[e.detail.kind] ?? 0) + 1;
    if (e.kind === 'review') rounds.set(`${e.task}:${e.detail.round}`, e);
  }
  return { rounds, environment };
}

const actor = (s) => {
  const [harness, model, effort] = s.split(':');
  return { harness, model, effort };
};

export function pairMetrics(rounds) {
  const groups = new Map();
  for (const { ent, task, detail: d } of rounds) {
    const scope = task.startsWith('T-') ? 'original' : 'rework';
    const key = JSON.stringify([d.implementer, d.reviewer, d.risk, d.complexity, scope]);
    if (!groups.has(key)) groups.set(key, {
      implementer: actor(d.implementer), reviewer: actor(d.reviewer), risk: d.risk, complexity: d.complexity, scope,
      tasks: new Set(), reviews: 0, accepted: 0, rejected: 0, code: 0, tests: 0, both: 0, unclassified: 0,
    });
    const p = groups.get(key);
    p.tasks.add(`${ent}:${task}`);
    p.reviews++;
    for (const k of ['accepted', 'rejected', 'code', 'tests', 'both']) p[k] += d[k];
    p.unclassified += d.accepted - d.code - d.tests - d.both;
  }
  return [...groups.values()].map((p) => ({ ...p, tasks: p.tasks.size }));
}
