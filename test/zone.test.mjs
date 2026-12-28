import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { zoneLine, zoneMissing } from '../skills/baco-sdd/scripts/core/lib/events.mjs';
import { makeRepo } from './helpers/tmprepo.mjs';

// The person's zone must never be a guess in silence: when `TZ` is missing from `.baco/local.env`
// and the process runs in UTC (a server), the commands that print times warn once, and the files
// that hold times (linha-do-tempo.md, custo.md) say which zone they used. Fictitious data only.

const savedTZ = process.env.TZ;
after(() => { if (savedTZ === undefined) delete process.env.TZ; else process.env.TZ = savedTZ; });

const ENT = 'docs/entregas/ENT-001-a';
const call = async (dir, ...argv) => {
  const out = { stdout: '', stderr: '' };
  const code = await main([...argv, '--cwd', dir], { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } });
  return { code, ...out };
};

async function repo(localEnv) {
  const dir = await makeRepo({
    '.baco/config.yaml': 'branches:\n  main: main\n  integration: develop\n',
    [`${ENT}/plano.md`]: '# Plano\n',
    [`${ENT}/progresso.md`]: '# Progresso\n',
    '.gitignore': '.baco/logs/\n.baco/local.env\n',
  });
  mkdirSync(join(dir, '.baco', 'logs'), { recursive: true });
  const ev = (hhmm, kind, detail = {}) => JSON.stringify({ at: `2026-03-10T${hhmm}:00.000Z`, local: '', kind, task: null, code: 0, detail, ent: 'ENT-001' });
  writeFileSync(join(dir, '.baco', 'logs', 'eventos-ENT-001.jsonl'), [ev('10:00', 'approve-plan', { replace: false }), ev('12:10', 'merge-check', { target: 'develop', ok: true, merged: true })].join('\n') + '\n');
  if (localEnv !== undefined) writeFileSync(join(dir, '.baco', 'local.env'), localEnv);
  return dir;
}

test('zoneMissing: only with no TZ in local.env and a process in UTC', async () => {
  const dir = await repo();
  process.env.TZ = 'UTC';
  assert.equal(zoneMissing(dir), true);
  process.env.TZ = 'Etc/UTC';
  assert.equal(zoneMissing(dir), true);
  process.env.TZ = 'America/Sao_Paulo';
  assert.equal(zoneMissing(dir), false, 'a process zone that is not UTC is a real zone');
  const withTz = await repo('TZ=America/Sao_Paulo\n');
  process.env.TZ = 'UTC';
  assert.equal(zoneMissing(withTz), false);
  const bad = await repo('TZ=Nowhere/Nada\n');
  assert.equal(zoneMissing(bad), true, 'an invalid TZ counts as missing');
});

test('zoneLine: names the zone used, in pt-BR and en', async () => {
  const when = new Date('2026-03-10T12:00:00Z');
  process.env.TZ = 'UTC';
  const none = await repo();
  assert.equal(zoneLine(none, 'pt-BR', when), 'Horários em UTC: grave TZ em .baco/local.env.');
  assert.equal(zoneLine(none, 'en', when), 'Times in UTC: write TZ in .baco/local.env.');
  const sp = await repo('TZ=America/Sao_Paulo\n');
  assert.equal(zoneLine(sp, 'pt-BR', when), 'Horários em UTC-03:00 (America/Sao_Paulo).');
  assert.equal(zoneLine(sp, 'en', when), 'Times in UTC-03:00 (America/Sao_Paulo).');
  process.env.TZ = 'Asia/Tokyo';
  assert.equal(zoneLine(none, 'pt-BR', when), 'Horários em UTC+09:00 (Asia/Tokyo), fuso do processo.');
});

test('progress warns once when TZ is missing and the process is UTC, and stays quiet otherwise', async () => {
  process.env.TZ = 'UTC';
  const none = await repo();
  const r = await call(none, 'progress', 'ENT-001');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.match(/TZ=/g)?.length, 1, 'one warning');
  assert.match(r.stdout, /\.baco\/local\.env/);
  const sp = await repo('TZ=America/Sao_Paulo\n');
  assert.doesNotMatch((await call(sp, 'progress', 'ENT-001')).stdout, /local\.env/);
  process.env.TZ = 'America/Sao_Paulo';
  assert.doesNotMatch((await call(none, 'progress', 'ENT-001')).stdout, /local\.env/);
});

test('cost timeline: warns, and linha-do-tempo.md says the zone it used', async () => {
  process.env.TZ = 'UTC';
  const none = await repo();
  const r = await call(none, 'cost', 'timeline', 'ENT-001', '--write');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Grave TZ=/);
  const md = readFileSync(join(none, ENT, 'linha-do-tempo.md'), 'utf8');
  assert.match(md, /^Horários em UTC: grave TZ em \.baco\/local\.env\.$/m);
  const sp = await repo('TZ=America/Sao_Paulo\n');
  const r2 = await call(sp, 'cost', 'timeline', 'ENT-001', '--write');
  assert.doesNotMatch(r2.stdout, /Grave TZ=/);
  const md2 = readFileSync(join(sp, ENT, 'linha-do-tempo.md'), 'utf8');
  assert.match(md2, /^Horários em UTC-03:00 \(America\/Sao_Paulo\)\.$/m);
  assert.match(md2, /\| 2026-03-10 07:00 \|/, 'times are shown in the zone named');
});

test('cost add and measure: custo.md carries one zone line, replaced when the zone changes', async () => {
  process.env.TZ = 'UTC';
  const none = await repo();
  const add = () => call(none, 'cost', 'add', 'ENT-001', '--phase', '6', '--agent', 'implementer', '--model', 'm', '--effort', 'medio', '--note', 'T-001');
  assert.equal((await add()).code, 0);
  assert.equal((await add()).code, 0);
  const file = join(none, ENT, 'custo.md');
  assert.ok(existsSync(file));
  let md = readFileSync(file, 'utf8');
  assert.equal(md.match(/^Horários em /gm).length, 1, 'never duplicated');
  assert.match(md, /^Horários em UTC: grave TZ em \.baco\/local\.env\.$/m);
  writeFileSync(join(none, '.baco', 'local.env'), 'TZ=America/Sao_Paulo\n');
  assert.equal((await add()).code, 0);
  md = readFileSync(file, 'utf8');
  assert.equal(md.match(/^Horários em /gm).length, 1);
  assert.match(md, /^Horários em UTC-03:00 \(America\/Sao_Paulo\)\.$/m);
  assert.equal(md.split('\n').filter((l) => /^\| .* \| 6 \| implementer /.test(l)).length, 3, 'the three rows stay');
});
