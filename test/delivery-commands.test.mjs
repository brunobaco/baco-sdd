import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';
import { git, revParse } from '../skills/baco-sdd/scripts/core/lib/git.mjs';
import { makeRepo, commit } from './helpers/tmprepo.mjs';
import { trackTempDir } from './helpers/tmpdir.mjs';

const dir = 'docs/entregas/ENT-001-x';
const rev = dir + '/revisao';
const tasks = dir + '/tarefas';
const report = rev + '/T-001-revisao-01.md';
const approved = 'Veredito: aprovado\n';
const read = (root, file) => readFileSync(join(root, file), 'utf8');
function write(root, file, body) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body);
}

async function cli(root, ...args) {
  let out = '', err = '';
  const code = await main([...args, '--cwd', root, '--json'], {
    stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } },
  });
  return { code, data: out ? JSON.parse(out) : {}, err };
}

async function project(t, config = 'review:\n  mode: enxuto\n') {
  const root = await makeRepo({ '.gitignore': '.worktrees/\n.baco/state/\n.baco/logs/\n.baco/junit/\n', '.baco/config.yaml': config, 'a.js': 'initial' }, t);
  git(['switch', '-q', '-c', 'baco/ENT-001'], root);
  commit(root, {
    [dir + '/plano.md']: '**Specs:** docs/specs/spec-a.md@1, docs/specs/spec-b.md@1\n**Base:** ' + revParse('HEAD', root) + '\n**Revisão externa:** PR por agente\n' +
      '| Papel | Nível | Harness | Modelo e esforço |\n|---|---|---|---|\n| revisor final | forte | claude-code | modelo-a, alto |\n| revisor do PR | forte | codex | modelo-b, medium |\n',
    'docs/specs/spec-a.md': '- **CA-001 | A:** a\n', 'docs/specs/spec-b.md': '- **CA-002 | B:** b\n',
    'docs/qa/cenarios-qa-spec-a.md': '', 'docs/qa/cenarios-qa-spec-b.md': '',
  }, 'plan');
  return root;
}

async function task(t, fail = false) {
  const root = await project(t, 'tests:\n  unit: exit 7\n  e2e: exit 8\ntests_quick:\n  unit: "mkdir -p .baco/junit && cp result.xml .baco/junit/u.xml' + (fail ? ' && exit 1' : '') + '"\n');
  const wt = join(root, '.worktrees', 'task');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', wt], root);
  commit(wt, { 'a.js': 'task', 'result.xml': '<testsuite><testcase name="sum">' + (fail ? '<failure message="bad"/>' : '') + '</testcase></testsuite>' }, 'code');
  write(wt, report, approved);
  // A review takes longer than a second; a report in the code commit's second is refused.
  const time = Number(git(['log', '-1', '--format=%ct'], wt)) + 1;
  utimesSync(join(wt, report), time, time);
  return { root, wt, close: () => cli(root, 'task-close', 'T-001', '--ent', 'ENT-001') };
}

test('task-close commits only the review, creates a merge commit, cleans stubs, runs quick layers and logs', async t => {
  const { root, wt, close } = await task(t);
  write(wt, '.bashrc', '');
  const r = await close();
  assert.equal(r.code, 0, r.err);
  assert.equal(git(['diff', '--name-only', 'HEAD^2^', 'HEAD^2'], root), report);
  assert.match(git(['log', '-1', '--format=%s'], root), /Merge branch 'baco\/ENT-001-T-001'/);
  assert.equal(existsSync(wt), false);
  assert.deepEqual(r.data.runs.map(x => [x.layer, x.quick]), [['unit', true]]);
  assert.match(read(root, '.baco/logs/eventos-ENT-001.jsonl'), /task-close/);
});

test('task-close refuses an uncommitted approval older than the task code before committing it', async t => {
  const { root, wt, close } = await task(t);
  const head = revParse('HEAD', root), tip = revParse('HEAD', wt);
  const time = Number(git(['log', '-1', '--format=%ct'], wt));
  utimesSync(join(wt, report), time - 1, time - 1);
  assert.equal((await close()).code, 4);
  assert.equal(revParse('HEAD', root), head);
  assert.equal(revParse('HEAD', wt), tip);
  // Same second as the code commit: the order is unknown, so it is refused.
  utimesSync(join(wt, report), time + 0.5, time + 0.5);
  assert.equal((await close()).code, 4);
  utimesSync(join(wt, report), time + 1, time + 1);
  assert.equal((await close()).code, 0);
});

test('task-close accepts an approval whose only finding is a sugestão with a material impact label', async t => {
  const { wt, close } = await task(t);
  const time = Number(git(['log', '-1', '--format=%ct'], wt)) + 1;
  write(wt, report, approved + '## Achados\n- [sugestão] [impacto: risco] a.js:1 - o nome da função poderia ser mais claro\n');
  utimesSync(join(wt, report), time, time);
  const r = await close();
  assert.equal(r.code, 0, r.err);
});

test('task-close refuses an uncommitted task file and does not touch the main checkout on another branch', async t => {
  const { root, wt, close } = await task(t);
  const tip = revParse('HEAD', wt);
  git(['switch', 'main'], root);
  assert.equal((await close()).code, 65);
  git(['switch', 'baco/ENT-001'], root);
  write(wt, 'new.js', 'uncommitted');
  assert.equal((await close()).code, 5);
  assert.equal(revParse('HEAD', wt), tip);
});

