import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { makeRepo } from './helpers/tmprepo.mjs';
import { renderPlanApproval } from '../skills/baco-sdd/scripts/lib/plan-approval.mjs';
import { main } from '../skills/baco-sdd/scripts/baco.mjs';

const dir = 'docs/entregas/ENT-001-demo';
test('drive: a free lane cannot release work outside the current batch', async () => {
  const {decide} = await import('../skills/baco-sdd/scripts/lib/drive.mjs');
  const {batchScope} = await import('../skills/baco-sdd/scripts/commands/drive.mjs');
  const plan = '| Trecho | Tarefas | Quando começa |\n|---|---|---|\n| 1 | T-001 | agora |\n| 2 | T-002 | depois |\n';
  const tasks = [{id:'T-001',lane:'A',done:true},{id:'T-002',lane:'A'}];
  const next = where => decide({tasks,scope:batchScope(plan,'## Retomada\n- **Onde está:** '+where)})[0];
  assert.equal(next('trecho 1').action,'resume');
  assert.equal(next('desconhecido').action,'resume');
  assert.equal(next('trecho 2').task,'T-002');
  assert.equal(batchScope('',''),null);
});

test('drive: report the review cap, preserve independent work, decline unknown capacity', async () => {
  const {decide} = await import('../skills/baco-sdd/scripts/lib/drive.mjs');
  const tasks = [{id:'T-001',lane:'A',active:true,round:2,max:2,report:'review.md'},
    {id:'T-002',lane:'B'}];
  assert.deepEqual(decide({tasks}).map(c=>c.action),['limit','start']);
  assert.deepEqual(decide({tasks,parallel:-1}).map(c=>c.action),['plan']);
  assert.deepEqual(decide({tasks,parallel:0}).map(c=>c.action),['limit']);
  assert.deepEqual(decide({tasks,unassigned:true,calls:['a']}).map(c=>c.action),['limit','wait']);
});

test('drive: scope failures and live calls, check provenance before review', async () => {
  const {decide,checkEvents} = await import('../skills/baco-sdd/scripts/lib/drive.mjs');
  const tasks = [{id:'T-001',lane:'A',active:true},{id:'T-002',lane:'B'}];
  const guard = {kind:'guard-tests',task:'T-001',code:2};
  const failed = {kind:'run-tests',task:'T-001',detail:{commit:'abcdef0'},code:1};
  assert.deepEqual(checkEvents([guard,failed,{...guard,code:0}],'T-001','1234567'),{});
  assert.deepEqual(checkEvents([guard,failed],'T-002','abcdef0'),{});
  const state = {tasks,calls:['x'],checks:{'T-001':checkEvents([guard,failed],'T-001','abcdef0')}};
  assert.deepEqual(decide(state).map(c=>c.action),['guard','failure','start','wait']);
  assert.deepEqual(decide({tasks,calls:['x']}).map(c=>c.action),['inspect','start','wait']);
  const review = {tasks:[{id:'T-001',done:true}],lean:true,quick:true};
  for(const [flags,action,rule] of [
    [{human:true},'triage','review.md §1'],
    [{handoff:true,verdict:'bloqueio'},'review','review.md §3'],
    [{stale:true,verdict:'aprovado'},'stale','review.md §7'],
    [{stale:true,verdict:'ajustes'},'stale','review.md §7'],
    [{wrongBranch:true},'checkout','implementation.md §1'],
  ]) {
    const [c] = decide({...review,...flags});
    assert.deepEqual([c.type,c.action,c.rule],['decidir',action,rule]);
  }
});

test('drive: never treat a contested correction as cleared', async () => {
  const {decide} = await import('../skills/baco-sdd/scripts/lib/drive.mjs');
  const tasks = [{id:'T-001', done:true}];
  const correction = {id:'INT-01',active:true,round:1,max:2,report:'review.md'};
  const cards = decide({tasks:[...tasks,correction],quick:true,lean:true});
  assert.deepEqual(cards.map(c => [c.type,c.action,c.report]),[['decidir','findings','review.md']]);
  assert.equal(decide({tasks,quick:true,lean:true,guard:2})[0].action,'guard');
  assert.equal(decide({tasks,quick:true,lean:true,human:true,handoff:true})[0].type,'pessoa');
});

