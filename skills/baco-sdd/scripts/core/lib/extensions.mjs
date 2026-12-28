// Optional extension/ops adapter helpers for core commands.
// Core NEVER statically imports from ops/ or extensions/. Callers (like baco.mjs)
// may attach `ctx.adapters = { board, cost, ops }` at runtime; when absent or disabled
// by config, core degrades cleanly with zero errors.

export function isExtensionEnabled(config, name) {
  const ext = config?.extensions?.[name];
  if (ext === false) return false;
  if (ext && typeof ext === 'object' && ext.enabled === false) return false;
  if (name === 'board') {
    if (ext && typeof ext === 'object' && ext.enabled === true) return true;
    // v1 backward compatibility: github.project + tracker includes github (or explicit call to `baco board`)
    if (ext === undefined) return true;
    return Boolean(config?.github?.project && Array.isArray(config?.tracker) && config.tracker.includes('github'));
  }
  return true;
}

export function getAdapter(ctx, name) {
  if (!ctx?.adapters?.[name]) return null;
  if ((name === 'board' || name === 'cost') && !isExtensionEnabled(ctx.config, name)) return null;
  return ctx.adapters[name];
}