test('task-close rejects the latest non-approval, dirty code and committed Codex rules before merging', async t => {
  const { root, wt, close } = await task(t);
  const head = revParse('HEAD', root);
  const last = rev + '/T-001-revisao-100.md';
  write(wt, last, 'Veredito: ajustes\n## Achados\n- [crítico] falha\n');
  assert.equal((await close()).code, 4);
  commit(wt, { [last]: approved }, 'review');
  write(wt, 'other file', 'changes');
  git(['add', 'other file'], wt);
  assert.equal((await close()).code, 5);
  commit(wt, { '.codex/rules/baco.rules': 'task' }, 'rules');
  assert.equal((await close()).code, 6);
  assert.equal(revParse('HEAD', root), head);
  assert.ok(existsSync(wt));
});

test('task-close refuses stale approvals and a dirty main checkout, accepts a committed current review', async t => {
  const { root, wt, close } = await task(t);
  commit(wt, {}, 'review');
  commit(wt, { 'b.js': 'later' }, 'later code');
  assert.equal((await close()).code, 4);
  commit(wt, { [rev + '/T-001-revisao-02.md']: approved }, 'review again');
  write(root, 'unrelated.js', 'outside');
  assert.equal((await close()).code, 5);
  commit(root, {}, 'other task');
  assert.equal((await close()).code, 0);
});

