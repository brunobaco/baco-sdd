#!/usr/bin/env node
// The detached process `baco harness-run start` leaves behind for one call to another AI tool. It
// reads the run's state file, starts the tool with the exact program, arguments, folder and extra
// environment written there (no shell: the prompt is one argument, never parsed), sends the tool's
// output to the files named there, waits for it to end and writes the exit file that
// `baco harness-run wait` looks for. Input is closed (`ignore`), so the tool never waits for typing.
// It never decides anything: reading the answer is `wait`'s job.
import { closeSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

let written = false;
function writeExit(file, data) {
  if (written) return;
  written = true;
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ ...data, at: new Date().toISOString() })}\n`);
  renameSync(tmp, file);
}

const stateFile = process.argv[2];
let launch;
try {
  launch = JSON.parse(readFileSync(stateFile, 'utf8')).launch;
} catch {
  process.exit(65);
}

const out = openSync(launch.stdout, 'w');
const err = launch.stderr === launch.stdout ? out : openSync(launch.stderr, 'w');
let child;
try {
  child = spawn(launch.bin, launch.argv, {
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env },
    stdio: ['ignore', out, err],
  });
} catch (e) {
  writeExit(launch.exit, { code: null, signal: null, error: e?.message ?? String(e) });
  process.exit(0);
}
child.on('error', (e) => writeExit(launch.exit, { code: null, signal: null, error: e?.message ?? String(e) }));
child.on('close', (code, signal) => {
  try { closeSync(out); } catch { /* already closed */ }
  if (err !== out) try { closeSync(err); } catch { /* already closed */ }
  writeExit(launch.exit, { code, signal });
});
