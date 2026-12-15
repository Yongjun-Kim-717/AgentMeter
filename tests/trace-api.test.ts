import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Store } from '../packages/storage/src/store.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
import { metadata,metaEvent,initialRolloutState,projectRolloutRow,fingerprint } from '../packages/codex-adapter/src/rollout.ts';
test('trace API authenticates, returns old request evidence and validates history scope',async()=>{
  const store=new Store(':memory:');const at='2026-11-22T00:00:00Z';
  const m=metadata({type:'session_meta',payload:{id:'main',cwd:process.cwd(),timestamp:at,originator:'Codex Desktop'}})!;
  const state=initialRolloutState(),events=[metaEvent(m,'file')];
  const payloads=[{type:'task_started',turn_id:'t'},{type:'item_completed',turn_id:'t',item:{type:'UserMessage',content:[{type:'text',text:'요청 원문'}]}},...Array.from({length:100},()=>({type:'token_count',info:{total_token_usage:{total_tokens:100}}})),{type:'turn_aborted',turn_id:'t',reason:'interrupted'}];
  payloads.forEach((payload,i)=>events.push(...projectRolloutRow({type:'event_msg',timestamp:at,ordinal:i+1,payload},m,state,'file',i*100)));
  store.createWithEvents({id:'observed',mode:'observed',title:'test',workspaceId:'test',createdAt:at,threshold:0},events);
  const manager={approvals:()=>[],results:()=>({}),isLive:()=>false,close:async()=>{},event:()=>{}} as unknown as RuntimeManager;
  const service=await startService({store,manager,root:resolve('.'),port:0,workspaces:[]});
  try{
    const path=service.origin+'/api/runs/observed/trace';assert.equal((await fetch(path)).status,401);
    const auth=await fetch(service.origin+'/api/session',{method:'POST',headers:{Origin:service.origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'},body:'{}'});
    const headers={Cookie:auth.headers.get('set-cookie')!.split(';')[0]!};
    const first=await(await fetch(path,{headers})).json();assert.equal(first.prompts[0].text,'요청 원문');assert.equal(first.events.length,40);assert.equal(first.interruptions[0].reason,'interrupted');
    const second=await(await fetch(path+`?task=${fingerprint('t')}&before=${first.nextBefore}`,{headers})).json();assert.equal(second.events.some((e:{sequence:number})=>first.events.some((a:{sequence:number})=>a.sequence===e.sequence)),false);
    assert.equal((await fetch(path+'?task=invalid',{headers})).status,400);
    assert.equal((await fetch(path+'?before=999999',{headers})).status,404);
    assert.equal((await fetch(path,{headers:{...headers,Origin:'https://evil.example'}})).status,403);
    assert.equal((await fetch(service.origin+'/api/runs/missing/trace',{headers})).status,404);
  }finally{await service.close();store.close();}
});
