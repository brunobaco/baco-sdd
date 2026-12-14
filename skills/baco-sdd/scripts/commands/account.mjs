import { t } from '../lib/messages.mjs';
import { discoverAccounts, markSpent, pickAccount, spentFor, spentEnds, modelOption } from '../lib/accounts.mjs';

export const needsRepo = true;
export const usage = 'baco account list <harness> | baco account pick <harness> [--account <conta>] | baco account spent <harness> <conta> [--until <data ISO>] [--reason quota|login] [--model <modelo>] [--json] [--cwd <dir>]';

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

function list(found, spent, lang) {
  const accounts = found.accounts.map((a) => {
    const mark = spent[a.id];
    const state = !a.login || mark?.login ? 'sem login' : mark ? 'sem cota' : 'livre';
    return { id: a.id, default: a.default, state, until: mark ? iso(spentEnds(mark)) : null, folder: a.folder };
  });
  const messages = [{ key: 'account.list', params: { harness: found.harness, tool: found.tool, source: found.source, n: accounts.length } }];
  for (const a of accounts) {
    const key = a.state === 'livre' ? 'account.item_free' : a.state === 'sem login' ? 'account.item_no_login' : 'account.item_spent';
    messages.push({ key, params: { id: a.id, mark: a.default ? t(lang, 'account.default_mark') : '', until: a.until ?? '' } });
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
  if (!['list', 'pick', 'spent'].includes(sub) || typeof harness !== 'string' || !NAME.test(harness) || extra.length) return usageError();
  const now = ctx.now ? ctx.now() : new Date();
  const env = ctx.env ?? process.env;
  const { model, reason } = args.flags;
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) return usageError();
  if (reason !== undefined && (sub !== 'spent' || !['login', 'quota'].includes(reason))) return usageError();

  if (sub === 'list') {
    if (account !== undefined) return usageError();
    const found = discoverAccounts({ config: ctx.config, harness, root: ctx.root, env });
    return list(found, spentFor(ctx.root, { harness, model, now }), ctx.lang);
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
