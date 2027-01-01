import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDirSync } from './helpers/tmpdir.mjs';
import { buildCodexPlugin } from '../tools/codex.mjs';

const read = (file) => readFileSync(file, 'utf8');
test('Codex marketplace exposes all commands, native roles and host-specific hooks', (t) => {
  const dest = makeTempDirSync('baco codex ', t);
  const { plugin, version } = buildCodexPlugin({ dest });
  const market = JSON.parse(read(join(dest, '.agents/plugins/marketplace.json')));
  assert.equal(join(dest, market.plugins[0].source.path), plugin);
  assert.equal(JSON.parse(read(join(plugin, '.codex-plugin/plugin.json'))).version, version);
  assert.equal(readdirSync(join(plugin, 'skills')).length, 8);
  const execute = read(join(plugin, 'skills/executar/SKILL.md'));
  assert.match(execute, /^name: executar$/m);
  assert.match(execute, /\.\.\/baco-sdd\/references\/stages\/04-execute\.md/);
  assert.doesNotMatch(execute, /CLAUDE_PLUGIN_ROOT|\$ARGUMENTS/);
  assert.equal(readdirSync(join(dest, 'agents')).length, 6);
  assert.match(read(join(dest, 'agents/baco-reviewer.toml')), /roles\/reviewer\.md/);
  assert.match(read(join(dest, 'agents/baco-implementer.toml')), /roles\/implementer\.md/);
  const { hooks } = JSON.parse(read(join(plugin, 'hooks/hooks.json')));
  assert.ok(Object.values(hooks).flat().every(group => group.hooks.every(h => h.statusMessage?.startsWith('BACO - '))));
  const commands = Object.values(hooks).flat().flatMap(g => g.hooks.map(h => h.command));
  assert.equal(new Set(commands).size, 6);
  assert.ok(commands.every(c => c.includes('--host codex')));
  buildCodexPlugin({ dest });
  const other = join(makeTempDirSync('other-', t), 'notes');
  writeFileSync(other, 'mine');
  assert.throws(() => buildCodexPlugin({ dest: join(other, '..') }));
  assert.equal(read(other), 'mine');
});

test('a local install preserves independent agents and refuses conflicting names', async (t) => {
  const { installAgents } = await import('../tools/install-codex.mjs');
  const { dest } = buildCodexPlugin({ dest: makeTempDirSync('baco-', t) });
  const dir = makeTempDirSync('profiles-', t);
  writeFileSync(join(dir, 'team.toml'), 'mine');
  installAgents(dest, dir);
  installAgents(dest, dir);
  assert.equal(read(join(dir, 'team.toml')), 'mine');
  writeFileSync(join(dir, 'baco-reconciler.toml'), 'mine');
  assert.throws(() => installAgents(dest, dir), /baco-reconciler/);
  assert.equal(read(join(dir, 'baco-reconciler.toml')), 'mine');
});

