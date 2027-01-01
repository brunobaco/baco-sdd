import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function json(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}
const active = settings => settings.disableAllHooks !== true && settings.hooks?.PreToolUse?.some(group =>
  group.hooks?.some(h => !String(h.command).includes('baco-sdd')));

export function externalHooks(root, home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')) {
  const config = [join(home, 'settings.json'), ...['settings.json', 'settings.local.json'].map(f => join(root, '.claude', f))].map(json);
  if (config.some(active)) return true;
  const enabled = Object.assign({}, ...config.map(s => s.enabledPlugins));
  const plugins = join(home, 'plugins');
  const installed = json(join(plugins, 'installed_plugins.json')).plugins ?? {};
  for (const [key, entries] of Object.entries(installed)) {
    if (!enabled[key] || key.startsWith('baco@')) continue;
    if (entries.some(e => e.installPath && active(json(join(e.installPath, 'hooks', 'hooks.json'))))) return true;
  }
  const synced = join(plugins, 'synced');
  try {
    for (const name of readdirSync(synced)) {
      const dir = join(synced, name);
      for (const p of Object.values(json(join(dir, 'manifest.json')).plugins ?? {})) {
        if (p.installationPreference !== 'required' && !enabled[p.name + '@synced']) continue;
        if (readdirSync(dir).some(f => f.startsWith(p.name + '~') && active(json(join(dir, f, 'hooks', 'hooks.json'))))) return true;
      }
    }
  } catch { /* optional managed directory */ }
  return false;
}