// Runs fn with git commits dated `seconds` (work done in the task folder after its review was written).
function dated(seconds, fn) {
  const saved = { GIT_AUTHOR_DATE: process.env.GIT_AUTHOR_DATE, GIT_COMMITTER_DATE: process.env.GIT_COMMITTER_DATE };
  process.env.GIT_AUTHOR_DATE = process.env.GIT_COMMITTER_DATE = `@${seconds} +0000`;
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
const afterReview = wt => Number(git(['log', '-1', '--format=%ct'], wt)) + 60;
const bring = (wt, s, ref = 'baco/ENT-001') => dated(s, () => git(['merge', '--no-ff', '--no-edit', ref], wt));

test('task-close keeps an approval when the task folder only brought in the delivery branch after the review', async t => {
  // Report not yet committed: two merges of the delivery branch, which moves on again before the close.
  const first = await task(t);
  const s = afterReview(first.wt);
  commit(first.root, { 'b.js': 'from INT-01' }, 'INT-01');
  bring(first.wt, s);
  commit(first.root, { 'c.js': 'from INT-02' }, 'INT-02');
  bring(first.wt, s + 1);
  commit(first.root, { 'd.js': 'from T-002' }, 'T-002');
  const r = await first.close();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(['a.js', 'b.js', 'c.js', 'd.js'].map(f => read(first.root, f)), ['task', 'from INT-01', 'from INT-02', 'from T-002']);
  // Report committed before the merge.
  const second = await task(t);
  commit(second.wt, {}, 'review');
  commit(second.root, { 'b.js': 'from INT-01' }, 'INT-01');
  bring(second.wt, afterReview(second.wt));
  assert.equal((await second.close()).code, 0);
});

test('task-close refuses an approval when the task changed after the review, even inside a merge of the delivery branch', async t => {
  // Own change, then the delivery branch (report committed).
  const own = await task(t);
  commit(own.wt, {}, 'review');
  const s = afterReview(own.wt);
  dated(s, () => commit(own.wt, { 'a.js': 'changed after the review' }, 'more'));
  commit(own.root, { 'b.js': 'from INT-01' }, 'INT-01');
  bring(own.wt, s + 1);
  assert.equal((await own.close()).code, 4);
  // A change slipped into the merge commit (report not committed).
  const evil = await task(t);
  commit(evil.root, { 'b.js': 'from INT-01' }, 'INT-01');
  git(['merge', '--no-ff', '--no-commit', 'baco/ENT-001'], evil.wt);
  write(evil.wt, 'a.js', 'changed in the merge');
  dated(afterReview(evil.wt), () => git(['commit', '-q', '--no-edit', '-a'], evil.wt));
  assert.equal((await evil.close()).code, 4);
  // A conflict resolved by hand, even when it keeps the task's side.
  const conflict = await task(t);
  commit(conflict.root, { 'a.js': 'delivery' }, 'INT-01');
  assert.throws(() => git(['merge', '--no-ff', '--no-edit', 'baco/ENT-001'], conflict.wt));
  write(conflict.wt, 'a.js', 'task');
  git(['add', 'a.js'], conflict.wt);
  dated(afterReview(conflict.wt), () => git(['commit', '-q', '--no-edit'], conflict.wt));
  assert.equal((await conflict.close()).code, 4);
});

test('task-close refuses an approval after a merge of another branch or a rebase on the delivery branch', async t => {
  const other = await task(t);
  git(['switch', '-q', '-c', 'side'], other.root);
  commit(other.root, { 'b.js': 'not in the delivery' }, 'side');
  git(['switch', '-q', 'baco/ENT-001'], other.root);
  bring(other.wt, afterReview(other.wt), 'side');
  assert.equal((await other.close()).code, 4);
  const rebased = await task(t);
  commit(rebased.root, { 'b.js': 'from INT-01' }, 'INT-01');
  dated(afterReview(rebased.wt), () => git(['rebase', '-q', 'baco/ENT-001'], rebased.wt));
  assert.equal((await rebased.close()).code, 4);
});

test('task-close aborts a conflict, keeping both branches and reporting files', async t => {
  const { root, wt, close } = await task(t);
  const head = commit(root, { 'a.js': 'sibling' }, 'other');
  const r = await close();
  assert.equal(r.code, 7, r.err);
  assert.deepEqual(r.data.conflicts, ['a.js']);
  assert.equal(revParse('HEAD', root), head);
  assert.equal(git(['status', '--porcelain'], root), '');
  assert.ok(existsSync(wt));
});

test('task-close keeps the merge and reports the failing test', async t => {
  const { root, close } = await task(t, true);
  const r = await close();
  assert.equal(r.code, 9, r.err);
  assert.equal(r.data.runs[0].failures[0].name, 'sum');
  assert.equal(read(root, 'a.js'), 'task');
});

test('task-close reports a broken tests config after merge with the same tests-stage exit', async t => {
  const { wt, close } = await task(t);
  commit(wt, { '.baco/config.yaml': 'tests:\n\tunit: broken\n' }, 'broken config');
  const r = await close();
  assert.equal(r.code, 9, r.err);
  assert.ok(r.data.merge);
  assert.equal(r.data.removed, true);
});

const final = rev + '/revisao-final-01.md';
const findings = 'Veredito: ajustes\n## Achados\n';
test('fix-wave groups by file and criterion transitively, deduplicates, classifies and applies once', async t => {
  const root = await project(t);
  const h = await cli(root, 'build-handoff', 'ENT-001', '--mode', 'pr');
  commit(root, {}, 'handoff');
  writeFileSync(h.data.answer, findings +
    '- [importante] [impacto: prova] [cita: CA-001] a.js:1 - first\n' +
    '- [importante] [impacto: prova] [cita: foco: login] [cita: CA-002] a.js:2 - second\n' +
    '- [crítico] [cita: CA-002] b.js:2 - third\n## O que foi conferido\nA e B\n');
  assert.equal((await cli(root, 'import-pr-verdict', 'ENT-001')).code, 0);
  write(root, final, findings + '- [crítico] a.js:1 - repeated\n- [importante] [cita: CA-001] c.js:8 - repeated criterion\n- [crítico] d.js:3 - other\n- [importante] [cita: CA-099] e.js:4 - outside\n');
  const wave = (...args) => cli(root, 'fix-wave', 'ENT-001', '--final', final, ...args);
  const before = git(['status', '--porcelain'], root);
  const r = await wave();
  assert.equal(r.code, 0, r.err);
  assert.equal(git(['status', '--porcelain'], root), before);
  assert.deepEqual(r.data.groups.map(x => x.ids), [['FIX-01', 'FIX-02', 'FIX-03', 'INT-01'], ['INT-02']]);
  assert.equal(r.data.groups[0].class, 'arriscada');
  assert.equal(r.data.pending[0].reason, 'unknown_criterion');
  for (let i = 0; i < 2; i++) {
    const applied = await wave('--apply');
    assert.equal(applied.code, 0, applied.err);
    assert.deepEqual(applied.data.groups, r.data.groups);
  }
  assert.equal(read(root, tasks + '/FIX-01.md').match(/Também apontado por:/g).length, 1);
  assert.match(read(root, tasks + '/INT-01.md'), /repeated criterion/);
  assert.match(read(root, tasks + '/INT-02.md'), /Origem:\*\* revisão final 01, achado 3/);
  assert.equal(existsSync(join(root, tasks, 'INT-03.md')), false);
  for (const g of r.data.groups) {
    const folder = join(root, g.worktree);
    assert.equal(git(['branch', '--show-current'], folder), g.branch);
    for (const file of g.files) assert.equal(read(folder, file), read(root, file));
  }
  // The first group is merged and its folder removed: replaying the same report recreates nothing,
  // not even the finding that only marked FIX-01 as "Também apontado por".
  const first = r.data.groups[0];
  git(['worktree', 'remove', '--force', join(root, first.worktree)], root);
  git(['merge', '-q', '--no-ff', '--no-edit', first.branch], root);
  const again = await wave();
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(again.data.created, []);
  assert.deepEqual(again.data.groups.map(x => x.ids), [['INT-02']]);
});

test('fix-wave preserves distinct critical findings even with a shared criterion or location', async t => {
  const root = await project(t);
  write(root, tasks + '/FIX-01.md', '- **Gravidade:** importante\n- **Cita:** CA-001\n- **Local:** a.js:1\n');
  write(root, final, findings + '- [crítico] [cita: CA-001] b.js:1 - other file\n' +
    '- [crítico] [cita: CA-002] a.js:1 - other criterion\n- [crítico] [cita: CA-001] missing location\n');
  const r = await cli(root, 'fix-wave', 'ENT-001', '--final', final, '--apply');
  assert.deepEqual(r.data.groups[0].ids, ['FIX-01', 'INT-01', 'INT-02', 'INT-03']);
  assert.match(read(root, tasks + '/INT-01.md'), /Gravidade:\*\* crítico[\s\S]*other file/);
});

test('split PR verdicts feed both the open wave and the conference after integration', async t => {
  const root = await project(t);
  const h = await cli(root, 'build-handoff', 'ENT-001', '--mode', 'pr');
  for (const file of ['a.js', 'b.js']) {
    writeFileSync(h.data.answer, findings + '- [crítico] [impacto: risco] ' + file + ':1 - issue\n## O que foi conferido\n' + file + '\n');
    const r = await cli(root, 'import-verdict', 'ENT-001', h.data.answer);
    assert.equal(r.code, 0, r.err);
  }
  const wave = await cli(root, 'fix-wave', 'ENT-001');
  for (const id of ['FIX-01', 'FIX-02']) git(['branch', 'baco/ENT-001-' + id], root);
  const next = await cli(root, 'build-handoff', 'ENT-001');
  assert.deepEqual({ wave: wave.data.groups.flatMap(g => g.ids), conference: next.data.conference },
    { wave: ['FIX-01', 'FIX-02'], conference: ['FIX-01', 'FIX-02'] });
  assert.deepEqual((await cli(root, 'fix-wave', 'ENT-001')).data.groups, []);
});

test('conference keeps a split fix omitted from an earlier check and falls back to unmerged branches for missing provenance', async t => {
  const root = await project(t);
  const h = await cli(root, 'build-handoff', 'ENT-001', '--mode', 'pr');
  for (const file of ['a.js', 'b.js']) {
    writeFileSync(h.data.answer, findings + '- [crítico] ' + file + ':1 - issue\n');
    assert.equal((await cli(root, 'import-verdict', 'ENT-001', h.data.answer)).code, 0);
  }
  const next = await cli(root, 'build-handoff', 'ENT-001');
  write(root, rev + '/handoff-02.md', read(root, rev + '/handoff-02.md').replace('conferencia FIX-01 FIX-02', 'conferencia FIX-02'));
  assert.equal(next.code, 0);
  writeFileSync(h.data.answer, approved + '## Conferência\n- [resolvido] FIX-02 b.js:1 - checked\n');
  assert.equal((await cli(root, 'import-verdict', 'ENT-001', h.data.answer)).code, 0);
  for (const id of ['FIX-01', 'FIX-02']) git(['branch', 'baco/ENT-001-' + id], root);
  assert.deepEqual((await cli(root, 'build-handoff', 'ENT-001')).data.conference, ['FIX-01']);
  write(root, rev + '/veredito-04.md', '<!-- baco:parsed {"verdict":"ajustes"} -->\n');
  write(root, tasks + '/FIX-03.md', '- **Origem:** veredito-04, achado 1\n- **Gravidade:** crítico\n');
  assert.deepEqual((await cli(root, 'build-handoff', 'ENT-001')).data.conference, ['FIX-03']);
});

test('fix-wave keeps separate final reports, ignores merged FIX tasks and groups a bridge without changing order', async t => {
  const root = await project(t);
  const a = rev + '/revisao-final-02-back-end.md', b = rev + '/revisao-final-02-front-end.md';
  write(root, a, findings + '- [crítico] a.js:2 - first\n');
  write(root, b, findings + '- [crítico] b.js:3 - second\n- [crítico] a.js:4,b.js:6 - bridge\n');
  write(root, rev + '/veredito-02.md', approved);
  git(['branch', 'baco/ENT-001-FIX-01'], root);
  write(root, tasks + '/FIX-01.md', '- **Origem:** veredito-01, achado 1\n- **Gravidade:** crítico\n');
  const r = await cli(root, 'fix-wave', 'ENT-001', '--final', a, '--final', b, '--apply');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.data.groups.map(g => g.ids), [['INT-01', 'INT-02', 'INT-03']]);
  assert.equal(read(root, dir + '/plano.md'), git(['show', 'HEAD:' + dir + '/plano.md'], root) + '\n');
  const g = r.data.groups[0];
  commit(root, {}, 'review records');
  commit(join(root, g.worktree), { 'a.js': 'changed' }, 'fix');
  git(['merge', '--no-ff', '--no-edit', g.branch], root);
  git(['worktree', 'remove', g.worktree], root);
  assert.deepEqual((await cli(root, 'fix-wave', 'ENT-001')).data.groups, []);
});

