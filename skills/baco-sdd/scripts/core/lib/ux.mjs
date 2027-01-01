import { readFileSync } from 'node:fs';
import { join, basename } from 'node:path';

export function uxIssues(plan, ctx) {
  if (!plan || ctx.config.ux?.mode === 'off') return [];
  const ids = new Set();
  const missing = [];
  for (const task of plan.tasks ?? []) {
    if (task.visual === false) continue;
    const screens = [].concat(task.screens ?? []);
    if ((task.visual || task.part === 'frontend') && !screens.length) missing.push(task.id);
    for (const id of screens) ids.add(id);
  }
  const valid = value => {
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && (url.pathname !== '/' || !!url.hash || !!url.search);
    } catch { return false; }
  };
  for (const id of ids) {
    const item = plan.screens?.find(s => s.id === id);
    if (!item?.sheet || basename(item.sheet) !== item.sheet || ![item.prototype, item.desktop, item.mobile].every(valid)
        || new Set([item.prototype, item.desktop, item.mobile]).size !== 3 || (item.existing && !valid(item.live))) {
      missing.push(id);
      continue;
    }
    let sheet = '';
    try { sheet = readFileSync(join(ctx.root, ctx.config.ux?.dir ?? 'docs/ux', item.sheet), 'utf8'); } catch { /* missing */ }
    if (!sheet.includes(id) || !plan.specs.some(s => sheet.includes(s.path + '@' + s.version))) missing.push(id);
  }
  return missing.length ? [{ key: 'summary.ux', params: { ids: missing.join(', ') } }] : [];
}
