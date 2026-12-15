import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../../packages/storage/src/store.ts';
import type { ControlConnection } from '../../apps/service/src/desktop-control.ts';
import { RpcError } from '../../packages/codex-adapter/src/client.ts';
import { metadata, metaEvent, initialRolloutState, projectRolloutRow, fingerprint } from '../../packages/codex-adapter/src/rollout.ts';

export function controlFixture() {
  const store = new Store(':memory:'), ids:string[]=[randomUUID(),randomUUID(),randomUUID()], turns:string[]=[randomUUID(),randomUUID(),randomUUID()];
  const at=new Date().toISOString(), runId='desktop-'+fingerprint(ids[0]!);
  store.saveProject({id:'project',name:'Control test',path:process.cwd(),enabled:true,createdAt:at});
  store.create({id:runId,mode:'observed',title:'중단 검증용 합성 세션',workspaceId:'project',createdAt:at,threshold:0});
  ids.forEach((id,i)=>{
    const m=metadata({type:'session_meta',payload:{id,cwd:process.cwd(),timestamp:at,originator:'Codex Desktop',...(i?{parent_thread_id:ids[0]}:{}),...(i===2?{source:{subagent:{other:'guardian'}}}:{})}})!;
    const state=initialRolloutState();
    store.append(runId,[metaEvent(m,'test-file-'+i),...projectRolloutRow({type:'event_msg',timestamp:at,ordinal:1,payload:{type:'task_started',turn_id:turns[i],root_turn_id:turns[0]}},m,state,'test-file-'+i,0)]);
  });
  const active=new Set(ids);
  let result='interrupted', sent=0, closed=0, unavailable=false, behavior='normal';
  const calls:string[]=[];
  const connect=():ControlConnection=>({start:async()=>{if(unavailable)throw new Error('offline');},close:async()=>{closed++;},request:async<T>(method:string,params?:unknown)=>{
    calls.push(method);const p=params as {threadId:string;turnId:string};
    if(method==='thread/loaded/list')return {data:ids} as T;
    if(method==='thread/read'){
      if(sent && behavior==='disconnect')throw new Error('disconnected');
      return {thread:{id:p.threadId,turns:[{id:turns[ids.indexOf(p.threadId)],status:active.has(p.threadId)?'inProgress':result}]}} as T;
    }
    if(method==='turn/interrupt'){
      sent++;
      if(behavior==='reject')throw new RpcError(-32000,'rejected');
      assert.equal(p.turnId,turns[ids.indexOf(p.threadId)]);
      if(behavior!=='pending')active.delete(p.threadId);
      return {} as T;
    }
    throw new Error('Unexpected method '+method);
  }});
  return {store,runId,ids,turns,taskId:fingerprint(turns[0]!),connect,calls,
    get sent(){return sent;},get closed(){return closed;},setActive(v:boolean){active.clear();if(v)ids.forEach(id=>active.add(id));},setResult(v:string){result=v;},setUnavailable(){unavailable=true;},setBehavior(v:string){behavior=v;}};
}