test('fix-wave refuses a symlinked worktree parent before writing', async t => {
  const root = await project(t);
  write(root, final, findings + '- [crítico] d.js:3 - other\n');
  symlinkSync('docs', join(root, '.worktrees'));
  assert.notEqual((await cli(root, 'fix-wave', 'ENT-001', '--final', final, '--apply')).code, 0);
  assert.equal(existsSync(join(root, tasks, 'INT-01.md')), false);
});

test('fix-wave does not reopen an INT merged under a previous FIX, or overwrite a resumed checkout', async t => {
  const root = await project(t);
  write(root, rev + '/veredito-01.md', approved);
  write(root, tasks + '/FIX-01.md', '- **Origem:** veredito-01, achado 1\n- **Gravidade:** importante\n- **Local:** src/a.js:3\n');
  write(root, final, findings + '- [crítico] src/a.js:5 - second\n');
  const wave = () => cli(root, 'fix-wave', 'ENT-001', '--final', final, '--apply');
  const first = await wave();
  const [g] = first.data.groups;
  assert.deepEqual(g.ids, ['FIX-01', 'INT-01']);
  const wt = join(root, g.worktree);
  write(wt, 'a.js', 'work in progress');
  assert.equal((await wave()).code, 0);
  assert.equal(read(wt, 'a.js'), 'work in progress');
  commit(root, {}, 'records');
  commit(wt, {}, 'group');
  git(['merge', '--no-ff', '--no-edit', g.branch], root);
  git(['worktree', 'remove', g.worktree], root);
  write(root, rev + '/veredito-02.md', approved);
  const second = await cli(root, 'fix-wave', 'ENT-001');
  assert.deepEqual(second.data.groups, []);
});

