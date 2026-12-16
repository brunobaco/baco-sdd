import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';

// `baco verify-guards`: BACO's hook rules proven by direct calls with fixed cases, per host.

const capture = () => {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
};
const run = async (args) => {
  const c = capture();
  const code = await main(['verify-guards', ...args], c.io);
  return { code, ...c.out };
};
const scratches = () => readdirSync(tmpdir()).filter((n) => n.startsWith('baco-verify-'));

test('verify-guards: every fixed case ends as expected, in the three hosts, and exits 0', async () => {
  const before = scratches();
  const r = await run(['--json']);
  assert.equal(r.code, 0, r.stdout);
  const data = JSON.parse(r.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.mismatches, 0);
  const find = (host, id) => data.cases.find((c) => c.host === host && c.case === id);
  // Administrator command: only Claude Code's autonomy guard has the rule, and only outside Bypass.
  assert.equal(find('claude', 'sudo_autonomous').result, 'refused');
  assert.equal(find('claude', 'sudo_bypass').result, 'allowed');
  assert.equal(find('codex', 'sudo_autonomous'), undefined);
  for (const host of ['claude', 'codex', 'antigravity']) {
    assert.equal(find(host, 'chained_ai').result, 'refused', host);
    assert.equal(find(host, 'alone_ai').result, 'allowed', host);
    assert.equal(find(host, 'harmless').result, 'allowed', host);
    assert.equal(find(host, 'edit_protected').result, 'refused', host);
    assert.equal(find(host, 'edit_feature').result, 'allowed', host);
  }
  for (const host of ['claude', 'codex']) {
    assert.equal(find(host, 'sub_write_outside').result, 'refused', host);
    assert.equal(find(host, 'sub_write_inside').result, 'allowed', host);
  }
  assert.equal(find('codex', 'patch_outside').result, 'refused');
  assert.equal(find('antigravity', 'task_write_outside').result, 'refused');
  assert.equal(find('antigravity', 'task_write_inside').result, 'allowed');
  assert.equal(find('antigravity', 'task_control').result, 'refused');
  assert.deepEqual(scratches().filter((n) => !before.includes(n)), [], 'the scratch project is removed');
});

test('verify-guards: the human output has one line per case with host, case, expected and result, in pt-BR without dashes', async () => {
  const r = await run([]);
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /claude \| sudo em execução autônoma fora do Bypass \| esperado: recusado pelo BACO \| resultado: recusado pelo BACO \| ok/);
  assert.match(r.stdout, /esperado: permitido \| resultado: permitido/);
  assert.match(r.stdout, /todos como esperado/);
  assert.doesNotMatch(r.stdout, /[—–]/);
});

test('verify-guards: takes no path or command, so a stray argument is a usage error and nothing runs', async () => {
  const r = await run(['/etc/passwd']);
  assert.equal(r.code, 64);
  assert.match(r.stderr, /casos são fixos/);
});
