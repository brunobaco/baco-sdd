import { t } from '../../core/lib/messages.mjs';
import { countersOf, discoverAccounts, markSpent, pickAccount, readAccountState, spentByFamily, spentFor, spentEnds, verifiedFor, modelOption } from '../lib/accounts.mjs';
import { checkAccounts } from '../lib/quotacheck.mjs';
import { formatLocal, personZone } from '../../core/lib/events.mjs';
import { BINARIES, findBinary } from './harness-run.mjs';

export const needsRepo = true;
export const usage = 'baco account list <harness> [--model <modelo>] | baco account check <harness> --model <modelo> [--force] | baco account pick <harness> [--account <conta>] [--model <modelo>] | baco account spent <harness> <conta> [--until <data ISO>] [--reason quota|login] [--model <modelo>] [--json] [--cwd <dir>]';

const usageError = () => ({ code: 64, data: {}, messages: [{ key: 'cli.usage', params: { usage } }] });
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const iso = (ms) => new Date(ms).toISOString();

// What the person should know about a harness that does not rotate: a tool BACO cannot switch
// accounts on, or `accounts: off` in the config.
function notes(found) {
  if (!found.supported) return [{ key: 'account.unsupported', params: { harness: found.harness, tool: found.tool } }];
  if (found.mode === 'off') return [{ key: 'account.off', params: { harness: found.harness } }];
  return [];
}

// `sem login`, `sem cota` (until the mark ends), `verificada` (a check of the last 30 minutes for the
// model, or for any model without `--model`) or `sem registro` (no mark and no recent check: it says
// nothing about the real quota).
function list(found, spent, lang, { state, harness, model, now, zone, byFamily = null }) {
  const accounts = found.accounts.map((a) => {
    const mark = spent[a.id];
    const famInfo = !model && byFamily ? byFamily[a.id] : null;
    const scopedOnly = Boolean(famInfo && !famInfo.login && !famInfo.unscoped && famInfo.families.length > 0);
    const check = verifiedFor(state, { harness, id: a.id, model, now });
    const status = !a.login || mark?.login ? 'sem login' : mark ? 'sem cota' : check ? 'verificada' : 'sem registro';
    const counters = countersOf(state, harness, a.id);
    return {
      id: a.id, default: a.default, state: status, until: mark ? iso(spentEnds(mark)) : null, folder: a.folder,
      ...(scopedOnly ? { families: famInfo.families } : {}),
      verifiedAt: status === 'verificada' ? check.at : null, verifiedModel: status === 'verificada' ? check.model : null,
      remaining: status === 'verificada' ? check.remaining : null, ...counters,
    };
  });
  const messages = [{ key: 'account.list', params: { harness: found.harness, tool: found.tool, source: found.source, n: accounts.length } }];
  for (const a of accounts) {
    const params = { id: a.id, mark: a.default ? t(lang, 'account.default_mark') : '', until: a.until ? formatLocal(new Date(a.until), zone).text : '' };
    if (a.state === 'verificada') {
      const at = formatLocal(new Date(a.verifiedAt), zone);
      Object.assign(params, { time: `${at.stamp.slice(11)} (${at.offset})`, model: a.verifiedModel ?? t(lang, 'account.any_model') });
    }
    let key = { 'sem registro': 'account.item_free', 'sem login': 'account.item_no_login', verificada: 'account.item_verified', 'sem cota': 'account.item_spent' }[a.state];
    if (a.state === 'sem cota' && Array.isArray(a.families) && a.families.length) {
      const word = lang === 'en' ? 'until' : 'até';
      params.families = a.families.map((f) => `${f.family} ${word} ${formatLocal(new Date(f.until), zone).text}`).join('; ');
      key = 'account.item_spent_families';
    }
    messages.push({ key, params });
    if (a.failed) messages.push({ key: 'account.item_lost', params: { id: a.id, failed: a.failed, attempts: a.attempts, minutes: Math.round(a.lostSeconds / 60) } });
  }
  if (found.excluded.length) messages.push({ key: 'account.excluded', params: { n: found.excluded.length, ids: found.excluded.join(', ') } });
  messages.push(...notes(found));
  const data = {
    harness: found.harness, tool: found.tool, supported: found.supported, mode: found.mode, source: found.source,
    accounts, excluded: found.excluded,
  };
  return { code: 0, data, messages };
}

