import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { join,resolve,sep } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../packages/storage/src/store.ts';
import { projectObserved } from '../packages/core/src/project-observed.ts';
import { workProgress } from '../packages/core/src/work-progress.ts';
import { buildTasks } from '../packages/core/src/task-trace.ts';
import { progressFixture } from './fixtures/progress-fixture.ts';
import type { RunInfo,StoredEvent,EventInput } from '../packages/contracts/src/index.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';

const info=(id:string):RunInfo=>({id,title:'fixture',workspaceId:'p',mode:'observed',createdAt:'2026-12-05T00:00:00Z',threshold:0});
const inputs=(events:StoredEvent[]):EventInput[]=>events.map(e=>({...e,source:'rollout'}));
function compare(store:Store,id:string,now:Date){
  const events=store.events(id),expected=projectObserved(info(id),events),actual=store.get(id)!;
  assert.deepEqual({...actual,timeline:[],trend:[]},{...expected,...store.preferences(id),timeline:[],trend:[]});
  const tasks=buildTasks(events).tasks;
  for(const t of tasks){const taskId=t.summary.id;assert.deepEqual(store.work(id,taskId,now),workProgress(events,{taskId,budget:store.budget(id,taskId),now}));}
}

test('incremental tasks match full replay across roles, interleaved actors, turns, activity and counter regressions',()=>{
  const f=progressFixture(),store=new Store(':memory:');store.create(info(f.runId));
  try{
    store.append(f.runId,inputs(f.events));compare(store,f.runId,f.now);
    let offset=f.events.length;
    const append=()=>{store.append(f.runId,inputs(f.events.slice(offset)));offset=f.events.length;compare(store,f.runId,f.now);};
    f.usage(0,100,-9);f.usage(1,30,-10);f.usage(2,700,-8);append();
    f.usage(0,160,-6);f.usage(1,50,-7);append();
    f.emit(1,{type:'item_completed',turn_id:f.turns[1],item:{type:'UserMessage',content:[{type:'text',text:'직접 받은 담당 지시'}]}},-5);
    f.emit(1,{type:'item_completed',turn_id:f.turns[1],item:{type:'AgentMessage',phase:'commentary',text:'진행 확인'}},-4);append();
    f.emit(0,{type:'task_started',turn_id:'second-root'},-3);f.usage(0,200,-2);append();
    f.emit(1,{type:'turn_aborted',turn_id:f.turns[1],reason:'interrupted'},-1);append();
    f.usage(0,10,0);append();f.usage(0,300,1);append();
    store.saveBudget(f.runId,store.task(f.runId)!.id,1000);compare(store,f.runId,new Date(f.now.getTime()+3600000));
  }finally{store.close();}
});

test('normal ingestion and reopening never load prior events; duplicate and rollback do not change aggregates',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'agentmeter-incremental-')),path=join(folder,'test.sqlite');
  let store=new Store(path);const f=progressFixture();
  try{
    for(let i=1;i<=1000;i++)f.usage(0,i,-1+i/10000);
    store.createWithEvents(info(f.runId),inputs(f.events));compare(store,f.runId,f.now);
    const prior=store.get(f.runId)!,before=store.projectionStats();
    store.events=()=>{throw Error('live path read the archive');};
    let offset=f.events.length;f.usage(0,1001,0);const added=inputs(f.events.slice(offset));store.append(f.runId,added);
    assert.equal(store.get(f.runId)!.totalTokens,1001);assert.equal(store.work(f.runId,undefined,f.now)!.total,1001);
    assert.equal(store.projectionStats().appliedEvents-before.appliedEvents,2);assert.equal(store.projectionStats().rebuilds,before.rebuilds);
    const cursor=store.cursor();store.append(f.runId,added);assert.equal(store.cursor(),cursor);
    offset=f.events.length;f.usage(0,1002,1);
    assert.throws(()=>store.append(f.runId,[...inputs(f.events.slice(offset)),{...added[0]!,payload:{bad:'conflict'}}]),/Conflicting/);
    assert.equal(store.work(f.runId,undefined,f.now)!.total,1001);
    store.close();store=new Store(path);store.events=()=>{throw Error('restart read the archive');};store.recover();
    assert.equal(store.get(f.runId)!.totalTokens,1001);assert.equal(store.projectionStats().replayedEvents,0);assert.equal(store.get(f.runId)!.requestCount,prior.requestCount);
  }finally{store.close();const target=resolve(folder);assert(target.startsWith(resolve(tmpdir())+sep));await rm(target,{recursive:true,force:true});}
});

test('late records and late explicit attribution repair only the affected session and agree with replay',()=>{
  const store=new Store(':memory:'),f=progressFixture();
  try{
    store.createWithEvents(info(f.runId),inputs(f.events));let offset=f.events.length;
    f.usage(0,200,-1);store.append(f.runId,inputs(f.events.slice(offset)));offset=f.events.length;
    f.usage(0,100,-2);store.append(f.runId,inputs(f.events.slice(offset)));compare(store,f.runId,f.now);assert.equal(store.projectionStats().rebuilds,1);
    offset=f.events.length;f.emit(1,{type:'task_started',turn_id:'late-child',root_turn_id:'late-root'},0);f.usage(1,30,1);store.append(f.runId,inputs(f.events.slice(offset)));offset=f.events.length;
    f.emit(0,{type:'task_started',turn_id:'late-root'},2);store.append(f.runId,inputs(f.events.slice(offset)));compare(store,f.runId,new Date(f.now.getTime()+180000));
    assert.equal(store.projectionStats().rebuilds,2);
  }finally{store.close();}
});

