// A fake `gh` with memory: issues, sub-issue links and one project board (acme/7) in a JSON file, and
// every call in a log. Used through BACO_GH; nothing here reaches GitHub.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDirSync } from './tmpdir.mjs';

const SCRIPT = (stateFile, logFile) => `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
const get = (flag) => args[args.indexOf(flag) + 1];
const say = (value) => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
const die = (text) => { process.stderr.write(text + '\\n'); process.exit(1); };
const call = args[0] === 'api' ? (args[1] === 'graphql' ? 'graphql' : 'api') : args[0] + ' ' + args[1];
// The board's own automation writes the first column of a new card \`automation\` ms after our edit, whether
// or not anybody looks at the card again.
const due = state.reset.filter((r) => r.at && r.at <= Date.now());
if (due.length) {
  for (const r of due) state.cards[r.url].status = 'Backlog';
  state.reset = state.reset.filter((r) => !due.includes(r));
  save();
}
if (state.fail[call]) { if (state.fail[call] > 0) state.fail[call]--; save(); die('HTTP 502: ' + call); }
const base = 'https://github.com/acme/app/issues/';
if (call === 'auth status') process.exit(0);
else if (call === 'repo view') say('acme/app\\n');
else if (call === 'issue list') {
  if (args.includes('--search')) die('the search index lags');
  say(state.issues);
} else if (call === 'issue create') {
  const url = base + (Math.max(100, ...state.issues.map((i) => Number(i.url.split('/').pop()))) + 1);
  state.issues.push({ url, title: get('--title'), body: get('--body') });
  if (state.automation) { state.cards[url] = { status: 'Backlog' }; state.reset.push({ url }); }
  save();
  if (state.killAfterCreate) { state.killAfterCreate = false; save(); process.kill(process.ppid, 'SIGKILL'); process.exit(1); }
  say(url + '\\n');
} else if (call === 'api' && args[1].endsWith('/sub_issues')) {
  const id = Number(get('-F').split('=')[1]) - 1000;
  if (state.subIssues.includes(id)) die('gh: Issue may not contain duplicate sub-issues (HTTP 422)');
  state.subIssues.push(id);
  save();
} else if (call === 'api') {
  say(String(1000 + Number(args[1].split('/').pop())) + '\\n');
} else if (call === 'project item-edit') {
  const card = state.cards[get('--url')];
  if (!card) die('no project item found for ' + get('--url'));
  if (card.archived) die('The item is archived and cannot be updated');
  card.status = get('--value');
  const reset = state.reset.find((r) => r.url === get('--url'));
  if (reset) reset.at ??= Date.now() + state.automation;
  save();
} else if (call === 'project item-add') {
  state.cards[get('--url')] = { status: state.cards[get('--url')]?.status ?? 'Backlog' };
  save();
} else if (call === 'project item-list') {
  const items = Object.entries(state.cards).filter(([, c]) => !c.archived).map(([url, c]) => ({ content: { url }, status: c.status }));
  say({ items, totalCount: items.length });
} else if (call === 'graphql') {
  const url = base + args.find((a) => a.startsWith('number=')).split('=')[1];
  const card = state.cards[url];
  const nodes = card ? [{ isArchived: Boolean(card.archived), project: { number: 7, owner: { login: 'acme' } }, fieldValueByName: { name: card.status } }] : [];
  say({ data: { repository: { issue: { projectItems: { nodes } } } } });
} else die('unexpected call: ' + args.join(' '));
`;

const WRITES = new Set(['issue create', 'project item-add', 'project item-edit', 'project item-create']);
export const isWrite = (args) => WRITES.has(`${args[0]} ${args[1]}`) || (args[0] === 'api' && args.includes('POST'));

// `automation`: ms the board's own automation takes to act on a new card (0: there is none).
export function fakeGh(t, { issues = [], cards = {}, automation = 0 } = {}) {
  const dir = makeTempDirSync('baco-fake-gh-', t);
  const stateFile = join(dir, 'state.json');
  const logFile = join(dir, 'calls.log');
  const bin = join(dir, 'gh');
  writeFileSync(stateFile, JSON.stringify({ issues, cards, automation, reset: [], subIssues: [], fail: {}, killAfterCreate: false }));
  writeFileSync(bin, SCRIPT(stateFile, logFile));
  chmodSync(bin, 0o755);
  const state = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  return {
    bin,
    state,
    set: (change) => writeFileSync(stateFile, JSON.stringify({ ...state(), ...change })),
    calls: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    writes() { return this.calls().filter(isWrite); },
    clear: () => writeFileSync(logFile, ''),
  };
}
