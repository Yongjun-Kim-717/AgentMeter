import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DesktopControl } from '../apps/service/src/desktop-control.ts';
import { fingerprint } from '../packages/codex-adapter/src/rollout.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';

import { controlFixture } from './fixtures/control-fixture.ts';

test('Desktop control exposes only loaded main/worker exact turns and confirms server interruption',async()=>{
  const f=controlFixture();try{
    const control=new DesktopControl(f.store,{connect:f.connect,confirmMs:1});
    const state=await control.state(f.runId,f.taskId);assert.equal(state.targets.length,2);
    const target=state.targets.find(t=>t.kind==='worker')!;
    const response=await control.interrupt(f.runId,f.taskId,target.agentId,target.turnId,randomUUID());
    assert.equal(response.outcome,'interrupted');assert.equal(f.sent,1);
    const after=await control.state(f.runId,f.taskId);
    assert.deepEqual(after.history.map(h=>h.status),['requested','acknowledged','interrupted']);
    assert.deepEqual(after.targets.map(t=>t.kind),['main'],'stopping one actor does not claim other actors stopped');
    assert.equal(f.store.get(f.runId)?.status,'running','RPC acknowledgment never fabricates rollout status');
    assert.ok(f.calls.every(m=>['thread/loaded/list','thread/read','turn/interrupt'].includes(m)));
    assert.equal(f.closed,3);
  }finally{f.store.close();}
});

test('Desktop control refuses stale, review and unrelated targets without sending an interrupt',async()=>{
  const f=controlFixture();try{
    const control=new DesktopControl(f.store,{connect:f.connect});
    for(const [a,t] of [[f.ids[0]!,randomUUID()],[f.ids[2]!,f.turns[2]!],[randomUUID(),f.turns[0]!]]){
      assert.equal((await control.interrupt(f.runId,f.taskId,fingerprint(a!),fingerprint(t!),randomUUID())).outcome,'rejected');
    }
    f.setActive(false);
    assert.equal((await control.interrupt(f.runId,f.taskId,fingerprint(f.ids[0]!),fingerprint(f.turns[0]!),randomUUID())).outcome,'rejected');
    assert.equal(f.sent,0);
  }finally{f.store.close();}
});

for(const [behavior,expected] of [['pending','unconfirmed'],['disconnect','unknown'],['reject','rejected']])test('Desktop interrupt distinguishes '+behavior,async()=>{
  const f=controlFixture();try{
    f.setBehavior(behavior!);const control=new DesktopControl(f.store,{connect:f.connect,confirmMs:1});
    assert.equal((await control.interrupt(f.runId,f.taskId,fingerprint(f.ids[0]!),fingerprint(f.turns[0]!),randomUUID())).outcome,expected);
    assert.equal(f.sent,1);
  }finally{f.store.close();}
});

test('Unavailable server fails closed; normal completion is never claimed as interruption',async()=>{
  const f=controlFixture();try{
    const control=new DesktopControl(f.store,{connect:f.connect,confirmMs:1});f.setResult('completed');
    assert.equal((await control.interrupt(f.runId,f.taskId,fingerprint(f.ids[0]!),fingerprint(f.turns[0]!),randomUUID())).outcome,'finished-before-confirmation');
    f.setUnavailable();const state=await control.state(f.runId,f.taskId);assert.equal(state.available,false);assert.deepEqual(state.targets,[]);
  }finally{f.store.close();}
});

test('Disabled projects, unknown requests and relative sockets cannot control any process',async()=>{
  const f=controlFixture();try{
    assert.throws(()=>new DesktopControl(f.store,{socket:'relative.sock'}),/absolute/);
    const control=new DesktopControl(f.store,{connect:f.connect});
    await assert.rejects(control.state(f.runId,fingerprint('unknown')),/요청 기록/);
    f.store.saveProject({...f.store.projects()[0]!,enabled:false});
    await assert.rejects(control.interrupt(f.runId,f.taskId,fingerprint(f.ids[0]!),fingerprint(f.turns[0]!),randomUUID()),/수집 중인/);
    assert.equal(f.calls.length,0);
  }finally{f.store.close();}
});

test('Desktop interrupt API authenticates, binds task identity and deduplicates a confirmed command',async()=>{
  const f=controlFixture();
  const manager={approvals:()=>[],results:()=>({}),isLive:()=>false,close:async()=>{}} as unknown as RuntimeManager;
  const service=await startService({store:f.store,manager,desktopControl:new DesktopControl(f.store,{connect:f.connect}),root:resolve('.'),port:0,workspaces:[]});
  const url=service.origin+`/api/runs/${f.runId}/tasks/${f.taskId}/interrupt`;
  try{
    assert.equal((await fetch(url)).status,401);
    const auth=await fetch(service.origin+'/api/session',{method:'POST',headers:{Origin:service.origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'},body:'{}'});
    const headers={Cookie:auth.headers.get('set-cookie')!.split(';')[0]!,Origin:service.origin,'Content-Type':'application/json','X-AgentMeter-Client':'1','Idempotency-Key':randomUUID()};
    const request={method:'POST',headers,body:JSON.stringify({agentId:fingerprint(f.ids[0]!),turnId:fingerprint(f.turns[0]!)})};
    assert.equal((await fetch(url,{...request,headers:{...headers,Origin:'https://evil.example'}})).status,403);
    assert.equal((await (await fetch(url,request)).json()).outcome,'interrupted');
    assert.equal((await (await fetch(url,request)).json()).outcome,'interrupted');assert.equal(f.sent,1);
    assert.equal((await fetch(url,{...request,body:JSON.stringify({agentId:fingerprint(f.ids[1]!),turnId:fingerprint(f.turns[1]!)})})).status,409);
    assert.equal((await fetch(url,{...request,headers:{...headers,'Idempotency-Key':randomUUID()},body:'{"agentId":"raw-id","turnId":"raw-turn"}'})).status,400);
  }finally{await service.close();f.store.close();}
});
