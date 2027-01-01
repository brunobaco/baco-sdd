// baco state: reads, updates and renders structured JSON delivery state (.baco/state/<ENT-NNN>.json).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryDir, ENT_ID } from '../lib/delivery.mjs';
import { githubProject } from '../lib/config.mjs';
import { getAdapter, isExtensionEnabled } from '../lib/extensions.mjs';
import { createInitialState, readState, renderProgressMd, renderResumeSummary, STAGES, statePath, STATUSES, TRACKS, writeState } from '../lib/state.mjs';
import { withLock } from '../lib/local-lock.mjs';
import { mainCheckout } from '../lib/git.mjs';
import { formatZoned } from '../lib/time.mjs';

export const usage = 'baco state init|show|set|render <ENT-NNN> [--track direta|padrao|critica] [--stage <stage>] [--status <status>] [--base <sha>] [--slug <slug>] [--branch <branch>] [--parent-issue <url>] [--conductor <id>] [--task <ID>:<status>]... [--no-board] [--resume] [--json] [--cwd <dir>]';

const bad = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });

// Best-effort GitHub Project board sync when extensions.board is enabled and configured.
// Never fails `baco state set|render`; idempotent (`board --apply` makes zero gh calls when unchanged).
async function syncBoardBestEffort(ent, args, ctx) {
  if (args.flags['no-board'] === true) return null;
  if (!isExtensionEnabled(ctx.config, 'board') || !githubProject(ctx.config)) return null;
  const boardExt = getAdapter(ctx, 'board');
  if (!boardExt?.run) return null;
  try {
    const b = await boardExt.run({ _: [ent], flags: { apply: true } }, ctx);
    const failed = (b.data?.applyFailed?.length ?? 0) + (b.data?.issueFailed?.length ?? 0);
    return { ok: b.code === 0, applied: b.data?.applied?.length ?? 0, failed: b.code === 0 ? failed : Math.max(1, failed) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export async function run(args, ctx) {
  const [sub, ent] = args._;
  if (!sub || !ent || !ENT_ID.test(ent)) return bad();
  const root = mainCheckout(ctx.root) ?? ctx.root;
  ctx = { ...ctx, root, cwd: root };
  const { config } = ctx;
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
      parentIssue: typeof args.flags['parent-issue'] === 'string' && args.flags['parent-issue'].trim() ? args.flags['parent-issue'].trim() : null,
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
    const saved = withLock(statePath(root, ent) + '.lock', () => {
      const next = readState(root, ent);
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
      if (typeof args.flags['parent-issue'] === 'string' && args.flags['parent-issue'].trim()) {
        next.parent_issue = args.flags['parent-issue'].trim();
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
      return writeState(root, next);
    });
    if (saved.code) return saved;
    const next = saved.state;
    const boardSync = await syncBoardBestEffort(ent, args, ctx);
    const data = boardSync ? { ...saved.state, boardSync } : saved.state;
    return { code: 0, data, messages: [{ key: 'state.updated', params: { ent, path: saved.rel, stage: next.stage, status: next.status } }] };
  }

  if (sub === 'render') {
    const dir = deliveryDir(root, config, ent);
    const out = join(dir, 'progresso.md');
    writeFileSync(out, renderProgressMd(current));
    const boardSync = await syncBoardBestEffort(ent, args, ctx);
    const data = { file: out, delivery: ent, ...(boardSync ? { boardSync } : {}) };
    return { code: 0, data, messages: [{ key: 'state.rendered', params: { path: out, state: statePath(root, ent) } }] };
  }

  return bad();
}

export async function transition(ctx, ent, id, status) {
  if (!ent || !/^T-\d+$/.test(id)) return;
  const root = mainCheckout(ctx.root) ?? ctx.root;
  if (!readState(root, ent)) return; // Legacy deliveries have no JSON state.
  return run({ _: ['set', ent], flags: { task: id + ':' + status } }, ctx);
}