test('fix-wave honors mechanical tasks and never writes a partial batch for an invalid report', async t => {
  const root = await project(t);
  write(root, tasks + '/INT-03.md', '- **Gravidade:** importante\n- **Local:** src/b.js:7\n| Classe | `mecânica` |\n');
  write(root, final, findings + '- [crítico] a.js:1 - new\n');
  write(root, rev + '/bad.md', 'missing verdict');
  assert.equal((await cli(root, 'fix-wave', 'ENT-001', '--final', final, '--final', rev + '/bad.md', '--apply')).code, 1);
  assert.equal(existsSync(join(root, tasks, 'INT-04.md')), false);
  assert.equal((await cli(root, 'fix-wave', 'ENT-001')).data.groups[0].class, 'mecânica');
});

test('review-round commits only both traces and then handoff, prints reviewer calls and forwards checks', async t => {
  const root = await project(t);
  write(root, '.baco/junit/a.xml', '<testsuite><testcase name="[CA-001] a"/><testcase name="[CA-002] b"/></testsuite>');
  write(root, dir + '/progresso.md', 'leave alone');
  const r = await cli(root, 'review-round', 'ENT-001');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.mode, 'pr');
  assert.equal(r.data.traces.length, 2);
  assert.deepEqual(git(['diff', '--name-only', 'HEAD^^', 'HEAD^'], root).split('\n'), r.data.traces);
  assert.equal(git(['diff', '--name-only', 'HEAD^', 'HEAD'], root), rev + '/handoff-01.md');
  assert.equal(r.data.calls.length, 2);
  assert.match(r.data.calls[0], /harness-run start --harness claude-code --agent final-reviewer/);
  assert.match(r.data.calls[1], /--agent pr-reviewer .*pedido.md/);
  assert.ok(!existsSync(join(root, '.baco/logs/harness-run')));
  writeFileSync(r.data.answer, 'Veredito: aprovado\n## O que foi conferido\nA\n');
  assert.equal((await cli(root, 'import-pr-verdict', 'ENT-001')).code, 0);
  write(root, tasks + '/INT-01.md', '- **Gravidade:** crítico\n- **Descrição:** check\n');
  const again = await cli(root, 'review-round', 'ENT-001', '--mode', 'pacote', '--check', 'INT-01');
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(again.data.conference, ['INT-01']);
});

test('review-round respects the plan mode, keeps other staged files out and reads a primary Antigravity assignment', async t => {
  const root = await project(t);
  const path = dir + '/plano.md';
  commit(root, { [path]: read(root, path).replace('PR por agente', 'modo repositório').replace('claude-code | modelo-a, alto', 'antigravity | modelo-high') }, 'mode');
  write(root, '.baco/junit/a.xml', '<testsuite><testcase name="[CA-001] a"/><testcase name="[CA-002] b"/></testsuite>');
  write(root, dir + '/progresso.md', 'keep staged');
  git(['add', dir + '/progresso.md'], root);
  const r = await cli(root, 'review-round', 'ENT-001');
  if (r.data.dest) trackTempDir(r.data.dest, t);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.mode, 'repositorio');
  assert.ok(existsSync(r.data.request));
  assert.match(r.data.calls[0], /--harness antigravity .*--model modelo-high .*--effort high/);
  assert.equal(git(['diff', '--cached', '--name-only'], root), dir + '/progresso.md');
});

test('review-round preserves slash model IDs and resolves a harness level in a plan without explicit model', async t => {
  const root = await project(t, 'harnesses:\n  codex:\n    models: { forte: modelo-b }\n');
  const path = dir + '/plano.md';
  commit(root, { [path]: read(root, path).replace('modelo-a, alto', 'family/model-a, alto').replace('modelo-b, medium', 'medium') }, 'models');
  write(root, '.baco/junit/a.xml', '<testsuite><testcase name="[CA-001] a"/><testcase name="[CA-002] b"/></testsuite>');
  const r = await cli(root, 'review-round', 'ENT-001');
  assert.equal(r.code, 0, r.err);
  assert.match(r.data.calls[0], /--model family\/model-a /);
  assert.match(r.data.calls[1], /--model modelo-b /);
});