test('drive: obey the plan dependency even when publication lost it', async () => {
  const {schedule} = await import('../skills/baco-sdd/scripts/commands/drive.mjs');
  const plan = '| Tarefa | Faixa | Depende de |\n|---|---|---|\n| T-001 | A | T-002 |\n| T-002 | B | nenhuma |\n\n| Faixa | Tarefas |\n|---|---|\n| A | T-001 |\n| B | T-002 |\n';
  const files = new Map(['A','B'].map((lane,i)=>['T-00'+(i+1),'| Classe | padrão |\n| Faixa | '+lane+' |\n| Dependências | nenhuma |\n']));
  assert.deepEqual(schedule(plan,files,{})[0].deps,['T-002']);
  assert.equal(schedule(plan.replace('T-002 | B','T-003 | B'),files,{}),null);
});
test('drive: use explicit lane order, wait for live calls, never duplicate a builder', async t => {
  const task = '| Classe | padrão |\n| Faixa | A |\n| Dependências | nenhuma |\n';
  const root = await makeRepo({
    'docs/spec.md':'# Spec\n\n| Campo | Valor |\n|---|---|\n| Versão | 1.0 |\n',
    [dir+'/plano.md']: '**Specs:** docs/spec.md@1.0\n\n| Tarefa | Faixa |\n|---|---|\n| T-001 | A |\n| T-002 | A |\n\n| Faixa | Tarefas |\n|---|---|\n| A | T-002, T-001 |\n',
    [dir+'/aprovacao-plano.md']:renderPlanApproval({entId:'ENT-001',by:'QA',date:'2026-01-01'}),
    [dir+'/tarefas/T-001.md']:task,[dir+'/tarefas/T-002.md']:task,
    [dir+'/progresso.md']:'## Retomada\n- **Situação:** rodando\n',
    '.baco/logs/harness-run/x.json':JSON.stringify({id:'x',startedAt:'2026-01-01',ent:'ENT-001',status:'running',note:'T-002 review'}),
  },t);
  const git = (...args) => execFileSync('git',args,{cwd:root});
  git('switch','-q','-c','baco/ENT-001');
  assert.deepEqual((await drive(root)).cards.map(c => c.action),['wait']);
  git('branch','baco/ENT-001-T-002');
  assert.deepEqual((await drive(root)).cards.map(c => c.action),['wait']);
  git('rm','-q','.baco/logs/harness-run/x.json');
  assert.deepEqual((await drive(root)).cards.map(c => c.action),['inspect']);
  git('branch','-d','baco/ENT-001-T-002');
  assert.deepEqual((await drive(root)).cards.map(c => c.task),['T-002']);
});
async function drive(root, ...flags) {
  let out = '';
  const code = await main(['drive','ENT-001','--cwd',root,'--json',...flags], {
    stdout: { write(s) { out += s; } }, stderr: { write() {} },
  });
  return { code, ...JSON.parse(out || '{}') };
}

for (const host of ['claude-code','antigravity','codex']) {
  test(`drive: read-only on ${host}, even without opt-in`, async t => {
    const root = await makeRepo({
      '.baco/config.yaml': `harnesses:\n  ${host}: {}\n`,
      [dir+'/progresso.md']: '## Retomada\n- **Situação:** rodando\n',
      [dir+'/tarefas/T-001.md']: 'old format',
    }, t);
    const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim();
    const result = await drive(root);
    assert.equal(result.code, 0);
    assert.equal(result.cards[0].action,'checkout');
    git('switch','-q','-c','baco/ENT-001');
    assert.equal((await drive(root)).cards[0].action,'plan');
    assert.equal((await drive(root,'--apply')).code,64);
    assert.equal(git('status','--porcelain','--ignored'),'');
  });
}

test('drive: lanes, predecessors, capacity and simultaneous stops', async () => {
  const { decide } = await import('../skills/baco-sdd/scripts/lib/drive.mjs');
  const tasks = [
    {id:'T-003',lane:'A',active:true,waiting:true},
    {id:'T-001',lane:'A'},
    {id:'T-002',lane:'B',active:true,report:'r.md',round:2,max:3},
    {id:'T-004',lane:'C',deps:['T-001']},
    {id:'T-005',lane:'D'},
    {id:'T-006',lane:'E'},
  ];
  const state = {tasks,parallel:3};
  assert.deepEqual(decide(state).map(c=>[c.type,c.task]),[
    ['pessoa','T-003'],['decidir','T-002'],['despachar','T-005'],
  ]);
  assert.equal(decide({...state,parallel:0}).length,2);
  assert.equal(decide({...state,calls:['r1']}).at(-1).command,'baco harness-run wait --max 540 --id r1');
});

test('drive: evidence before advancing, both review modes', async () => {
  const { decide } = await import('../skills/baco-sdd/scripts/lib/drive.mjs');
  const state = {tasks:[{id:'T-001',done:true}],lean:true};
  for (const [extra,action] of [
    [{},'quick'], [{failure:true},'failure'], [{quick:true},'triage'],
    [{quick:true,lean:false},'complete'], [{quick:true,verdict:'bloqueio'},'block'],
    [{quick:true,verdict:'ajustes'},'wave'], [{quick:true,handoff:true},'review'],
    [{quick:true,verdict:'aprovado'},'evidence'], [{finished:true},'finish'],
    [{quick:true,verdict:'aprovado',human:true},'personReview'],
  ]) assert.equal(decide({...state,...extra})[0].action,action);
});
