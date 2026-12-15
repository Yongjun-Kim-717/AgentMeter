import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../packages/storage/src/store.ts';
import { workProgress,comparisonSignal } from '../packages/core/src/work-progress.ts';
import { fingerprint } from '../packages/codex-adapter/src/rollout.ts';
import { progressFixture } from './fixtures/progress-fixture.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
import type { UsageReport } from '../packages/contracts/src/index.ts';

test('work overview attributes real assignment evidence and token shares, excluding internal reviews',()=>{
  const f=progressFixture();f.usage(0,300,-1);f.usage(1,100,-1);f.usage(2,900,-1);
  const w=workProgress(f.events,{now:f.now})!;
  assert.equal(w.total,400);assert.equal(w.reviewTokens,900);assert.equal(w.agents.length,2);assert.equal(w.agents[1]!.share,25);
  assert.match(w.agents[1]!.role,/테스트 담당/);assert.equal(w.agents[1]!.roleEvidence?.kind,'delegation');
  assert.equal(w.active,2);assert.equal(w.completed,0);assert.equal(w.partial,false);
  assert.equal(w.trend.reduce((n,p)=>n+(p.tokens??0),0),400);
});
test('missing roles and usage remain unknown rather than zero or invented progress',()=>{
  const f=progressFixture();const events=f.events.filter(e=>e.payload.kind!=='delegation');f.usage(0,100,-1);
  const w=workProgress(events,{now:f.now})!;
  assert.equal(w.total,null);assert.equal(w.partial,true);assert.equal(w.agents[1]!.role,'담당 지시 미기록');assert.equal(w.agents[1]!.share,null);
  assert.equal(w.recent.tokens,null);assert.equal(w.signals.length,0);
});
test('budget threshold uses known subtotal and keeps missing usage caveat',()=>{
  const f=progressFixture();f.usage(0,800,-1);
  const w=workProgress(f.events,{budget:1000,now:f.now})!;
  assert.equal(w.budgetPercent,80);assert.equal(w.signals[0]?.id,'budget');assert.match(w.signals[0]!.caution,/미확인/);
  assert.equal(workProgress(f.events,{budget:1001,now:f.now})!.signals.some(s=>s.id==='budget'),false);
});
test('pace signal requires two complete windows with minimum reports and records exact evidence',()=>{
  const f=progressFixture();f.usage(0,2000,-9);f.usage(0,4000,-6);f.usage(0,9000,-4);f.usage(0,15000,-1);
  const w=workProgress(f.events,{now:f.now})!;assert.equal(w.recent.tokens,11000);assert.equal(w.recent.previousTokens,4000);
  assert.equal(w.signals.some(s=>s.id==='pace'),true);assert.equal(w.signals.some(s=>s.id==='activity-gap'),true);
  f.emit(0,{type:'item_completed',turn_id:f.turns[0],item:{type:'AgentMessage',phase:'commentary',text:'테스트 결과 정리 중'}},-.5);
  assert.equal(workProgress(f.events,{now:f.now})!.signals.some(s=>s.id==='activity-gap'),false);
  assert.equal(workProgress(f.events,{now:new Date(f.now.getTime()+3600000)})!.signals.some(s=>s.id==='pace'),false);
});
test('regressed or missing usage suppresses pace judgments and preserves partial sum',()=>{
  const f=progressFixture();f.usage(0,2000,-9);f.usage(0,4000,-6);f.usage(0,500,-4);f.usage(0,15000,-1);
  const w=workProgress(f.events,{now:f.now})!;assert.equal(w.total,4000);assert.equal(w.partial,true);assert.equal(w.recent.tokens,null);assert.equal(w.signals.some(s=>s.id==='pace'),false);
});
test('type comparison is withheld for small, unknown or unclassified cohorts',()=>{
  const base={count:5,ratio:2,median:10000,reason:null} as UsageReport['comparison'];
  assert.match(comparisonSignal(base)!.caution,/모델·난이도/);
  assert.equal(comparisonSignal({...base,count:4}),null);assert.equal(comparisonSignal({...base,ratio:1.99}),null);assert.equal(comparisonSignal({...base,reason:'미확인'}),null);
});
test('budget storage upgrades schema 4 and survives reopen without losing existing sessions',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'agentmeter-budget-')),path=join(folder,'test.sqlite');let store:Store|undefined;
  try{store=new Store(path);store.create({id:'r',title:'existing',mode:'observed',workspaceId:'p',createdAt:new Date().toISOString(),threshold:0});store.close();store=undefined;
    const db=new DatabaseSync(path);db.exec('DROP TABLE task_budgets; PRAGMA user_version=4;');db.close();
    store=new Store(path);store.saveBudget('r','t',5000);store.close();store=new Store(path);assert.equal(store.get('r')?.title,'existing');assert.equal(store.budget('r','t'),5000);store.saveBudget('r','t',null);assert.equal(store.budget('r','t'),null);
  }finally{store?.close();await rm(folder,{recursive:true,force:true});}
});
test('work and budget API enforce authentication, task identity, limits and reset',async()=>{
  const f=progressFixture(),store=new Store(':memory:');f.usage(0,800,-1);f.usage(1,200,-1);
  store.createWithEvents({id:f.runId,title:'fixture',mode:'observed',workspaceId:'p',createdAt:f.at(-20),threshold:0},f.events.map(e=>({...e,source:'rollout' as const})));
  const manager={approvals:()=>[],results:()=>({}),isLive:()=>false,close:async()=>{}} as unknown as RuntimeManager;
  const service=await startService({store,manager,root:resolve('.'),port:0,workspaces:[]}),path=service.origin+`/api/runs/${f.runId}`,budget=path+`/tasks/${f.taskId}/budget`;
  try{
    assert.equal((await fetch(path+'/work')).status,401);
    const auth=await fetch(service.origin+'/api/session',{method:'POST',headers:{Origin:service.origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'},body:'{}'});
    const headers={Cookie:auth.headers.get('set-cookie')!.split(';')[0]!,Origin:service.origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'};
    const patch=(tokens:unknown,extra={})=>fetch(budget,{method:'PATCH',headers,body:JSON.stringify({tokens,...extra})});
    assert.equal((await patch(1000)).status,200);
    const work=await(await fetch(path+'/work?task='+f.taskId,{headers})).json();assert.equal(work.budgetPercent,100);assert.equal(work.total,1000);
    for(const value of [-1,999,1000.5,1000000001,'1000'])assert.equal((await patch(value)).status,400);
    assert.equal((await patch(1000,{other:1})).status,400);
    assert.equal((await fetch(budget,{method:'PATCH',headers:{...headers,Origin:'https://evil.example'},body:'{"tokens":1000}'})).status,403);
    assert.equal((await fetch(path+`/tasks/${fingerprint('missing')}/budget`,{method:'PATCH',headers,body:'{"tokens":1000}'})).status,404);
    assert.equal((await patch(null)).status,200);assert.equal(store.budget(f.runId,f.taskId),null);
    const state=await(await fetch(service.origin+'/api/state',{headers})).json();assert.equal(state.progress[f.runId].total,1000);
    const cached=await(await fetch(service.origin+'/api/state',{headers})).json();assert.equal(cached.progress[f.runId].total,1000);
    const offset=f.events.length;f.usage(0,1800,0);store.append(f.runId,f.events.slice(offset).map(e=>({...e,source:'rollout' as const})));
    const updated=await(await fetch(service.origin+'/api/state',{headers})).json();assert.equal(updated.progress[f.runId].total,2000);
  }finally{await service.close();store.close();}
});
