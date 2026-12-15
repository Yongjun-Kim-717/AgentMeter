import { test } from 'node:test';
import assert from 'node:assert/strict';
import { metadata, metaEvent, initialRolloutState, projectRolloutRow, fingerprint } from '../packages/codex-adapter/src/rollout.ts';
import { taskTrace } from '../packages/core/src/task-trace.ts';
import { projectObserved } from '../packages/core/src/project-observed.ts';
import type { StoredEvent } from '../packages/contracts/src/index.ts';
const at=(s:number)=>new Date(Date.UTC(2026,10,22,0,0,s)).toISOString();
const usage=(n:number)=>({type:'token_count',info:{total_token_usage:{total_tokens:n,input_tokens:n-2,output_tokens:2}}});
function fixture(){
  const events:StoredEvent[]=[];
  function agent(id:string,parent?:string,review=false){
    const m=metadata({type:'session_meta',timestamp:at(0),payload:{id,cwd:process.cwd(),timestamp:at(0),originator:'Codex Desktop',...(parent?{parent_thread_id:parent}:{}),...(review?{source:{subagent:{other:'guardian'}}}:{})}})!;
    const state=initialRolloutState();let ordinal=0;
    const meta=metaEvent(m,id);events.push({...meta,seq:events.length+1});
    return (second:number,payload:object)=>{for(const event of projectRolloutRow({type:'event_msg',ordinal:++ordinal,timestamp:at(second),payload},m,state,id,ordinal*100))events.push({...event,seq:events.length+1});};
  }
  return {events,agent};
}
test('two user requests preserve prompts, real delegation, public outcomes and per-request usage',()=>{
  const {events,agent}=fixture(),main=agent('main'),child=agent('worker','main'),review=agent('review','main',true);
  main(1,{type:'task_started',turn_id:'one',root_turn_id:'one'});
  main(2,{type:'item_completed',turn_id:'one',item:{type:'UserMessage',content:[{type:'text',text:'첫 요청: API와 화면을 구현해줘'}]}});
  main(3,usage(100));
  main(4,{type:'item_completed',turn_id:'one',item:{type:'CollabAgentToolCall',tool:'spawn_agent',receiver_thread_ids:['worker'],prompt:'화면 구현을 담당해줘',status:'completed'}});
  child(5,{type:'task_started',turn_id:'child-one',root_turn_id:'one'});
  child(5,{type:'item_completed',turn_id:'child-one',item:{type:'UserMessage',content:[{type:'text',text:'전달받은 화면 구현 지시'}]}});child(6,usage(30));
  review(5,{type:'task_started',turn_id:'review-one',root_turn_id:'one'});review(6,usage(10));
  review(7,{type:'item_completed',turn_id:'review-one',item:{type:'UserMessage',content:[{type:'text',text:'INTERNAL APPROVAL SECRET'}]}});
  main(8,{type:'item_completed',turn_id:'one',item:{type:'Reasoning',raw_content:['SECRET CHAIN OF THOUGHT']}});
  main(9,{type:'item_completed',turn_id:'one',item:{type:'AgentMessage',phase:'commentary',content:[{type:'Text',text:'API를 구현했고 검증 중입니다.'}]}});
  child(10,{type:'task_complete',turn_id:'child-one',root_turn_id:'one'});
  main(11,{type:'item_completed',turn_id:'one',item:{type:'AgentMessage',phase:'final_answer',content:[{type:'Text',text:'구현을 완료했습니다.'}]}});
  main(12,{type:'task_complete',turn_id:'one',root_turn_id:'one'});
  main(13,{type:'task_started',turn_id:'two',root_turn_id:'two'});
  main(14,{type:'item_completed',turn_id:'two',item:{type:'UserMessage',content:[{type:'text',text:'두 번째 요청: 테스트해줘'}]}});
  main(15,usage(140));main(16,usage(140));
  const first=taskTrace(events,{taskId:fingerprint('one')});
  assert.equal(first.tasks.length,2);assert.equal(first.task?.status,'completed');
  assert.equal(first.prompts[0]?.text,'첫 요청: API와 화면을 구현해줘');
  assert.equal(first.delegations[0]?.text,'화면 구현을 담당해줘');assert.deepEqual(first.delegations[0]?.receivers,[fingerprint('worker')]);
  assert.equal(first.delegations[1]?.kind,'assignment');assert.equal(first.delegations[1]?.text,'전달받은 화면 구현 지시');
  assert.equal(first.messages.length,2);assert.equal(first.task?.mainTokens,100);assert.equal(first.task?.workerTokens,30);assert.equal(first.task?.reviewTokens,10);
  assert.equal(first.events.some(e=>e.agentId===fingerprint('review')),false);
  assert.doesNotMatch(JSON.stringify(events),/SECRET/u);
  const second=taskTrace(events);assert.equal(second.task?.mainTokens,40);assert.equal(second.task?.workers,0);assert.equal(second.task?.reviews,0);assert.equal(second.delegations.length,0);
});
test('old interruption retains reason and source, history pagination reaches it without duplicates',()=>{
  const {events,agent}=fixture(),main=agent('main'),review=agent('review','main',true);
  main(1,{type:'task_started',turn_id:'task'});
  review(2,{type:'task_started',turn_id:'r1',root_turn_id:'task'});
  review(3,{type:'turn_aborted',turn_id:'r1',root_turn_id:'task',reason:'interrupted',duration_ms:1200});
  for(let i=0;i<300;i++)main(4+i,{type:'item_completed',turn_id:'task',item:{type:'CommandExecution',status:'completed',exit_code:0,command:'DO NOT STORE COMMAND',aggregated_output:'PRIVATE OUTPUT'}});
  main(305,{type:'task_complete',turn_id:'task'});
  const first=taskTrace(events,{reviews:true});
  assert.equal(first.interruptions[0]?.reason,'interrupted');assert.equal(first.interruptions[0]?.source.eventType,'turn_aborted');
  assert.equal(first.interruptions[0]?.source.ordinal,2);assert.equal(first.interruptions[0]?.durationMs,1200);
  const seen=new Set(first.events.map(e=>e.sequence));let next=first.nextBefore;
  while(next){const page=taskTrace(events,{reviews:true,before:next});for(const e of page.events){assert.equal(seen.has(e.sequence),false);seen.add(e.sequence);}next=page.nextBefore;}
  assert.equal(seen.size,first.totalEvents);assert.ok(seen.has(first.interruptions[0]!.sequence));
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE OUTPUT|DO NOT STORE COMMAND/u);
  const view=projectObserved({id:'run',mode:'observed',title:'test',workspaceId:'project',createdAt:at(0),threshold:0},events);
  assert.equal(view.status,'completed'); // An internal interrupted review is not a stopped user task.
});
test('an interrupted worker requires attention while unlinked child activity is never guessed from timestamps',()=>{
  const {events,agent}=fixture(),main=agent('main'),worker=agent('worker','main'),unknown=agent('other','main');
  main(1,{type:'task_started',turn_id:'task'});worker(2,{type:'task_started',turn_id:'w',root_turn_id:'task'});
  unknown(3,{type:'task_started',turn_id:'unknown'});unknown(4,usage(500));
  worker(5,{type:'turn_aborted',turn_id:'w',root_turn_id:'task',reason:'interrupted'});main(6,{type:'task_complete',turn_id:'task'});
  const value=taskTrace(events);assert.equal(value.task?.status,'needs-attention');assert.equal(value.task?.workers,1);assert.equal(value.task?.workerTokens,null);assert.ok(value.unmappedEvents>=2);
});
test('explicit delegation keeps a missing child visible as unknown rather than inventing progress',()=>{
  const {events,agent}=fixture(),main=agent('main');main(1,{type:'task_started',turn_id:'task'});
  main(2,{type:'item_completed',turn_id:'task',item:{type:'CollabAgentToolCall',tool:'spawn_agent',receiver_thread_ids:['missing'],prompt:'테스트 담당'}});
  const value=taskTrace(events);assert.equal(value.task?.workers,1);assert.equal(value.agents.find(a=>a.id===fingerprint('missing'))?.status,'unknown');assert.equal(value.task?.workerTokens,null);
});
