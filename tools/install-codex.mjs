#!/usr/bin/env node
// Use the active account's CODEX_HOME. Never edit config.toml by hand or grant hook trust: the Codex CLI
// registers the plugin, and the person reviews the hooks in /hooks.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { agentMarker, buildCodexPlugin, marketName } from './codex.mjs';
import { isMainModule } from '../skills/baco-sdd/scripts/core/lib/entrypoint.mjs';

const id = 'baco@' + marketName;
const read = file => readFileSync(file, 'utf8');
const cliIn = (env, ...args) => execFileSync('codex', args, {
  cwd: homedir(), env, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024,
});
const cli = (...args) => cliIn(process.env, ...args);
const pendingOf = hooks => hooks.filter(h => !['managed', 'trusted'].includes(h.trustStatus)).length;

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

async function catalog(env = process.env) {
  const server = spawn('codex', ['app-server'], { cwd: homedir(), env, stdio: ['pipe', 'pipe', 'ignore'] });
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

// Only share generated roles between accounts already using the shared plugin cache AND a configuration file
// kept in the shared folder: config.toml or another one, like the file a host keeps for business accounts.
// Each configuration file holds its own plugin entry and hook trust, so `others` names one CODEX_HOME per
// configuration file other than the active one, to register and check there too.
function installationHomes() {
  const shared = join(homedir(), '.codex');
  const active = resolve(process.env.CODEX_HOME || shared);
  const real = path => (existsSync(path) ? realpathSync(path) : null);
  const configOf = path => real(join(path, 'config.toml'));
  const shares = path => {
    const plugins = real(join(path, 'plugins'));
    const config = configOf(path);
    return Boolean(plugins && config && plugins === real(join(shared, 'plugins')) && dirname(config) === real(shared));
  };
  if (active !== shared && !shares(active)) return { home: active, mirrors: [], others: [] };
  const accounts = join(homedir(), '.config', 'ratoeira', 'codex-contas');
  const mirrors = new Set();
  if (active !== shared) mirrors.add(active);
  if (existsSync(accounts)) {
    for (const entry of readdirSync(accounts, { withFileTypes: true })) {
      const path = join(accounts, entry.name);
      if (entry.isDirectory() && shares(path)) mirrors.add(path);
    }
  }
  const others = new Map();
  for (const path of [...mirrors, shared]) {
    const config = configOf(path);
    if (config && config !== configOf(active) && !others.has(config)) others.set(config, path);
  }
  return { home: shared, mirrors, others: [...others.values()] };
}

export async function installCodex() {
  const { home, mirrors, others } = installationHomes();
  const dest = join(home, 'baco-sdd-local');
  const sameRoot = root => resolve(root) === dest || (existsSync(root) && existsSync(dest) && realpathSync(root) === realpathSync(dest));
  const knownIn = env => JSON.parse(cliIn(env, 'plugin', 'marketplace', 'list', '--json')).marketplaces.find(m => m.name === marketName);
  const known = knownIn(process.env);
  if (known && !sameRoot(known.root)) throw new Error('Marketplace de outra origem: ' + known.root);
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
  const elsewhere = [];
  for (const codexHome of others) {
    const env = { ...process.env, CODEX_HOME: codexHome };
    const there = knownIn(env);
    if (there && !sameRoot(there.root)) throw new Error(`Marketplace de outra origem em ${codexHome}: ${there.root}`);
    cliIn(env, 'plugin', 'marketplace', 'add', dest);
    cliIn(env, 'plugin', 'add', id);
    const plugged = JSON.parse(cliIn(env, 'plugin', 'list', '-m', marketName, '--json')).installed.find(p => p.pluginId === id);
    if (!plugged?.enabled || plugged.version !== version) throw new Error('Plugin ausente, desativado ou de versão diferente em ' + codexHome);
    const pending = pendingOf((await catalog(env)).hooks);
    if (pending) elsewhere.push({ codexHome, pending });
  }
  return { version, agents, skills: skills.length, hooks: hooks.length, pending: pendingOf(hooks), elsewhere };
}

if (isMainModule(import.meta.url)) {
  try {
    const r = await installCodex();
    console.log(`Codex ${r.version}, ${r.agents} agentes, ${r.skills} skills, ${r.hooks} registros de ganchos.`);
    if (r.pending) console.error(`Abra /hooks no Codex para revisar ${r.pending} registros pendentes do BACO.`);
    for (const { codexHome, pending } of r.elsewhere) {
      console.error(`Abra /hooks no Codex com CODEX_HOME=${codexHome} para revisar ${pending} registros pendentes do BACO (outro arquivo de configuração das contas).`);
    }
    if (r.pending || r.elsewhere.length) {
      console.error('Depois rode a verificação novamente.');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
