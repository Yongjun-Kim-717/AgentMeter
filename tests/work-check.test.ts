import { test } from 'node:test';
import assert from 'node:assert/strict';
import { progressFixture } from './fixtures/progress-fixture.ts';
import { workProgress } from '../packages/core/src/work-progress.ts';
import { workCheck } from '../packages/core/src/work-check.ts';

test('show repeated failures before usage, expire evidence, never label disconnected data healthy',()=>{
  const f=progressFixture();
  f.usage(1,12000,-1);
  for(const t of [-3,-2,-1])f.emit(1,{type:'item_completed',turn_id:f.turns[1],item:{type:'CommandExecution',status:'failed',exit_code:1}},t);
  const w=workProgress(f.events,{now:f.now,budget:12000})!;
  assert.equal(workCheck(w).agentId,w.agents.find(a=>a.kind==='worker')!.id);
  assert.match(workCheck(w).title,/3회/);
  assert.equal(workCheck(w,w.signals,false).level,'unknown');
  assert.equal(workCheck(workProgress(f.events,{now:new Date(f.at(5))})!).level,'unknown');
});
test('no usage is unknown, silent activity is a caution, exact budget is not overrun',()=>{
  const f=progressFixture();
  const get=(budget?:number)=>workProgress(f.events,{now:f.now,budget:budget??null})!;
  assert.equal(workCheck(get()).level,'unknown');
  f.usage(0,2000,-1);
  assert.match(workCheck(get()).title,/공개 활동/);
  assert.match(workCheck(get(2000)).title,/모두/);
  assert.match(workCheck(get(1000)).title,/넘었/);
  f.emit(0,{type:'item_completed',turn_id:f.turns[0],item:{type:'AgentMessage',text:'확인 중',phase:'commentary'}},-.5);
  assert.equal(workCheck(get()).level,'quiet');
});

test('later success must follow the latest failure on the same tool and actor',()=>{
  const f=progressFixture();
  const emit=(i:number,t:number,exit:number,type='CommandExecution')=>f.emit(i,{type:'item_completed',turn_id:f.turns[i],item:{type,status:exit?'failed':'completed',exit_code:exit}},t);
  const report=(budget?:number)=>workProgress(f.events,{now:f.now,budget:budget??null})!;
  f.usage(1,2000,-4.2);
  for(const t of [-4,-3,-2])emit(1,t,1);
  emit(1,-2,0); emit(0,-1,0); emit(1,-1,0,'FileChange'); emit(1,1,0);
  assert.equal(workCheck(report()).level,'attention');
  emit(1,-1.8,0);
  assert.equal(workCheck(report()).level,'watch');
  assert.equal(report().signals[0]?.failure?.successAt,f.at(-1.8));
  assert.equal(workCheck(report(1000)).level,'attention');
  emit(1,-1.3,2);
  assert.equal(workCheck(report()).level,'attention');
  assert.equal(report().signals[0]?.failure?.successAt,null);
});

test('a group with no later success takes priority across agents',()=>{
  const f=progressFixture();
  for(const i of [0,1])for(const minute of [-4,-3,-2])f.emit(i,{type:'item_completed',turn_id:f.turns[i],item:{type:'CommandExecution',status:'failed',exit_code:1}},minute);
  f.emit(0,{type:'item_completed',turn_id:f.turns[0],item:{type:'CommandExecution',status:'completed',exit_code:0}},-1);
  const w=workProgress(f.events,{now:f.now})!;
  assert.equal(w.signals.filter(s=>s.failure).length,2);
  assert.equal(workCheck(w).agentId,w.agents.find(a=>a.kind==='worker')!.id);
  assert.equal(workCheck(w).level,'attention');
});
