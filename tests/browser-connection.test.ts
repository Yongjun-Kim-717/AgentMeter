import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApiClient } from '../apps/web/src/api-client.ts';
import { observeState } from '../apps/web/src/state-connection.ts';

test('concurrent expired requests share authentication; failed mutations are never blindly retried', async () => {
  let auth = 0, calls = 0, valid = false;
  const api = createApiClient(async path => {
    if (path === '/api/session') { auth++; await sleep(20); valid = true; return new Response('{}'); }
    calls++; return new Response('{}', {status: valid ? 200 : 401});
  });
  assert((await Promise.all([api('/api/state'), api('/api/work'), api('/api/usage')])).every(r => r.ok));
  assert.equal(auth, 1); assert.equal(calls, 6);
  valid = false; assert((await api('/api/state')).ok); assert.equal(auth, 2);
  for (const status of [403, 409, 500]) {
    let count = 0;
    const broken = createApiClient(async () => { count++; return new Response('{}', {status}); });
    assert.equal((await broken('/api/project', {method:'PATCH', body:'{}'})).status, status); assert.equal(count, 1);
  }
  let count = 0;
  await assert.rejects(createApiClient(async () => { count++; throw Error('network'); })('/api/project', {method:'POST'}));
  assert.equal(count, 1);
});

test('authentication failures retry on the next call and aborted writes are not replayed', async () => {
  let attempts = 0, valid = false, writes = 0;
  const abort = new AbortController();
  const api = createApiClient(async path => {
    if (path === '/api/session') {
      if (++attempts === 1) return new Response('{}', {status:503});
      valid = true; abort.abort(); return new Response('{}');
    }
    writes++; return new Response('{}', {status:valid ? 200 : 401});
  });
  await assert.rejects(api('/api/write'));
  await assert.rejects(api('/api/write', {signal:abort.signal}));
  assert.equal(writes, 2); assert.equal(attempts, 2);
});

class FakeStream {
  onopen: ((...args:any[]) => any) | null = null;
  onerror: ((...args:any[]) => any) | null = null;
  listeners = new Map<string, () => void>(); closed = false;
  addEventListener(type:string, callback:any) { this.listeners.set(type, callback); }
  close() { this.closed = true; }
  change() { if (!this.closed) this.listeners.get('change')?.(); }
}
async function until(predicate:()=>boolean) {
  const end = Date.now()+2000;
  while (!predicate() && Date.now()<end) await sleep(5);
  assert(predicate(), 'condition did not recover');
}
test('startup failure and SSE disconnect recover without reload; continuous changes cannot starve state refresh', async () => {
  let reads=0, values=0, connected=false, error=''; const streams:FakeStream[]=[];
  const close = observeState({
    read:async()=>{ if (++reads===1) throw Error('offline'); return {cursor:reads}; },
    open:()=>{const stream=new FakeStream();streams.push(stream);return stream;},
    state:()=>{values++;}, connected:value=>{connected=value;},error:value=>{error=value;},pollMs:30,coalesceMs:10,
  });
  try {
    await until(()=>streams.length===1); assert.equal(error,''); streams[0]!.onopen?.(); assert(connected);
    streams[0]!.onerror?.(); assert(streams[0]!.closed); assert(!connected);
    await until(()=>streams.length===2); streams[1]!.onopen?.(); assert(connected);
    const before=values, timer=setInterval(()=>streams[1]!.change(),2);
    try { await until(()=>values>=before+4); } finally {clearInterval(timer);}
  } finally {close();}
  const last=values; await sleep(50); assert.equal(values,last); assert(streams.every(s=>s.closed));
});

test('continuous notifications refresh before polling and in-flight reads are aborted on disposal', async () => {
  let values=0;const stream=new FakeStream();
  const close=observeState({read:async()=>({cursor:values}),open:()=>stream,state:()=>{values++;},connected:()=>{},error:()=>{},pollMs:10000,coalesceMs:15});
  await until(()=>values===1);
  const timer=setInterval(()=>stream.change(),3);
  try {await until(()=>values>=5);}finally{clearInterval(timer);close();}
  let signal:AbortSignal|undefined, updates=0;
  const dispose=observeState({read:s=>{signal=s;return new Promise<{cursor:number}>(resolve=>s.addEventListener('abort',()=>resolve({cursor:1})));},open:()=>new FakeStream(),state:()=>{updates++;},connected:()=>{},error:()=>{updates++;}});
  dispose(); await sleep(10); assert(signal?.aborted); assert.equal(updates,0);
});
