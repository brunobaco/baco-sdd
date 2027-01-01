import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { deliveryDir, ENT_ID, latestVerdict, readPlanHeader, readPlanScope } from '../lib/delivery.mjs';
import { failure } from '../lib/delivery-work.mjs';
import { readText } from '../lib/markdown.mjs';
import { readSpec } from '../lib/spec.mjs';
import { run as catalog } from './catalog.mjs';
import { run as validateSpec } from './validate-spec.mjs';
import { getAdapter } from '../lib/extensions.mjs';

export const usage = 'baco reconcile-close ENT-NNN [--sha <sha>] [--spec <CODE=impl:val>]... [--conductor-harness <h>] [--conductor-session <h:id>]... [--apply] [--json] [--cwd <dir>]';

function gitOut(args, root) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout.trim() : null;
}

function resolveMergeSha(root, config, ent, explicit) {
  if (explicit) return /^[0-9a-f]{7,40}$/i.test(explicit) ? explicit : null;
  const tag = gitOut(['rev-parse', '--verify', `refs/tags/entrega/${ent}^{commit}`], root);
  if (tag) return tag;
  const target = config.delivery?.target === 'main'
    ? (config.branches?.main ?? 'main')
    : (config.branches?.integration ?? config.branches?.main ?? 'main');
  const merge = gitOut(['log', target, '--merges', '--grep', ent, '-n', '1', '--format=%H'], root);
  return merge || null;
}

function readTraceStatus(dir, specPath, expected, ent, version) {
  const name = basename(specPath, '.md');
  const files = [name, name.replace(/^spec-/, '')].flatMap(key =>
    [join(dir, 'revisao', 'trace-' + key + '.json'), join(dir, 'trace-' + key + '.json')]);
  const file = files.find(existsSync);
  if (!file) return null;
  try {
    const json = JSON.parse(readFileSync(file, 'utf8'));
    // Only the original canonical location supports older traces without identity.
    if ((file !== files[0] && !json.spec?.path) || (json.spec?.path && json.spec.path !== specPath)
        || (json.delivery && json.delivery !== ent) || (json.spec?.version && String(json.spec.version) !== String(version))
        || json.filter?.length || json.scopeContradictions?.length) return null;
    const cas = Array.isArray(json.cas) ? json.cas : [];
    const failed = cas.filter((c) => c.status === 'failed' || c.status === 'untested').length;
    const missing = expected.filter(id => !cas.some(c => c.ca === id)).length;
    const pending = missing + cas.filter(c => !['failed', 'untested', 'proven'].includes(c.status)
      || c.scenarios?.some(s => s.result === 'out_of_scope')).length;
    const proven = cas.filter((c) => c.status === 'proven').length;
    return { file, total: cas.length, proven, pending, failed };
  } catch {
    return null;
  }
}

function parseOverrides(raw) {
  const map = new Map();
  for (const item of [].concat(raw ?? [])) {
    if (typeof item !== 'string') return null;
    const eq = item.indexOf('=');
    const colon = eq >= 0 ? item.indexOf(':', eq + 1) : -1;
    if (eq <= 0 || colon <= eq + 1) return null;
    const code = item.slice(0, eq).trim().toUpperCase();
    const impl = item.slice(eq + 1, colon).trim();
    const val = item.slice(colon + 1).trim();
    if (!code || !impl || !val) return null;
    map.set(code, { impl, val });
  }
  return map;
}

