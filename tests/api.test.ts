import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Store } from '../packages/storage/src/store.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
test('loopback API authenticates sessions, rejects foreign origins and deduplicates commands', async () => {
  const store = new Store(':memory:'); let starts = 0;
  const manager = { approvals: () => [], results: () => ({}), isLive: () => false, start: async () => { starts++; }, close: async () => {}, event: () => {} } as unknown as RuntimeManager;
  const service = await startService({ store, manager, allowLegacyExecution: true, root: resolve('.'), port: 0, workspaces: [{ id: 'fixture', name: 'Fixture', path: resolve('fixtures/spike-workspace') }] });
  const url = service.origin;
  try {
    assert.equal((await fetch(url + '/api/state')).status, 401);
    assert.equal((await fetch(url + '/api/session', { method: 'POST', headers: { Origin: 'https://evil.example', 'X-AgentMeter-Client': '1', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    const session = await fetch(url + '/api/session', { method: 'POST', headers: { Origin: url, 'X-AgentMeter-Client': '1', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(session.status, 200);
    const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
    assert(cookie.startsWith(`agentmeter_session_${new URL(url).port}=`));
    // Reopening a valid browser session must not consume all 100 authentication slots.
    for(let i=0;i<105;i++) {
      const renewed=await fetch(url+'/api/session',{method:'POST',headers:{Cookie:cookie,Origin:url,'X-AgentMeter-Client':'1','Content-Type':'application/json'},body:'{}'});
      assert.equal(renewed.status,200); assert.equal(renewed.headers.get('set-cookie')!.split(';')[0],cookie);
      await renewed.body?.cancel();
    }
    assert.equal((await fetch(url+'/api/state',{headers:{Cookie:cookie.replace(`_${new URL(url).port}=`, '_1=')}})).status,401);
    const headers = { Cookie: cookie, Origin: url, 'X-AgentMeter-Client': '1', 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() };
    const request = { method: 'POST', headers, body: JSON.stringify({ workspaceId: 'fixture', sandbox: 'read-only', prompt: 'Never store this prompt' }) };
    const first = await (await fetch(url + '/api/runs', request)).json();
    const second = await (await fetch(url + '/api/runs', request)).json();
    assert.equal(first.runId, second.runId); assert.equal(starts, 1);
    assert.doesNotMatch(JSON.stringify(store.list()), /Never store/u);
    assert.equal((await fetch(url + '/api/runs', { ...request, body: request.body.replace('Never', 'Do not') })).status, 409);
    const imported = await fetch(url + '/api/recordings', { method: 'POST', headers, body: '{"id":"children"}' });
    assert.equal(imported.status, 200);
    assert.equal(store.get('recording-children')?.totalTokens, 170970);
    const state = await (await fetch(url + '/api/state', { headers: { Cookie: cookie } })).json();
    assert.equal(state.runs.length, 2);
    assert.equal((await fetch(url + '/api/state', { headers: { Cookie: cookie, Origin: 'https://evil.example' } })).status, 403);
    const abort = new AbortController();
    const stream = await fetch(url + '/api/events?after=0', { headers: { Cookie: cookie, 'Last-Event-ID': String(store.cursor() - 1) }, signal: abort.signal });
    const chunk = await stream.body!.getReader().read();
    assert.match(new TextDecoder().decode(chunk.value), new RegExp(`id: ${store.cursor()}`));
    abort.abort();
    const prior=store.events(first.runId).length;
    store.append(first.runId,Array.from({length:500},(_,i)=>({key:`backlog-${i}`,source:'service',at:new Date().toISOString(),payload:{method:'fixture/pulse'}})));
    const behind=new AbortController();
    const catchup=await fetch(url+'/api/events?after=0',{headers:{Cookie:cookie},signal:behind.signal});
    const reset=new TextDecoder().decode((await catchup.body!.getReader().read()).value);
    assert.match(reset,/event: reset/u);assert.match(reset,new RegExp(`id: ${store.cursor()}\\n`));assert.doesNotMatch(reset,/event: change/u);
    assert.equal(store.events(first.runId).length,prior+500);behind.abort();
    assert.equal((await fetch(url + '/api/runs/recording-children/control', { method: 'POST', headers, body: '{"operation":"interrupt","agentId":"thread-1","turnId":"turn-1"}' })).status, 409);
    assert.equal((await fetch(url + '/api/session', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } })).status, 403);
  } finally { await service.close(); store.close(); }
});

test('automatic loopback addresses stay in the high range and explicit ports stay fixed',async()=>{
  const store=new Store(':memory:');
  const manager={close:async()=>{}} as unknown as RuntimeManager;
  const options={store,manager,root:resolve('.'),workspaces:[],port:0};
  const first=await startService(options);
  try{
    const port=Number(new URL(first.origin).port);
    assert.ok(port>=49152&&port<=65535);
    await assert.rejects(startService({...options,port}),{code:'EADDRINUSE'});
    for(let i=0;i<4;i++){
      const next=await startService(options);
      try{
        assert.notEqual(next.origin,first.origin);
        assert.match(next.origin,/^http:\/\/127\.0\.0\.1:/);
        assert.ok(Number(new URL(next.origin).port)>=49152);
        assert.equal((await fetch(next.origin+'/api/state')).status,401);
      }finally{await next.close();}
    }
  }finally{await first.close();store.close();}
});
