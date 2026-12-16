#!/usr/bin/env node
// Updates every BACO installation of this machine to the version of this checkout, in one step, so
// no tool is left behind after a release:
// - Claude Code: `claude plugin marketplace update baco-sdd` and `claude plugin update baco@baco-sdd`.
// - Antigravity: regenerates the plugin with tools/antigravity.mjs and validates it.
// - Codex: generated marketplace, native TOML agents and app-server discovery.
// A tool whose CLI is not on this machine is skipped and named. At the end, the version each tool
// reports is compared with package.json; any mismatch or failure ends with exit 1.
//
//   node tools/install-local.mjs     (or: npm run install-local)

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const want = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
const problems = [];

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};
const has = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
const step = (label, cmd, args) => {
  const r = run(cmd, args);
  console.log(`${r.ok ? 'ok' : 'FALHOU'}: ${label}`);
  if (!r.ok) { problems.push(label); console.log(r.out.split('\n').slice(-5).join('\n')); }
  return r;
};

// Claude Code
if (has('claude')) {
  step('Claude Code: marketplace baco-sdd', 'claude', ['plugin', 'marketplace', 'update', 'baco-sdd']);
  step('Claude Code: plugin baco@baco-sdd', 'claude', ['plugin', 'update', 'baco@baco-sdd']);
  const list = run('claude', ['plugin', 'list']).out;
  const got = list.match(/baco@baco-sdd\s*\n\s*Version:\s*([0-9.]+)/)?.[1] ?? '?';
  console.log(`Claude Code: versão instalada ${got}`);
  if (got !== want) problems.push(`Claude Code em ${got}, esperado ${want}`);
} else console.log('pulado: Claude Code (comando claude não encontrado)');

// Antigravity (the CLI is `agy`, installed on some machines as `antigravity`)
const agy = ['agy', 'antigravity'].find(has);
if (agy) {
  const dest = join(homedir(), '.gemini', 'config', 'plugins', 'baco');
  step('Antigravity: gerar o plugin', process.execPath, [join(repo, 'tools', 'antigravity.mjs'), '--dest', dest]);
  step('Antigravity: validar o plugin', agy, ['plugin', 'validate', dest]);
  let got = '?';
  try { got = JSON.parse(readFileSync(join(dest, 'plugin.json'), 'utf8')).version ?? '?'; } catch { /* missing */ }
  console.log(`Antigravity: versão instalada ${got}`);
  if (got !== want) problems.push(`Antigravity em ${got}, esperado ${want}`);
} else console.log('pulado: Antigravity (comando agy ou antigravity não encontrado)');

if (has('codex')) {
  const result = step('Codex: instalar e verificar o plugin e os agentes', process.execPath, [join(repo, 'tools/install-codex.mjs')]);
  if (result.ok) {
    console.log(result.out);
    if (!result.out.includes('Codex ' + want + ',')) problems.push('Codex: versão esperada ' + want);
  }
} else console.log('pulado: Codex (comando codex não encontrado)');

if (problems.length) {
  console.log(`\nFalta resolver: ${problems.join('; ')}`);
  process.exit(1);
}
console.log(`\nTudo em ${want}. Abra uma conversa nova em cada ferramenta para carregar a versão.`);