test('review-round distinguishes failed trace, handoff and commit', async t => {
  const root = await project(t);
  const head = revParse('HEAD', root);
  const round = (...args) => cli(root, 'review-round', 'ENT-001', ...args);
  assert.equal((await round()).code, 1);
  assert.equal(revParse('HEAD', root), head);
  write(root, '.baco/junit/a.xml', '<testsuite><testcase name="[CA-001] a"/><testcase name="[CA-002] b"/></testsuite>');
  write(root, '.gitignore', '.worktrees/\n.baco/logs/\n.baco/junit/\n*.json\n');
  assert.equal((await round()).code, 5);
  write(root, '.gitignore', '.worktrees/\n.baco/logs/\n.baco/junit/\n');
  assert.equal((await round('--check', 'INT-99')).code, 4);
  assert.equal(existsSync(join(root, rev, 'handoff-01.md')), false);
});

test('review-round selects the conference level from the planned harness and respects focus', async t => {
  const root = await project(t, 'review:\n  mode: enxuto\n  focus:\n    always: [login]\nharnesses:\n  codex:\n    models: { forte: modelo-b, medio: modelo-m }\n');
  write(root, '.baco/junit/a.xml', '<testsuite><testcase name="[CA-001] a"/><testcase name="[CA-002] b"/></testsuite>');
  const round = (...extra) => cli(root, 'review-round', 'ENT-001', ...extra);
  const h = await round();
  writeFileSync(h.data.answer, 'Veredito: aprovado\n## O que foi conferido\nA\n');
  assert.equal((await cli(root, 'import-pr-verdict', 'ENT-001')).code, 0);
  const int = tasks + '/INT-01.md';
  write(root, int, '- **Gravidade:** crítico\n- **Descrição:** check\n');
  const check = await round('--check', 'INT-01');
  assert.equal(check.data.calls.length, 1);
  assert.match(check.data.calls[0], /--model modelo-m /);
  write(root, int, read(root, int) + '- **Cita:** CA-001; foco: login\n');
  assert.match((await round('--check', 'INT-01')).data.calls[0], /--model modelo-b /);
});

test('review-round reads one row for both reviews and never calls a model by the name of its family', async t => {
  const root = await project(t, 'review:\n  mode: enxuto\n  focus:\n    always: [login]\nharnesses:\n  codex:\n    models: { forte: astra, medio: sol }\n');
  const path = dir + '/plano.md';
  const table = '| Papel | O que faz | Nível | Harness | Modelo e esforço |\n|---|---|---|---|---|\n';
  const both = '| revisor final e do PR | uma revisão do conjunto | medio | `codex` (2 contas); reservas: `antigravity`, `antigravity/carbon@baixo` | `gpt-9-sol`, alto; `gemini-8-neon-high`; `gemini-8-carbon-low` |\n';
  const withTable = (rows) => read(root, path).replace(/\| Papel[\s\S]*$/, table + rows);
  commit(root, { [path]: withTable(both) }, 'table');
  write(root, '.baco/junit/a.xml', '<testsuite><testcase name="[CA-001] a"/><testcase name="[CA-002] b"/></testsuite>');
  const round = (...extra) => cli(root, 'review-round', 'ENT-001', ...extra);
  const r = await round();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.data.calls.map((c) => /--agent (\S+) --model (\S+)/.exec(c).slice(1)), [['final-reviewer', 'gpt-9-sol'], ['pr-reviewer', 'gpt-9-sol']]);
  assert.deepEqual(r.data.uncalled, []);
  writeFileSync(r.data.answer, 'Veredito: aprovado\n## O que foi conferido\nA\n');
  assert.equal((await cli(root, 'import-pr-verdict', 'ENT-001')).code, 0);
  write(root, tasks + '/INT-01.md', '- **Gravidade:** crítico\n- **Descrição:** check\n- **Cita:** foco: login\n');
  // The strong family has no exact name in this plan: the planned model stays.
  assert.match((await round('--check', 'INT-01')).data.calls[0], /--model gpt-9-sol .*--effort high/);
  commit(root, { [path]: withTable(both + '| revisor de tarefa | revisa | forte | codex | gpt-9-astra, alto |\n') }, 'strong');
  assert.match((await round('--check', 'INT-01')).data.calls[0], /--model gpt-9-astra .*--effort high/);
});

test('review-round says which review has no ready call: split by part, or a row it cannot read', async t => {
  const root = await project(t);
  const path = dir + '/plano.md';
  commit(root, { [path]: read(root, path).replace('claude-code | modelo-a, alto', 'antigravity no back-end; claude-code no front-end | gemini-8-neon-high no back-end; opus, alto no front-end') }, 'split');
  write(root, '.baco/junit/a.xml', '<testsuite><testcase name="[CA-001] a"/><testcase name="[CA-002] b"/></testsuite>');
  const r = await cli(root, 'review-round', 'ENT-001');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.data.uncalled, ['final-reviewer']);
  assert.equal(r.data.calls.length, 1);
  assert.match(r.data.calls[0], /--agent pr-reviewer/);
  let out = '';
  await main(['review-round', 'ENT-001', '--cwd', root], { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } });
  assert.match(out, /final-reviewer.*uma chamada por parte/);
});

