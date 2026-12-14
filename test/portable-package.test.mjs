import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../tools/verify-portable.mjs', import.meta.url));
const hasUnzip = () => spawnSync('unzip', ['-v']).status === 0;

test('the temporary skill zip works offline in the three skill-only layouts', { skip: !hasUnzip() && 'unzip not installed' }, () => {
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.error ?? result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    'Claude Code (.claude/skills): OK',
    'Antigravity (.agents/skills): OK',
    'Codex (.agents/skills): OK',
  ]);
});
