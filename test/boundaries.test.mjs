import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CORE_DIR = join(ROOT, 'skills/baco-sdd/scripts/core');

function walkMjs(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkMjs(p, out);
    else if (e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

test('boundary: scripts/core/ has ZERO imports from ops/ or extensions/', () => {
  const files = walkMjs(CORE_DIR);
  assert.ok(files.length >= 40, `expected core files, got ${files.length}`);
  const violations = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s*\(?['"]([^'"]+)['"]\)?/g)) {
      const spec = m[1];
      if (/(?:^|\/)(?:ops|extensions)(?:\/|$)/.test(spec)) {
        violations.push(`${relative(ROOT, file)} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(violations, [], `core boundary violations:\n${violations.join('\n')}`);
});
