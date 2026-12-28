// baco state: reads, updates and renders structured JSON delivery state (.baco/state/<ENT-NNN>.json).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryDir, ENT_ID } from '../lib/delivery.mjs';
import { createInitialState, readState, renderProgressMd, renderResumeSummary, STAGES, statePath, STATUSES, TRACKS, writeState } from '../lib/state.mjs';
import { formatZoned } from '../lib/time.mjs';

export const usage = 'baco state init|show|set|render <ENT-NNN> [--track direta|padrao|critica] [--stage <stage>] [--status <status>] [--base <sha>] [--slug <slug>] [--branch <branch>] [--conductor <id>] [--task <ID>:<status>]... [--resume] [--json] [--cwd <dir>]';

const bad = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });

export async function run(args, ctx) {
  const [sub, ent] = args._;
  if (!sub || !ent || !ENT_ID.test(ent)) return bad();
  const { root, config } = ctx;
  const now = ctx.now ? ctx.now() : new Date();

  if (sub === 'init') {
    const track = typeof args.flags.track === 'string' ? args.flags.track : 'padrao';
    const stage = typeof args.flags.stage === 'string' ? args.flags.stage : 'plan';
    const status = typeof args.flags.status === 'string' ? args.flags.status : 'waiting_human';
    if (!TRACKS.includes(track) || !STAGES.includes(stage) || !STATUSES.includes(status)) return bad();
    const initial = createInitialState({
      delivery: ent,
      slug: typeof args.flags.slug === 'string' ? args.flags.slug : '',
      track,
      stage,
      status,
      branch: typeof args.flags.branch === 'string' ? args.flags.branch : `baco/${ent}`,
      baseSha: typeof args.flags.base === 'string' ? args.flags.base : null,
      now,
    });
    const saved = writeState(root, initial);
    return { code: 0, data: saved.state, messages: [{ key: 'state.updated', params: { ent, path: saved.rel, stage, status } }] };
  }

  const current = readState(root, ent);
  if (!current) {
    return { code: 1, data: { ent, exists: false }, messages: [{ key: 'state.missing', params: { ent, path: statePath(root, ent) } }] };
  }

  if (sub === 'show') {
    const resume = args.flags.resume === true;
    const summary = renderResumeSummary(current);
    return {
      code: 0,
      data: resume ? { ...current, resume: summary } : current,
      messages: [{ key: 'cli.raw', params: { text: resume ? summary : JSON.stringify(current, null, 2) } }],
    };
  }

  if (sub === 'set') {
    const next = structuredClone(current);
    if (typeof args.flags.track === 'string') {
      if (!TRACKS.includes(args.flags.track)) return bad();
      next.track = args.flags.track;
    }
    if (typeof args.flags.stage === 'string') {
      if (!STAGES.includes(args.flags.stage)) return bad();
      next.stage = args.flags.stage;
    }
    if (typeof args.flags.status === 'string') {
      if (!STATUSES.includes(args.flags.status)) return bad();
      next.status = args.flags.status;
    }
    if (typeof args.flags.conductor === 'string') {
      const [h, sid] = args.flags.conductor.includes(':') ? args.flags.conductor.split(':', 2) : [null, args.flags.conductor];
      next.conductor = { ...(next.conductor ?? { handovers: [] }), harness: h || next.conductor?.harness || null, session_id: sid };
    }
    for (const raw of [].concat(args.flags.task ?? []).filter((v) => typeof v === 'string')) {
      const [id, st] = raw.split(':', 2);
      if (!id || !st) return bad();
      next.tasks[id] = { ...(next.tasks[id] ?? {}), status: st };
    }
    next.updated_at = formatZoned(now);
    const saved = writeState(root, next);
    return { code: 0, data: saved.state, messages: [{ key: 'state.updated', params: { ent, path: saved.rel, stage: next.stage, status: next.status } }] };
  }

  if (sub === 'render') {
    const dir = deliveryDir(root, config, ent);
    const out = join(dir, 'progresso.md');
    writeFileSync(out, renderProgressMd(current));
    return { code: 0, data: { file: out, delivery: ent }, messages: [{ key: 'state.rendered', params: { path: out, state: statePath(root, ent) } }] };
  }

  return bad();
}