test('task-close uses tests.affected instead of full layer when tests_quick is absent, skips tempo, and merges a batch once', async t => {
  const cfg = [
    'tests:',
    '  unit: "echo FULL_UNIT_RAN >> .baco/logs/ran.txt && exit 9"',
    '  tempo: "echo TEMPO_RAN >> .baco/logs/ran.txt && exit 9"',
    '  e2e_web: "exit 8"',
    '  affected:',
    '    unit: "sh fx/aff.sh"',
    'tests_quick:',
    '  e2e_web: "exit 8"',
    '',
  ].join('\n');
  const root = await project(t, cfg);
  commit(root, {
    'fx/aff.sh': 'mkdir -p "$BACO_JUNIT_DIR" .baco/logs; echo "AFFECTED:$*" >> .baco/logs/ran.txt; echo "<testsuite><testcase name=\\"ok\\"/></testsuite>" > "$BACO_JUNIT_DIR/u.xml"\n',
  }, 'add affected runner');
  for (const [id, file] of [['T-001', 'a.js'], ['T-002', 'b.js']]) {
    const wt = join(root, '.worktrees', id);
    git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-' + id, wt], root);
    commit(wt, { [file]: id }, 'code ' + id);
    const rep = rev + '/' + id + '-revisao-01.md';
    write(wt, rep, approved);
    const ts = Number(git(['log', '-1', '--format=%ct'], wt)) + 1;
    utimesSync(join(wt, rep), ts, ts);
  }
  const r = await cli(root, 'task-close', 'T-001', 'T-002', '--ent', 'ENT-001');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.tasks.length, 2);
  assert.equal(r.data.runs.length, 1);
  assert.equal(r.data.runs[0].layer, 'unit');
  assert.equal(r.data.runs[0].affected, true);
  const ran = read(root, '.baco/logs/ran.txt').trim();
  assert.match(ran, /^AFFECTED:a\.js b\.js$/);
  assert.doesNotMatch(ran, /FULL_UNIT_RAN|TEMPO_RAN/);
});

function yamlPlan({ delivery = 'ENT-001', track = 'direta', taskReviewer, tasks: taskList = [
  { id: 'T-001', risk: 'mecanica' },
  { id: 'T-002', risk: 'mecanica' },
  { id: 'T-003', risk: 'mecanica' },
], base }) {
  const reviewBlock = taskReviewer === undefined
    ? 'review:\n  passes: 1\n'
    : `review:\n  passes: 1\n  task_reviewer: ${taskReviewer}\n`;
  const taskLines = taskList.map(t => `  - id: ${t.id}\n    title: Task ${t.id}\n    risk: ${t.risk}\n    files: [${t.file ?? 'a.js'}]\n`).join('');
  return `# Plano ${delivery}\n\n\`\`\`yaml baco-plan\nschema_version: 2\ndelivery: ${delivery}\nslug: x\ntrack: ${track}\nbase: ${base}\nspecs:\n  - path: docs/specs/spec-a.md\n    version: "1.0"\n${reviewBlock}tasks:\n${taskLines}\`\`\`\n`;
}

test('task-close skips individual task review when plan declares review.task_reviewer: off and keeps all other guards', async t => {
  const cfg = 'tests:\n  unit: exit 7\ntests_quick:\n  unit: "mkdir -p .baco/junit && cp result.xml .baco/junit/u.xml"\n';
  const root = await project(t, cfg);
  const base = revParse('HEAD', root);
  commit(root, { [dir + '/plano.md']: yamlPlan({ track: 'direta', taskReviewer: 'off', base }) }, 'yaml plan off');

  const wt = join(root, '.worktrees', 'T-001');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', wt], root);
  commit(wt, { 'a.js': 'task without review', 'result.xml': '<testsuite><testcase name="sum"/></testsuite>' }, 'code');

  // Dirty task tree is still refused even with task_reviewer: off.
  write(wt, 'untracked.js', 'dirty');
  assert.equal((await cli(root, 'task-close', 'T-001', '--ent', 'ENT-001')).code, 5);
  commit(wt, { 'untracked.js': 'clean' }, 'commit extra');

  // Clean task branch with no T-001-revisao-01.md merges cleanly and runs quick tests.
  const r = await cli(root, 'task-close', 'T-001', '--ent', 'ENT-001');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.data.report, null);
  assert.equal(r.data.taskReviewerSkipped, true);
  assert.equal(r.data.removed, true);
  assert.equal(existsSync(wt), false);
  assert.deepEqual(r.data.runs.map(x => [x.layer, x.quick]), [['unit', true]]);
  assert.equal(read(root, 'a.js'), 'task without review');
});

