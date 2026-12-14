#!/usr/bin/env node
// Use the active account's CODEX_HOME. Never edit config.toml or grant hook trust.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { agentMarker, buildCodexPlugin, marketName } from './codex.mjs';
import { isMainModule } from '../skills/baco-sdd/scripts/lib/entrypoint.mjs';

const id = 'baco@' + marketName;
const read = file => readFileSync(file, 'utf8');
const cli = (...args) => execFileSync('codex', args, {
  cwd: homedir(), encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024,
});

export function installAgents(dest, dir) {
  const profiles = readdirSync(join(dest, 'agents'));
  mkdirSync(dir, { recursive: true });
  for (const name of profiles) {
    const path = join(dir, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || !read(path).startsWith(agentMarker + '\n'))) {
      throw new Error('Agente existente de outra origem: ' + name);
    }
  }
  for (const name of profiles) {
    const text = read(join(dest, 'agents', name));
    const path = join(dir, name);
    writeFileSync(path, text);
    if (read(path) !== text) throw new Error('Falha ao instalar ' + name);
  }
  return profiles.length;
}

async function catalog() {
  const server = spawn('codex', ['app-server'], { cwd: homedir(), stdio: ['pipe', 'pipe', 'ignore'] });
  const timer = setTimeout(() => server.kill(), 30000);
  const lines = createInterface({ input: server.stdout });
  const responses = lines[Symbol.asyncIterator]();
  server.stdin.on('error', () => server.kill());
  async function request(id, method, params) {
    server.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    for (;;) {
      const { value, done } = await responses.next();
      if (done) throw new Error('Codex encerrou antes de responder a ' + method);
      const response = JSON.parse(value);
      if (response.id !== id) continue;
      if (response.error) throw new Error(response.error.message);
      return response.result;
    }
  }
  try {
    await request(1, 'initialize', { clientInfo: { name: 'baco', version: '1' }, capabilities: { experimentalApi: true } });
    server.stdin.write('{"method":"initialized"}\n');
    const scope = { cwds: [homedir()] };
    const { data: [skills] } = await request(2, 'skills/list', scope);
    const { data: [hooks] } = await request(3, 'hooks/list', scope);
    return { skills: skills.skills.filter(s => s.pluginId === id && s.enabled), hooks: hooks.hooks.filter(h => h.pluginId === id) };
  } finally {
    clearTimeout(timer);
    lines.close();
    server.kill();
  }
}

// Only share generated roles between accounts already using the same config AND plugin cache.
function installationHomes() {
  const shared = join(homedir(), '.codex');
  const active = resolve(process.env.CODEX_HOME || shared);
  const shares = path => ['config.toml', 'plugins'].every(name => {
    const a = join(path, name), b = join(shared, name);
    return existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);
  });
  if (active !== shared && !shares(active)) return { home: active, mirrors: [] };
  const accounts = join(homedir(), '.config', 'ratoeira', 'codex-contas');
  const mirrors = new Set();
  if (active !== shared) mirrors.add(active);
  if (existsSync(accounts)) {
    for (const entry of readdirSync(accounts, { withFileTypes: true })) {
      const path = join(accounts, entry.name);
      if (entry.isDirectory() && shares(path)) mirrors.add(path);
    }
  }
  return { home: shared, mirrors };
}

export async function installCodex() {
  const { home, mirrors } = installationHomes();
  const dest = join(home, 'baco-sdd-local');
  const known = JSON.parse(cli('plugin', 'marketplace', 'list', '--json')).marketplaces.find(m => m.name === marketName);
  if (known && resolve(known.root) !== dest) throw new Error('Marketplace de outra origem: ' + known.root);
  const { plugin, version } = buildCodexPlugin({ dest });
  const agents = installAgents(dest, join(home, 'agents'));
  for (const mirror of mirrors) {
    const path = join(mirror, 'agents');
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (realpathSync(path) === realpathSync(join(home, 'agents'))) continue;
      throw new Error('Pasta de agentes vinculada a outra origem.');
    }
    installAgents(dest, path);
  }
  cli('plugin', 'marketplace', 'add', dest);
  cli('plugin', 'add', id);
  const installed = JSON.parse(cli('plugin', 'list', '-m', marketName, '--json')).installed.find(p => p.pluginId === id);
  if (!installed?.enabled || installed.version !== version) throw new Error('Plugin ausente, desativado ou de versão diferente.');
  const prompt = cli('debug', 'prompt-input', 'BACO');
  for (const file of readdirSync(join(dest, 'agents'))) {
    const name = file.slice(0, -5);
    if (!prompt.includes(name + ': {')) throw new Error('Agente ausente no Codex: ' + name);
  }
  const { skills, hooks } = await catalog();
  for (const name of readdirSync(join(plugin, 'skills'))) {
    if (!skills.some(s => s.name === 'baco:' + name && existsSync(s.path))) throw new Error('Skill indisponível: ' + name);
  }
  const expected = JSON.parse(read(join(plugin, 'hooks/hooks.json'))).hooks;
  for (const [event, groups] of Object.entries(expected)) {
    for (const group of groups) for (const { command } of group.hooks) {
      const suffix = command.split('${PLUGIN_ROOT}')[1];
      const match = hooks.filter(h => h.eventName.toLowerCase() === event.toLowerCase()
        && (h.matcher || '') === (group.matcher || '') && h.command.endsWith(suffix));
      if (match.length !== 1 || !match[0].enabled) throw new Error('Verifique o gancho ' + event + ' ' + suffix);
    }
  }
  return { version, agents, skills: skills.length, hooks: hooks.length,
    pending: hooks.filter(h => !['managed', 'trusted'].includes(h.trustStatus)).length };
}

if (isMainModule(import.meta.url)) {
  try {
    const r = await installCodex();
    console.log(`Codex ${r.version}, ${r.agents} agentes, ${r.skills} skills, ${r.hooks} registros de ganchos.`);
    if (r.pending) {
      console.error(`Abra /hooks no Codex para revisar ${r.pending} registros pendentes do BACO. Depois rode a verificação novamente.`);
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