test('schema 5 histories migrate once, then persisted projections survive restart without replay',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'agentmeter-incremental-')),path=join(folder,'test.sqlite'),f=progressFixture();let store=new Store(path);
  try{
    f.usage(0,100,-1);store.createWithEvents(info(f.runId),inputs(f.events));store.close();
    const db=new DatabaseSync(path);for(const table of ['live_projection','live_agents','live_tasks','live_task_agents','live_turns','live_usage','live_pending','live_pending_base'])db.exec(`DROP TABLE ${table}`);db.exec('PRAGMA user_version=5');db.close();
    store=new Store(path);store.recover();assert.equal(store.projectionStats().rebuilds,1);compare(store,f.runId,f.now);
    store.close();store=new Store(path);store.recover();assert.equal(store.projectionStats().replayedEvents,0);compare(store,f.runId,f.now);
  }finally{store.close();const target=resolve(folder);assert(target.startsWith(resolve(tmpdir())+sep));await rm(target,{recursive:true,force:true});}
});

test('missing counters and a context arriving before its numeric report stay unknown, then repair correctly',()=>{
  const store=new Store(':memory:'),f=progressFixture();
  try{
    store.createWithEvents(info(f.runId),inputs(f.events));let offset=f.events.length;f.usage(0,100,-3);store.append(f.runId,inputs(f.events.slice(offset)));offset=f.events.length;
    f.usage(0,200,-2);const pair=inputs(f.events.slice(offset));store.append(f.runId,[pair[1]!]);compare(store,f.runId,f.now);
    assert.equal(store.work(f.runId,undefined,f.now)!.recent.unknownReports,1);
    store.append(f.runId,[pair[0]!]);compare(store,f.runId,f.now);assert.equal(store.work(f.runId,undefined,f.now)!.total,200);
    offset=f.events.length;f.usage(0,300,-1);const broken=inputs(f.events.slice(offset));(broken[0]!.payload.usage as Record<string,unknown>).total_tokens=null;
    store.append(f.runId,broken);compare(store,f.runId,f.now);offset=f.events.length;f.usage(0,400,0);store.append(f.runId,inputs(f.events.slice(offset)));compare(store,f.runId,f.now);
    assert.equal(store.work(f.runId,undefined,f.now)!.total,200);assert.equal(store.work(f.runId,undefined,f.now)!.partial,true);
  }finally{store.close();}
});

test('checkpoint failure rolls back raw records and already updated materialized totals together',()=>{
  const store=new Store(':memory:'),f=progressFixture();
  try{
    store.createWithEvents(info(f.runId),inputs(f.events));const prior=store.work(f.runId,undefined,f.now),cursor=store.cursor(),offset=f.events.length;
    f.usage(0,100,0);const circular:Record<string,unknown>={};circular.self=circular;
    assert.throws(()=>store.ingestSource(info(f.runId),'source',circular,inputs(f.events.slice(offset))),/circular/i);
    assert.equal(store.cursor(),cursor);assert.deepEqual(store.work(f.runId,undefined,f.now),prior);assert.equal(store.checkpoint('source'),null);
    store.ingestSource(info(f.runId),'source',{offset:10},inputs(f.events.slice(offset)));compare(store,f.runId,f.now);
  }finally{store.close();}
});

test('live state, work and budget endpoints avoid archives; explicitly requested history still loads it',async()=>{
  const store=new Store(':memory:'),f=progressFixture();f.usage(0,100,-1);store.createWithEvents(info(f.runId),inputs(f.events));
  const manager={approvals:()=>[],results:()=>({}),isLive:()=>false,close:async()=>{},event:()=>{}} as unknown as RuntimeManager;
  const service=await startService({store,manager,root:resolve('.'),port:0,workspaces:[]});
  let archiveReads=0;const original=store.events.bind(store);store.events=id=>{archiveReads++;return original(id);};
  try{
    const auth=await fetch(service.origin+'/api/session',{method:'POST',headers:{Origin:service.origin,'X-AgentMeter-Client':'1','Content-Type':'application/json'},body:'{}'});
    const headers={Cookie:auth.headers.get('set-cookie')!.split(';')[0]!,Origin:service.origin,'X-AgentMeter-Client':'1','Content-Type':'application/json'};
    for(const path of ['/api/state',`/api/runs/${f.runId}/work`]){const response=await fetch(service.origin+path,{headers});assert.equal(response.status,200);await response.json();}
    assert.equal((await fetch(service.origin+`/api/runs/${f.runId}/tasks/${f.taskId}/budget`,{method:'PATCH',headers,body:'{"tokens":1000}'})).status,200);
    assert.equal(archiveReads,0);
    assert.equal((await fetch(service.origin+`/api/runs/${f.runId}/trace`,{headers})).status,200);assert.equal(archiveReads,1);
    assert.equal((await fetch(service.origin+`/api/usage?run=${f.runId}`,{headers})).status,200);assert.equal(archiveReads,2);
  }finally{await service.close();store.close();}
});
