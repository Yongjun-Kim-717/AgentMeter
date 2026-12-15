import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../packages/storage/src/store.ts';
import { progressFixture } from './fixtures/progress-fixture.ts';
import { workProgress } from '../packages/core/src/work-progress.ts';
import { protectContext,maskText } from '../packages/codex-adapter/src/privacy.ts';
import { validateSettings } from '../packages/core/src/local-settings.ts';
import { resolve } from 'node:path';

test('failure clusters do not mix actors, tools, codes, successful calls or internal reviewers',()=>{
  const f=progressFixture();
  const tool=(i:number,code:number,time:number,type='CommandExecution')=>f.emit(i,{type:'item_completed',turn_id:f.turns[i],item:{type,status:code?'failed':'completed',exit_code:code}},time);
  tool(1,1,-5);tool(1,1,-4);tool(1,1,-3);tool(1,2,-3);tool(0,1,-3);tool(1,1,-3,'FileChange');tool(1,0,-2.5);
  for(const t of [-3,-2,-1])tool(2,1,t);
  assert.equal(workProgress(f.events,{now:f.now})!.signals.filter(s=>s.id.startsWith('failure:')).length,0);
  const inputs=(from=0)=>f.events.slice(from).map(e=>({...e,source:'rollout' as const}));
  const store=new Store(':memory:');
  try{
    store.createWithEvents({id:f.runId,mode:'observed',title:'demo',workspaceId:'p',threshold:0,createdAt:f.at(-20)},inputs());
    const offset=f.events.length;tool(1,1,-1.4);f.usage(1,1200,-1.2);f.usage(2,99999,-1.1);
    store.append(f.runId,inputs(offset));store.append(f.runId,inputs(offset));
    const expected=workProgress(store.events(f.runId),{now:f.now})!;
    store.events=()=>{throw Error('archive read');};
    const actual=store.work(f.runId,f.taskId,f.now)!;
    assert.deepEqual(actual.buckets,expected.buckets);assert.deepEqual(actual.signals,expected.signals);
    assert.equal(actual.signals.filter(s=>s.id.startsWith('failure:')).length,1);
    assert.match(actual.signals[0]!.title,/3회/);
    assert.equal(actual.buckets.find(b=>b.tokens===1200)?.failures,1);
    assert.equal(actual.buckets.reduce((n,b)=>n+(b.tokens??0),0),1200);
    assert.equal(store.work(f.runId,f.taskId,new Date(f.at(11)))!.buckets.length,0);
  }finally{store.close();}
});
test('adjacent windows are disjoint and counter regression stays unknown',()=>{
  const f=progressFixture();f.usage(0,12,-10);f.usage(0,19,-1);f.usage(0,5,0);
  const prev=workProgress(f.events,{now:new Date(f.at(-10))})!,now=workProgress(f.events,{now:f.now})!;
  assert.equal(prev.buckets[0]?.tokens,12);assert.equal(now.buckets.length,2);
  assert.equal(now.buckets[0]?.tokens,null);assert.equal(now.buckets[0]?.unknown,1);assert.equal(now.buckets[1]?.tokens,7);
});
test('a public agent path labels the receiver without inventing its assignment',()=>{
  const f=progressFixture();
  const events=f.events.filter(e=>e.payload.kind!=='delegation');
  const start=f.events.length;
  f.emit(0,{type:'item_completed',turn_id:f.turns[0],item:{type:'SubAgentActivity',kind:'started',agent_path:'/root/test_checker',agent_thread_id:f.ids[1]}},-2);
  events.push(...f.events.slice(start));
  const worker=workProgress(events,{now:f.now})!.agents.find(a=>a.kind==='worker')!;
  assert.match(worker.role,/test_checker/);assert.equal(worker.roleEvidence,null);
  const hidden=events.map(e=>({...protectContext({...e,source:'rollout'},'metadata'),seq:e.seq}));
  assert.doesNotMatch(JSON.stringify(hidden),/test_checker/);
});

test('body-free mode removes stored text and filenames without changing attribution or totals',()=>{
  const f=progressFixture();f.usage(0,150,-3);f.usage(1,90,-2);
  f.emit(0,{type:'item_completed',turn_id:f.turns[0],item:{type:'FileChange',changes:{'private.ts':{}}}},-1);
  const rows=f.events.map(e=>({...protectContext({...e,source:'rollout'},'metadata'),seq:e.seq}));
  assert.doesNotMatch(JSON.stringify(rows),/private\.ts|테스트 담당|관측 화면/);
  const work=workProgress(rows,{now:f.now})!;assert.equal(work.total,240);assert.equal(work.agents.length,2);
  const config={schemaVersion:1,workspace:resolve('.'),data:resolve('data'),codexHome:resolve('test-home'),port:4300};
  assert.equal(validateSettings({...config,contentMode:'metadata'}).contentMode,'metadata');
  assert.throws(()=>validateSettings({...config,contentMode:'raw'}));
});
test('redaction handles common key patterns, bearer headers, paths and spaces in quoted secrets',()=>{
  const marker='synthetic-only-value';
  const input=['sk-'+marker,'Bearer '+marker,'password="'+marker+' extra"',marker+'@example.invalid','/home/'+marker+'/x'].join(' ');
  assert.doesNotMatch(maskText(input),/synthetic-only-value|extra/);
});