test('Codex upgrades a local plugin and rediscovers its profiles, skills and hooks without granting trust', t => {
  if (spawnSync('codex', ['--version']).error?.code === 'ENOENT') return t.skip('Codex CLI unavailable');
  const home = makeTempDirSync('baco-codex-home-', t);
  const install = fileURLToPath(new URL('../tools/install-codex.mjs', import.meta.url));
  const env = { ...process.env, HOME: home, CODEX_HOME: home };
  const { dest, plugin, version } = buildCodexPlugin({ dest: join(home, 'baco-sdd-local') });
  const manifest = join(plugin, '.codex-plugin/plugin.json');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(read(manifest)), version: '0.0.1' }));
  const cli = (...args) => {
    const result = spawnSync('codex', ['plugin', ...args], { cwd: home, env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
  };
  cli('marketplace', 'add', dest);
  cli('add', 'baco@baco-sdd-local');
  const installed = () => JSON.parse(cli('list', '-m', 'baco-sdd-local', '--json')).installed
    .find(p => p.pluginId === 'baco@baco-sdd-local')?.version;
  assert.equal(installed(), '0.0.1');
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = spawnSync(process.execPath, [install], {
      cwd: home, env, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(result.status, 2, result.error?.message ?? result.stderr);
    assert.equal(installed(), version);
    assert.match(result.stdout, /6 agentes, 8 skills, 9 registros/);
    assert.match(result.stderr, /\/hooks.*9 registros pendentes/);
  }
});

test('account mirrors keep shared configuration links and discover the same agents after switching', t => {
  if (process.platform === 'win32' || spawnSync('codex', ['--version']).error?.code === 'ENOENT') return t.skip();
  const home = makeTempDirSync('baco-account-', t);
  const shared = join(home, '.codex');
  mkdirSync(join(shared, 'plugins'), { recursive: true });
  mkdirSync(join(shared, 'agents'));
  const custom = 'name = "team"\ndescription = "Local team"\ndeveloper_instructions = "Read only"\n';
  writeFileSync(join(shared, 'agents/team.toml'), custom);
  writeFileSync(join(shared, 'config.toml'), '');
  const install = fileURLToPath(new URL('../tools/install-codex.mjs', import.meta.url));
  const accounts = ['account1', 'account2'].map(name => {
    const account = join(home, '.config/ratoeira/codex-contas', name);
    mkdirSync(account, { recursive: true });
    for (const entry of ['config.toml', 'plugins']) symlinkSync(join(shared, entry), join(account, entry));
    return account;
  });
  for (const account of accounts) {
    const result = spawnSync(process.execPath, [install], {
      cwd: home, env: { ...process.env, HOME: home, CODEX_HOME: account }, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(realpathSync(join(account, 'config.toml')), join(shared, 'config.toml'));
    assert.equal(read(join(shared, 'agents/team.toml')), custom);
    for (const dir of accounts) {
      const files = readdirSync(join(dir, 'agents'));
      assert.equal(files.length, 6);
      assert.ok(files.every(f => f.startsWith('baco-')));
    }
  }
});

test('accounts on another shared configuration file share the install, and every configuration is checked', t => {
  if (process.platform === 'win32' || spawnSync('codex', ['--version']).error?.code === 'ENOENT') return t.skip();
  const home = makeTempDirSync('baco-config-family-', t);
  const shared = join(home, '.codex');
  mkdirSync(join(shared, 'plugins'), { recursive: true });
  writeFileSync(join(shared, 'config.toml'), '');
  writeFileSync(join(shared, 'config-business.toml'), '');
  const install = fileURLToPath(new URL('../tools/install-codex.mjs', import.meta.url));
  const account = (name, config) => {
    const dir = join(home, '.config/ratoeira/codex-contas', name);
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(shared, config), join(dir, 'config.toml'));
    symlinkSync(join(shared, 'plugins'), join(dir, 'plugins'));
    return dir;
  };
  const business = account('business', 'config-business.toml');
  const personal = account('personal', 'config.toml');
  const env = codexHome => ({ ...process.env, HOME: home, CODEX_HOME: codexHome });
  const run = codexHome => spawnSync(process.execPath, [install], {
    cwd: home, env: env(codexHome), encoding: 'utf8', timeout: 180000,
  });
  const enabledIn = codexHome => {
    const list = spawnSync('codex', ['plugin', 'list', '-m', 'baco-sdd-local', '--json'], {
      cwd: home, env: env(codexHome), encoding: 'utf8', timeout: 60000,
    });
    return JSON.parse(list.stdout).installed.some(p => p.pluginId === 'baco@baco-sdd-local' && p.enabled);
  };
  for (const [active, other] of [[business, personal], [personal, business]]) {
    const result = run(active);
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stderr, /outra origem/);
    assert.match(result.stderr, /\/hooks.*9 registros pendentes/);
    assert.ok(result.stderr.includes(`CODEX_HOME=${other}`), result.stderr);
    for (const dir of [shared, business, personal]) {
      assert.equal(readdirSync(join(dir, 'agents')).filter(f => f.startsWith('baco-')).length, 6);
    }
    assert.ok(enabledIn(business) && enabledIn(personal));
  }
});