// `baco account list|pick|spent`: the accounts of the same tool a harness entry rotates through
// before the role's reserve (ambientes.md, section 5, "Multiple accounts of the same tool").
export async function run(args, ctx) {
  const [sub, harness, account, ...extra] = args._;
  if (!['list', 'check', 'pick', 'spent'].includes(sub) || typeof harness !== 'string' || !NAME.test(harness) || extra.length) return usageError();
  const now = ctx.now ? ctx.now() : new Date();
  const env = ctx.env ?? process.env;
  const { model, reason } = args.flags;
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) return usageError();
  if (reason !== undefined && (sub !== 'spent' || !['login', 'quota'].includes(reason))) return usageError();

  if (sub === 'list') {
    if (account !== undefined) return usageError();
    const found = discoverAccounts({ config: ctx.config, harness, root: ctx.root, env });
    return list(found, spentFor(ctx.root, { harness, model, now }), ctx.lang, {
      state: readAccountState(ctx.root), harness, model, now, zone: personZone(ctx.root),
      byFamily: model ? null : spentByFamily(ctx.root, { harness, now }),
    });
  }

  if (sub === 'check') {
    if (account !== undefined || typeof model !== 'string' || (args.flags.force !== undefined && args.flags.force !== true)) return usageError();
    const found = discoverAccounts({ config: ctx.config, harness, root: ctx.root, env });
    const bin = found.accountTool ? findBinary(BINARIES[found.accountTool], env) : null;
    let r;
    try {
      r = checkAccounts({ config: ctx.config, harness, model, bin, root: ctx.root, env, now, force: args.flags.force === true, run: ctx.quotaRun });
    } catch (e) {
      return { code: 65, data: { harness }, messages: [{ key: 'account.mirror_failed', params: { harness, message: e?.message ?? String(e) } }] };
    }
    const data = { harness, tool: found.tool, supported: r.supported, checked: r.checked };
    if (!r.supported) return { code: 0, data, messages: [{ key: 'account.check_unsupported', params: { harness, tool: found.tool } }] };
    const count = (s) => r.checked.filter((c) => c.status === s).length;
    const messages = [{ key: 'account.check_done', params: { harness, verified: count('verified'), spent: count('spent'), unchecked: count('unchecked') } }];
    for (const c of r.checked.filter((x) => x.status === 'spent')) {
      messages.push({ key: 'account.item_spent', params: { id: c.account, mark: '', until: c.until ? formatLocal(new Date(c.until), personZone(ctx.root)).text : '' } });
    }
    return { code: 0, data, messages };
  }

  if (sub === 'pick') {
    if (account !== undefined) return usageError();
    const only = args.flags.account;
    if (only !== undefined && (typeof only !== 'string' || !only.trim())) return usageError();
    let r;
    try {
      r = pickAccount({ config: ctx.config, harness, model, root: ctx.root, env, now, only: only ?? null });
    } catch (e) {
      return { code: 65, data: { harness }, messages: [{ key: 'account.mirror_failed', params: { harness, message: e?.message ?? String(e) } }] };
    }
    const base = { harness, tool: r.tool, account: r.account, source: r.source, env: r.env, prefix: r.prefix, remaining: r.remaining };
    if (r.code === 64) {
      return { code: 64, data: base, messages: [{ key: 'account.unknown', params: { harness, account: only, ids: r.found.accounts.map((a) => a.id).join(', ') } }] };
    }
    if (r.code === 1) return { code: 1, data: base, messages: [{ key: 'account.no_login', params: { harness, account: only } }] };
    if (r.code === 2) {
      const message = r.noLogin.length
        ? { key: 'account.unavailable', params: { harness, ids: r.noLogin.join(', ') } }
        : r.earliest
        ? { key: 'account.all_spent_until', params: { harness, until: r.earliest } }
        : { key: 'account.all_spent', params: { harness } };
      return { code: 2, data: { ...base, earliest: r.earliest }, messages: [message, ...notes(r.found)] };
    }
    const message = r.prefix
      ? { key: 'account.picked', params: { harness, account: r.account, prefix: r.prefix, remaining: r.remaining } }
      : { key: 'account.picked_default', params: { harness, account: r.account, remaining: r.remaining } };
    return { code: 0, data: base, messages: [message, ...notes(r.found)] };
  }

  // spent
  if (typeof account !== 'string' || !account.trim()) return usageError();
  let until = null;
  if (args.flags.until !== undefined) {
    const ms = typeof args.flags.until === 'string' ? Date.parse(args.flags.until) : NaN;
    if (!Number.isFinite(ms)) return usageError();
    until = iso(ms);
  }
  const found = discoverAccounts({ config: ctx.config, harness, root: ctx.root, env });
  if (!found.accounts.some((a) => a.id === account)) {
    return { code: 64, data: { harness, account }, messages: [{ key: 'account.unknown', params: { harness, account, ids: found.accounts.map((a) => a.id).join(', ') } }] };
  }
  const r = markSpent(ctx.root, { harness, account, model, login: reason === 'login', until, now });
  const data = { harness, account, until, recorded: r.recorded };
  if (!r.recorded) return { code: 1, data, messages: r.warning ? [r.warning] : [] };
  const key = reason === 'login' ? 'answer.account_login' : until ? 'account.marked_until' : 'account.marked';
  const message = { key, params: { harness, account, until, option: modelOption(model) } };
  return { code: 0, data, messages: [message] };
}
