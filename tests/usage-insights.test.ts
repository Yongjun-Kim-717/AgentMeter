import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,sep,basename } from 'node:path';
import { prepareUsage,usageReport,periodStart,suggestCategory,quantile } from '../packages/core/src/usage-insights.ts';
import { taskTrace } from '../packages/core/src/task-trace.ts';
import { metaEvent,metadata,initialRolloutState,projectRolloutRow,fingerprint } from '../packages/codex-adapter/src/rollout.ts';
import { projectObserved } from '../packages/core/src/project-observed.ts';
import { Store } from '../packages/storage/src/store.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
import type { StoredEvent,TaskCategory } from '../packages/contracts/src/index.ts';
const now=new Date('2026-11-23T03:00:00Z'),at='2026-11-22T00:00:00Z';
test('request details and overview share a baseline after unassigned usage and counter regression',()=>{
  const s=sample();s.emit(usage(100));s.emit({type:'task_started',turn_id:'regression'});
  for(const n of [200,50,300])s.emit(usage(n));
  const trace=taskTrace(s.events),report=usageReport([s.source()],new Map([['p','P']]),{runId:'main',period:'7d',includeReviews:false,now});
  assert.equal(trace.task?.mainTokens,100);assert.equal(report.selected?.tokens,100);
  assert.equal(trace.agents[0]?.unknownReports,2);assert.equal(report.selected?.completeUsage,false);
});
test('unknown usage remains a partial sum in both request views across later reports',()=>{
  const s=sample();s.emit({type:'task_started',turn_id:'partial'});s.emit(usage(100));s.emit(usage(150));s.emit(usage(200));
  const middle=s.events.find(e=>e.payload.method==='agentmeter/observed-usage'&&(e.payload.usage as Record<string,unknown>)?.total_tokens===150)!;
  middle.payload.usage={total_tokens:null};middle.payload.uncertain=true;
  const trace=taskTrace(s.events),report=usageReport([s.source()],new Map([['p','P']]),{runId:'main',period:'7d',includeReviews:false,now});
  assert.equal(trace.task?.mainTokens,100);assert.equal(report.selected?.tokens,100);assert.equal(trace.agents[0]?.unknownReports,2);
});
function sample(id='main',projectId='p'){
  const m=metadata({type:'session_meta',timestamp:at,payload:{id,cwd:resolve('.'),originator:'Codex Desktop',timestamp:at}})!,state=initialRolloutState();let ordinal=0;
  const events:StoredEvent[]=[{...metaEvent(m,id),seq:1}];
  const emit=(payload:object,time=at)=>{const inputs=projectRolloutRow({ordinal:++ordinal,type:'event_msg',timestamp:time,payload},m,state,id,ordinal*100);for(const e of inputs)events.push({...e,seq:events.length+1});};
  const view=()=>projectObserved({id,workspaceId:projectId,mode:'observed',title:id,createdAt:at,threshold:0},events);
  return {events,emit,view,source:()=>({run:view(),data:prepareUsage(events),categories:{} as Record<string,TaskCategory>})};
}
const usage=(n:number)=>({type:'token_count',info:{total_token_usage:{total_tokens:n,input_tokens:n*.8,output_tokens:n*.2,cached_input_tokens:n*.4}}});
test('Korea calendar periods and report deltas exclude earlier baselines while retaining unassigned usage',()=>{
  assert.equal(periodStart(now,'today').toISOString(),'2026-11-22T15:00:00.000Z');assert.equal(periodStart(now,'7d').toISOString(),'2026-11-16T15:00:00.000Z');
  const s=sample();s.emit(usage(100));s.emit({type:'task_started',turn_id:'t'});s.emit(usage(200),'2026-11-22T14:59:00Z');s.emit(usage(250),'2026-11-22T15:00:00Z');s.emit(usage(250),'2026-11-23T00:00:00Z');
  const report=usageReport([s.source()],new Map([['p','P']]),{runId:'main',period:'today',includeReviews:false,now});
  assert.equal(report.total,50);assert.equal(report.selected!.tokens,150);assert.equal(report.selected!.periodTokens,50);assert.equal(report.share.overall,100);assert.equal(report.breakdown.input,120);assert.equal(report.breakdown.cached,60);
  const full=usageReport([s.source()],new Map([['p','P']]),{runId:'main',period:'7d',includeReviews:false,now});assert.equal(full.total,250);assert.equal(full.coverage.unattributedTokens,100);assert.equal(full.share.overall,60);
});
test('cohorts exclude current, incomplete and interrupted tasks; robust statistics use five completed samples',()=>{
  const s=sample();let total=0;
  for(let i=1;i<=8;i++){s.emit({type:'task_started',turn_id:`t${i}`});s.emit({type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'로그인 오류 수정'}]}});total+=i*100;s.emit(usage(total));if(i<7)s.emit({type:i===6?'turn_aborted':'task_complete',turn_id:`t${i}`});}
  const r=usageReport([s.source()],new Map([['p','P']]),{runId:'main',taskId:fingerprint('t8'),period:'7d',includeReviews:false,now});
  assert.equal(r.comparison.count,5);assert.equal(r.comparison.median,300);assert.equal(r.comparison.q1,200);assert.equal(r.comparison.q3,400);assert.equal(r.comparison.ratio,800/300);assert.equal(r.comparison.percentile,100);assert.equal(r.comparison.provisional,true);
  const source=s.source();source.categories[fingerprint('t1')]='research';const fewer=usageReport([source],new Map([['p','P']]),{runId:'main',taskId:fingerprint('t8'),period:'7d',includeReviews:false,now});assert.equal(fewer.comparison.count,4);assert.equal(fewer.comparison.ratio,null);assert.match(fewer.comparison.reason!,/4\/5/);
  assert.equal(quantile([0,0,0,0,0],.5),0);assert.equal(suggestCategory('설계와 구현을 모두 진행'),'other');assert.equal(suggestCategory('UI 구현'),'implementation');
});
test('review inclusion applies to numerator, denominator and peer totals consistently; missing reports never become free work',()=>{
  const s=sample();s.emit({type:'task_started',turn_id:'t'});s.emit(usage(100));
  const child=sample('guardian');child.events[0]!.payload={...child.events[0]!.payload,parentThreadId:fingerprint('main'),agentKind:'review'};
  child.emit({type:'task_started',turn_id:'r',root_turn_id:'t'});child.emit(usage(900));
  // The parser for this fixture's main metadata uses its own root. Set the explicit link as recorded for a real review child.
  for(const e of child.events)if(e.payload.method==='agentmeter/context')e.payload.rootTurnId=fingerprint('t');
  const merged=[...s.events,...child.events.map(e=>({...e,seq:e.seq+s.events.length}))];const source={run:s.view(),data:prepareUsage(merged),categories:{}};
  const off=usageReport([source],new Map([['p','P']]),{runId:'main',period:'7d',includeReviews:false,now}),on=usageReport([source],new Map([['p','P']]),{runId:'main',period:'7d',includeReviews:true,now});
  assert.equal(off.total,100);assert.equal(on.total,1000);assert.equal(off.selected!.tokens,100);assert.equal(on.selected!.tokens,1000);assert.equal(off.breakdown.review,900);
  const missing=sample('missing');missing.emit({type:'task_started',turn_id:'m'});const unknown=usageReport([missing.source()],new Map([['p','P']]),{runId:'missing',period:'7d',includeReviews:false,now});assert.equal(unknown.selected!.tokens,null);assert.equal(unknown.total,null);assert.equal(unknown.share.overall,null);
  s.emit(usage(10));s.emit(usage(300));const regressed=usageReport([s.source()],new Map([['p','P']]),{runId:'main',period:'7d',includeReviews:false,now});assert.equal(regressed.total,100);assert.equal(regressed.selected!.completeUsage,false);assert.equal(regressed.coverage.unknownReports,2);
});
test('usage API validates queries and category edits, persists user classification, and preserves authentication',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-usage-')),path=join(dir,'test.sqlite');let store=new Store(path);const s=sample();s.emit({type:'task_started',turn_id:'t'});s.emit({type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'오류 수정'}]}});s.emit(usage(100));store.createWithEvents(s.view(),s.events.map(e=>({...e,source:'rollout' as const})));
  store.saveProject({id:'p',path:resolve('.'),name:'P',enabled:true,createdAt:at});
  const manager={approvals:()=>[],results:()=>({}),isLive:()=>false,close:async()=>{},event:()=>{}} as unknown as RuntimeManager;
  const server=await startService({store,manager,root:resolve('.'),workspaces:[],port:0});
  try{
    const headers:Record<string,string>={Origin:server.origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'};const query=server.origin+'/api/usage?run=main&period=7d';assert.equal((await fetch(query)).status,401);
    const auth=await fetch(server.origin+'/api/session',{method:'POST',headers,body:'{}'});headers.Cookie=auth.headers.get('set-cookie')!.split(';')[0]!;
    let report=await(await fetch(query,{headers})).json();assert.equal(report.selected.category,'debugging');
    const patch=(data:object)=>fetch(server.origin+`/api/runs/main/tasks/${fingerprint('t')}/category`,{method:'PATCH',headers,body:JSON.stringify(data)});
    assert.equal((await patch({category:['research']})).status,400);assert.equal((await patch({category:'research'})).status,200);report=await(await fetch(query,{headers})).json();assert.equal(report.selected.category,'research');assert.equal(report.selected.categorySource,'manual');
    assert.equal((await fetch(query+'&reviews=2',{headers})).status,400);assert.equal((await fetch(server.origin+'/api/usage?period=all',{headers})).status,400);assert.equal((await fetch(server.origin+'/api/usage?run=absent',{headers})).status,404);assert.equal((await fetch(query,{headers:{...headers,Origin:'https://evil.example'}})).status,403);
  }finally{await server.close();store.close();}
  try{store=new Store(path);assert.equal(store.taskCategories('main')[fingerprint('t')],'research');store.saveTaskCategory('main',fingerprint('t'),'auto');assert.deepEqual(store.taskCategories('main'),{});store.close();}finally{const target=resolve(dir);if(!target.startsWith(resolve(tmpdir())+sep)||!basename(target).startsWith('agentmeter-usage-'))throw new Error('Unsafe cleanup');await rm(target,{recursive:true,force:true});}
});
