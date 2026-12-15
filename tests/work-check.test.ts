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
