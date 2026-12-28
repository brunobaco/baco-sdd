import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SKILL_ROOT, listFiles, read } from './helpers/content.mjs';

const REPO = join(SKILL_ROOT, '..', '..');

const RETIRED_PATTERNS = [
  /\bsimplifier\b/i,
  /\blocator\b/i,
  /\bpublisher\b/i,
  /\bwriter\.md\b/i,
  /\bconfigure-questions/i,
  /\bopencode\b/i,
  /\bgrok\b/i,
  /--mode\s+pacote\b/i,
  /--mode\s+repositorio\b/i,
  /\bmode:\s*completo\b/i,
];

test('v2 docs budget: SKILL.md <= 14 KB, references/ < 120 KB, scripts/README.md <= 18 KB', () => {
  const skillBytes = statSync(join(SKILL_ROOT, 'SKILL.md')).size;
  assert.ok(skillBytes <= 14_000, `SKILL.md is ${skillBytes} bytes (> 14000)`);

  const refFiles = listFiles(join(SKILL_ROOT, 'references'), '.md');
  assert.ok(refFiles.length >= 10, 'references files must exist');
  const refBytes = refFiles.reduce((sum, f) => sum + statSync(f).size, 0);
  assert.ok(refBytes < 120_000, `references/ total is ${refBytes} bytes (>= 120000)`);

  const readmeBytes = statSync(join(SKILL_ROOT, 'scripts', 'README.md')).size;
  assert.ok(readmeBytes <= 18_000, `scripts/README.md is ${readmeBytes} bytes (> 18000)`);
});

test('v2 surface has exactly 6 agents and 7 commands', () => {
  const agents = readdirSync(join(REPO, 'agents')).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(agents, [
    'architect.md',
    'implementer.md',
    'planner.md',
    'reconciler.md',
    'reviewer.md',
    'spec-reviewer.md',
  ]);
  const commands = readdirSync(join(REPO, 'commands')).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(commands, [
    'arquitetura.md',
    'entregar.md',
    'executar.md',
    'iniciar.md',
    'plano.md',
    'spec.md',
    'status.md',
  ]);
});

test('v2 docs, agents and commands contain zero references to retired agents, files or modes', () => {
  const files = [
    join(SKILL_ROOT, 'SKILL.md'),
    ...listFiles(join(SKILL_ROOT, 'references'), '.md'),
    ...listFiles(join(REPO, 'agents'), '.md'),
    ...listFiles(join(REPO, 'commands'), '.md'),
  ];
  for (const f of files) {
    const text = read(f);
    for (const re of RETIRED_PATTERNS) {
      assert.doesNotMatch(text, re, `${relative(REPO, f)} matched retired pattern ${re}`);
    }
  }
});
