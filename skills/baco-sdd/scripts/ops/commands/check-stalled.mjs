import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { deliveryMerged } from '../../extensions/board/commands/board.mjs';
import { showFile } from '../../core/lib/git.mjs';
import { deliveryDir, ENT_ID } from '../../core/lib/delivery.mjs';
import { localFinish } from '../../core/lib/activity.mjs';
import { fold, headings, normalizeText, readText } from '../../core/lib/markdown.mjs';

export const usage = 'baco check-stalled [ENT-NNN] [--minutes <n>] [--finish-local] [--json] [--cwd <dir>]';

const DEFAULT_MINUTES = 30;
// Folders whose writes prove the conductor is still working even when progresso.md has not
// changed: request/answer files and test output (.baco/logs) and JUnit reports (.baco/junit).
const ACTIVITY_DIRS = ['.baco/logs', '.baco/junit'];
const ACTIVITY_DEPTH = 4;

// Newest mtime among files under dir, walking at most `depth` levels. Missing dir -> 0.
function newestMtime(dir, depth) {
  let newest = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 1 && e.name !== 'runtime') newest = Math.max(newest, newestMtime(p, depth - 1));
    } else if (e.isFile()) {
      try {
        newest = Math.max(newest, statSync(p).mtimeMs);
      } catch {
        // file removed while scanning
      }
    }
  }
  return newest;
}
const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });
const clean = (s) => String(s ?? '').replace(/`/g, '').trim();
const isPlaceholder = (s) => !s || s.startsWith('<') || /^nao\s+informad[oa]$/i.test(fold(s));

// Extracts Retomada fields from progresso.md: status, autonomous flag, conductor conversation
// address/link, next step, and the switches to a new conversation (`Trocas de conversa`, with the
// lines below it, as written).
export function parseRetomada(md) {
  const text = String(md ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const hs = headings(text);
  const idx = hs.findIndex((h) => fold(h.title).trim().startsWith('retomada'));
  if (idx < 0) return { status: null, autonomous: false, conductor: null, nextStep: null, handovers: null };
  const start = hs[idx].line;
  const end = hs.slice(idx + 1).find((h) => h.level <= hs[idx].level)?.line ?? lines.length + 1;

  let status = null;
  let autonomous = false;
  let conductor = null;
  let nextStep = null;
  let handovers = null;
  let inHandovers = false;

  for (let i = start; i < end - 1; i++) {
    const m = /^\s*[-*]\s*\*\*\s*([^*:]+?)\s*:?\s*\*\*\s*:?\s*(.*)$/.exec(lines[i]);
    if (!m) {
      // `Trocas de conversa` holds one line per switch: the lines below it, up to the next field.
      if (inHandovers && lines[i].trim() && !/^#/.test(lines[i].trim())) handovers += `\n${clean(lines[i])}`;
      else if (inHandovers && /^#/.test(lines[i].trim())) inHandovers = false;
      continue;
    }
    const label = fold(m[1]).replace(/:$/, '').trim();
    const val = clean(m[2]);
    inHandovers = label === 'trocas de conversa';
    if (inHandovers) {
      handovers = val;
    } else if (label === 'situacao') {
      status = isPlaceholder(val) ? null : fold(val);
    } else if (label === 'execucao autonoma' || label === 'autonomous') {
      autonomous = /^(sim|yes|true|on)\b/.test(fold(val));
    } else if (label === 'conversa condutora' || label === 'conductor conversation') {
      conductor = isPlaceholder(val) ? null : val;
    } else if (label === 'proximo passo') {
      nextStep = isPlaceholder(val) ? null : val;
    }
  }
  return { status, autonomous, conductor, nextStep, handovers };
}

function listDeliveryDirs(root, config, entId) {
  if (entId) return [{ id: entId, dir: deliveryDir(root, config, entId) }];
  const base = join(root, config?.docs_root ?? 'docs', 'entregas');
  if (!existsSync(base)) return [];
  const out = [];
  for (const d of readdirSync(base, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const m = /^(ENT-\d{3})-/.exec(d.name);
    if (m) out.push({ id: m[1], dir: join(base, d.name) });
  }
  out.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  return out;
}

export async function run(args, ctx) {
  const entId = args._[0];
  const finish = args.flags['finish-local'];
  if (finish !== undefined && (finish !== true || !entId)) return usageError();
  if (args._.length > 1 || (entId !== undefined && !ENT_ID.test(entId))) return usageError();
  let minutes = DEFAULT_MINUTES;
  if (args.flags.minutes !== undefined) {
    if (typeof args.flags.minutes !== 'string' || !/^[1-9]\d*$/.test(args.flags.minutes)) return usageError();
    minutes = Number(args.flags.minutes);
  }
  const nowMs = Date.now();
  const dirs = listDeliveryDirs(ctx.root, ctx.config, entId);
  const stalled = [];
  let projectActivity = null;

  for (const { id, dir } of dirs) {
    const progressPath = join(dir, 'progresso.md');
    if (!existsSync(progressPath)) {
      if (finish) return usageError();
      continue;
    }
    if (finish) {
      localFinish(ctx.root, id, progressPath, true);
      return { code: 0, data: { delivery: id, localFinish: true }, messages: [{ key: 'stalled.finished', params: { id } }] };
    }
    if (localFinish(ctx.root, id, progressPath)) continue;
    const progress = readText(progressPath);
    const info = parseRetomada(progress);
    if (!info.autonomous || !/^(?:rodando|parado para conversa nova)(?:\b|$)/.test(info.status ?? '')) continue;
    projectActivity ??= Math.max(0, ...ACTIVITY_DIRS.map((d) => newestMtime(join(ctx.root, d), ACTIVITY_DEPTH)));
    const mtimeMs = Math.max(statSync(progressPath).mtimeMs, projectActivity);
    const idleMinutes = Math.max(0, Math.floor((nowMs - mtimeMs) / 60000));
    if (idleMinutes >= minutes) {
      // A protected target may still say "running" until acceptance. Only
      // suppress the exact merged snapshot, never a resumed reconciliation.
      const base = relative(ctx.root, dir).split(sep).join('/');
      try {
        if (deliveryMerged(ctx.root, ctx.config, id, base + '/plano.md', ref =>
          normalizeText(showFile(ref, base + '/progresso.md', ctx.root)) === progress)) continue;
      } catch { /* Without merge evidence keep the alert. */ }
      stalled.push({
        delivery: id,
        idleMinutes,
        conductor: info.conductor?.match(/^\[[^\]]*\]\(([^)]+)\)/)?.[1] ?? info.conductor,
        nextStep: info.nextStep,
        updatedAt: new Date(mtimeMs).toISOString(),
      });
    }
  }

  const data = { stalled: stalled.length > 0, minutes, deliveries: stalled };
  if (!stalled.length) {
    return { code: 0, data, messages: [{ key: 'stalled.none', params: { minutes } }] };
  }
  const messages = [
    { key: 'stalled.found', params: { count: stalled.length, minutes } },
    ...stalled.map((d) => ({
      key: 'stalled.item',
      params: {
        delivery: d.delivery,
        idleMinutes: d.idleMinutes,
        conductor: d.conductor ?? '-',
        nextStep: d.nextStep ?? '-',
      },
    })),
  ];
  return { code: 2, data, messages };
}