export async function run(args, ctx) {
  const [ent] = args._;
  const apply = args.flags.apply === true;
  if (args._.length !== 1 || !ENT_ID.test(ent) || (args.flags.apply !== undefined && !apply)) {
    return failure(64, 'cli.usage', { usage });
  }
  const overrides = parseOverrides(args.flags.spec);
  if (overrides === null) return failure(64, 'cli.usage', { usage });

  const { root, config } = ctx;
  const dir = deliveryDir(root, config, ent);
  const revDir = join(dir, 'revisao');
  const planPath = join(dir, 'plano.md');
  if (!existsSync(planPath)) return failure(65, 'publish.no_plan', { path: planPath });

  const sha = resolveMergeSha(root, config, ent, typeof args.flags.sha === 'string' ? args.flags.sha : null);
  if (!sha) return failure(65, 'reconcile.no_merge', { ent });
  const shortSha = sha.slice(0, 7);

  const planMd = readText(planPath);
  const { specs } = readPlanHeader(planMd);
  const scope = readPlanScope(planMd);
  const verdict = latestVerdict(revDir);
  const waived = existsSync(join(revDir, 'dispensa-revisao.md'));

  const updates = [];
  for (const s of specs) {
    const abs = resolve(root, s.path);
    const parsed = existsSync(abs) ? readSpec(abs) : null;
    const code = (parsed?.code ?? basename(s.path, '.md').replace(/^spec-/, '')).toUpperCase();
    const version = s.version ?? parsed?.version ?? '1.0';
    const specCas = parsed ? parsed.definitions.filter((d) => d.kind === 'CA').map((d) => d.id) : [];
    const trace = readTraceStatus(dir, s.path, specCas, ent, version);
    const hasOutOfScope = specCas.some((id) => scope.outOfScope.has(id));

    const complete = trace && trace.total > 0 && trace.total >= specCas.length && !trace.failed && !trace.pending;
    let impl = !hasOutOfScope && complete ? 'implementada' : 'em implementação';
    let val = 'pendente';
    if (trace) {
      if (trace.failed > 0) val = 'não conforme';
      else if (!complete || hasOutOfScope) val = 'parcialmente validada';
      else if (verdict?.verdict === 'aprovado') val = 'validada';
      else if (waived) val = 'validada sem revisão externa';
      else val = 'parcialmente validada';
    }
    const ov = overrides.get(code);
    if (ov) { impl = ov.impl; val = ov.val; }
    const validatedVersion = (val === 'validada' || val === 'validada sem revisão externa') ? version : null;
    updates.push({ code, path: s.path, version, sha: shortSha, impl, val, validatedVersion, trace });
  }

  const data = { ent, sha, shortSha, applied: apply, specs: updates, warnings: [], audit: null };
  if (!apply) {
    return {
      code: 0,
      data,
      messages: [
        { key: 'reconcile.preview', params: { ent, sha: shortSha, count: updates.length } },
        ...updates.map((u) => ({ key: 'reconcile.spec_line', params: { code: u.code, version: u.version, sha: u.sha, ent, impl: u.impl, val: u.val } })),
      ],
    };
  }

  const messages = [];
  let updated = 0;
  for (const u of updates) {
    const flags = {
      ...(u.impl === 'implementada' ? { implemented: `${u.version}@${u.sha}@${ent}` } : {}),
      'impl-state': u.impl,
      validation: u.val,
      ...(u.validatedVersion ? { validated: u.validatedVersion } : {}),
    };
    const r = await catalog({ _: ['set', u.code], flags }, ctx);
    if (r.code !== 0) {
      data.warnings.push({ step: `catalog:${u.code}`, code: r.code });
      messages.push({ key: 'reconcile.step_warn', params: { step: `catalog ${u.code}`, detail: `exit ${r.code}` } });
    } else {
      updated += 1;
      await catalog({ _: ['get', u.code], flags: {} }, ctx);
    }
    if (existsSync(resolve(root, u.path))) {
      const vr = await validateSpec({ _: [u.path], flags: {} }, ctx);
      if (vr.code !== 0) {
        data.warnings.push({ step: `validate-spec:${u.code}`, code: vr.code });
        messages.push({ key: 'reconcile.step_warn', params: { step: `validate-spec ${u.code}`, detail: `exit ${vr.code}` } });
      }
    }
  }

  // Cost measurement, snapshot and timeline (best-effort when cost extension is enabled).
  const costExt = getAdapter(ctx, 'cost');
  if (costExt?.run) {
    const costSteps = [];
    if (args.flags['conductor-harness'] || args.flags['conductor-session']) {
      costSteps.push(['measure', {
        write: true,
        ...(args.flags['conductor-harness'] ? { 'conductor-harness': args.flags['conductor-harness'] } : {}),
        ...(args.flags['conductor-session'] ? { 'conductor-session': args.flags['conductor-session'] } : {}),
      }]);
    }
    costSteps.push(['snapshot', {}], ['timeline', { write: true }]);
    for (const [sub, flags] of costSteps) {
      try {
        const cr = await costExt.run({ _: [sub, ent], flags }, ctx);
        if (cr.code !== 0) {
          data.warnings.push({ step: `cost:${sub}`, code: cr.code });
          messages.push({ key: 'reconcile.step_warn', params: { step: `cost ${sub}`, detail: `exit ${cr.code}` } });
        }
      } catch (e) {
        data.warnings.push({ step: `cost:${sub}`, error: e.message });
        messages.push({ key: 'reconcile.step_warn', params: { step: `cost ${sub}`, detail: e.message } });
      }
    }
  }

  const boardExt = getAdapter(ctx, 'board');
  if (boardExt?.run && config.github?.project) {
    try {
      const br = await boardExt.run({ _: [ent], flags: { apply: true } }, ctx);
      if (br.code !== 0) {
        data.warnings.push({ step: 'board', code: br.code });
        messages.push({ key: 'reconcile.step_warn', params: { step: 'board', detail: `exit ${br.code}` } });
      }
    } catch (e) {
      data.warnings.push({ step: 'board', error: e.message });
      messages.push({ key: 'reconcile.step_warn', params: { step: 'board', detail: e.message } });
    }
  }

  const opsExt = getAdapter(ctx, 'ops');
  if (opsExt?.harnessRun) {
    const audit = await opsExt.harnessRun({ _: ['audit'], flags: { ent } }, ctx);
    data.audit = audit.data;
    messages.push(...(audit.messages ?? []));
  }
  messages.unshift({ key: 'reconcile.done', params: { ent, sha: shortSha, updated } });
  return { code: 0, data, messages };
}