test('task-close respects review.task_reviewer: on, track policy defaults, and ignores worktree tampering', async t => {
  const cfg = 'tests:\n  unit: exit 7\ntests_quick:\n  unit: "mkdir -p .baco/junit && cp result.xml .baco/junit/u.xml"\n';

  // 1. Explicit review.task_reviewer: on requires individual review report even on direta (<=3 tasks).
  const rootOn = await project(t, cfg);
  commit(rootOn, { [dir + '/plano.md']: yamlPlan({ track: 'direta', taskReviewer: 'on', base: revParse('HEAD', rootOn) }) }, 'plan on');
  const wtOn = join(rootOn, '.worktrees', 'T-001');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', wtOn], rootOn);
  commit(wtOn, { 'a.js': 'task', 'result.xml': '<testsuite><testcase name="sum"/></testsuite>' }, 'code');
  assert.equal((await cli(rootOn, 'task-close', 'T-001', '--ent', 'ENT-001')).code, 4);

  // Tampering with plano.md inside the task worktree cannot disable task_reviewer.
  commit(wtOn, { [dir + '/plano.md']: yamlPlan({ track: 'direta', taskReviewer: 'off', base: revParse('HEAD', rootOn) }) }, 'tamper plan');
  assert.equal((await cli(rootOn, 'task-close', 'T-001', '--ent', 'ENT-001')).code, 4);

  // 2. Omitted review.task_reviewer follows effective track policy:
  //    - ENT-002 direta (<=3 tasks) -> off
  //    - ENT-001 (foundation -> promoted to critica) -> on
  //    - ENT-002 padrao -> on
  const rootDefaultOff = await project(t, cfg);
  git(['switch', '-q', '-c', 'baco/ENT-002'], rootDefaultOff);
  commit(rootDefaultOff, { 'docs/entregas/ENT-002-x/plano.md': yamlPlan({ delivery: 'ENT-002', track: 'direta', base: revParse('HEAD', rootDefaultOff) }) }, 'plan default off');
  const wtDefOff = join(rootDefaultOff, '.worktrees', 'T-001');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-002-T-001', wtDefOff], rootDefaultOff);
  commit(wtDefOff, { 'a.js': 'task', 'result.xml': '<testsuite><testcase name="sum"/></testsuite>' }, 'code');
  const rOff = await cli(rootDefaultOff, 'task-close', 'T-001', '--ent', 'ENT-002');
  assert.equal(rOff.code, 0, rOff.err);
  assert.equal(rOff.data.taskReviewerSkipped, true);

  const rootFoundation = await project(t, cfg);
  commit(rootFoundation, { [dir + '/plano.md']: yamlPlan({ delivery: 'ENT-001', track: 'direta', base: revParse('HEAD', rootFoundation) }) }, 'plan foundation');
  const wtFound = join(rootFoundation, '.worktrees', 'T-001');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', wtFound], rootFoundation);
  commit(wtFound, { 'a.js': 'task', 'result.xml': '<testsuite><testcase name="sum"/></testsuite>' }, 'code');
  assert.equal((await cli(rootFoundation, 'task-close', 'T-001', '--ent', 'ENT-001')).code, 4);

  const rootPadrao = await project(t, cfg);
  git(['switch', '-q', '-c', 'baco/ENT-002'], rootPadrao);
  commit(rootPadrao, { 'docs/entregas/ENT-002-x/plano.md': yamlPlan({ delivery: 'ENT-002', track: 'padrao', base: revParse('HEAD', rootPadrao) }) }, 'plan padrao');
  const wtPad = join(rootPadrao, '.worktrees', 'T-001');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-002-T-001', wtPad], rootPadrao);
  commit(wtPad, { 'a.js': 'task', 'result.xml': '<testsuite><testcase name="sum"/></testsuite>' }, 'code');
  assert.equal((await cli(rootPadrao, 'task-close', 'T-001', '--ent', 'ENT-002')).code, 4);

  // 3. Even with task_reviewer: off, an explicit rejected review report still blocks closing.
  const rootRej = await project(t, cfg);
  commit(rootRej, { [dir + '/plano.md']: yamlPlan({ track: 'direta', taskReviewer: 'off', base: revParse('HEAD', rootRej) }) }, 'plan off');
  const wtRej = join(rootRej, '.worktrees', 'T-001');
  git(['worktree', 'add', '-q', '-b', 'baco/ENT-001-T-001', wtRej], rootRej);
  commit(wtRej, { 'a.js': 'task', 'result.xml': '<testsuite><testcase name="sum"/></testsuite>' }, 'code');
  write(wtRej, report, 'Veredito: ajustes\n## Achados\n- [crítico] bug\n');
  assert.equal((await cli(rootRej, 'task-close', 'T-001', '--ent', 'ENT-001')).code, 4);
});

test('last important finding can merge and linked checkouts share task state', async t => {
  const { root, wt, close } = await task(t);
  await cli(root, 'state', 'init', 'ENT-001');
  const changed = await cli(wt, 'state', 'set', 'ENT-001', '--task', 'T-001:reviewing');
  assert.equal(changed.code, 0, changed.err);
  assert.equal((await cli(root, 'state', 'show', 'ENT-001')).data.tasks['T-001'].status, 'reviewing');
  assert.equal(existsSync(join(wt, '.baco/state')), false);
  commit(wt, { [report]: approved, [rev + '/T-001-revisao-03.md']: 'Veredito: ajustes\n## Achados\n- [importante] efeito\n' }, 'review');
  assert.equal((await close()).code, 0);
  assert.equal((await cli(root, 'state', 'show', 'ENT-001')).data.tasks['T-001'].status, 'merged');
});

test('the last-round exception respects critical and blocking findings, the round and stop policy', async t => {
  const { root, wt, close } = await task(t);
  const final = rev + '/T-001-revisao-03.md';
  const changes = 'Veredito: ajustes\n## Achados\n- [importante] efeito\n';
  write(wt, report, changes);
  assert.equal((await close()).code, 4);
  for (const severity of ['crítico', 'bloqueio']) {
    write(wt, final, changes + '- [' + severity + '] falha\n');
    assert.equal((await close()).code, 4);
  }
  write(wt, final, changes);
  write(root, '.baco/config.yaml', 'review:\n  last_round_importante: parar\n');
  assert.equal((await close()).code, 4);
});
