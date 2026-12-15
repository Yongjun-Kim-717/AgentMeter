import { randomUUID } from 'node:crypto';
import { metadata,metaEvent,initialRolloutState,projectRolloutRow,fingerprint } from '../../packages/codex-adapter/src/rollout.ts';
import type { StoredEvent } from '../../packages/contracts/src/index.ts';
export function progressFixture(now=new Date('2026-12-05T12:00:00Z')){
  const events:StoredEvent[]=[],ids=[randomUUID(),randomUUID(),randomUUID()],turns=[randomUUID(),randomUUID(),randomUUID()];
  const at=(minutes:number)=>new Date(now.getTime()+minutes*60000).toISOString();
  const sources=ids.map((id,i)=>{const meta=metadata({type:'session_meta',payload:{id,cwd:process.cwd(),timestamp:at(-20),originator:'Codex Desktop',...(i?{parent_thread_id:ids[0]}:{}),...(i===2?{source:{subagent:{other:'guardian'}}}:{})}})!;
    events.push({...metaEvent(meta,`file-${i}`),seq:events.length+1});return {meta,state:initialRolloutState(),ordinal:0};});
  const emit=(i:number,payload:object,minutes:number)=>{const s=sources[i]!;for(const e of projectRolloutRow({type:'event_msg',timestamp:at(minutes),ordinal:++s.ordinal,payload},s.meta,s.state,`file-${i}`,s.ordinal*100))events.push({...e,seq:events.length+1});};
  ids.forEach((_,i)=>emit(i,{type:'task_started',turn_id:turns[i],root_turn_id:turns[0]},-20));
  emit(0,{type:'item_completed',turn_id:turns[0],item:{type:'UserMessage',content:[{type:'text',text:'관측 화면 구현 및 검수'}]}},-19);
  emit(0,{type:'item_completed',turn_id:turns[0],item:{type:'CollabAgentToolCall',tool:'spawnAgent',receiver_thread_ids:[ids[1]],prompt:'테스트 담당: API 인증과 사용량 집계 회귀 검사를 수행하세요.'}},-18);
  const usage=(i:number,total:number,minutes:number)=>emit(i,{type:'token_count',turn_id:turns[i],info:{total_token_usage:{total_tokens:total,input_tokens:total,output_tokens:0,cached_input_tokens:0}}},minutes);
  return {events,ids,turns,now,at,emit,usage,taskId:fingerprint(turns[0]!),runId:'desktop-'+fingerprint(ids[0]!)};
}
