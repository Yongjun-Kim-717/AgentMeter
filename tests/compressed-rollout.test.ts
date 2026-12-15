import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,unlink,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,sep,basename } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { Store } from '../packages/storage/src/store.ts';
import { DesktopObserver } from '../apps/service/src/desktop-observer.ts';
import { compressedWindow } from '../apps/service/src/compressed-rollout.ts';
const at='2026-11-23T00:00:00Z';
async function clean(dir:string){const path=resolve(dir);if(!path.startsWith(resolve(tmpdir())+sep)||!basename(path).startsWith('agentmeter-zstd-'))throw new Error('Unsafe cleanup');await rm(path,{recursive:true,force:true});}
test('compressed reader limits retained bytes and preserves offset anchor across windows',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-zstd-'));try{
    const file=join(dir,'rollout.jsonl.zst'),raw=Buffer.from('한글 기록\n'.repeat(10000));await writeFile(file,zstdCompressSync(raw));
    const first=await compressedWindow(file,0,1024);assert.equal(first.data.length,1024);assert.equal(first.eof,false);
    const second=await compressedWindow(file,1024,512);assert.equal(second.start,896);assert.deepEqual(second.data,raw.subarray(896,1536));
    const last=await compressedWindow(file,raw.length-100,1024);assert.equal(last.eof,true);assert.equal(last.size,raw.length);
    const meta=await compressedWindow(file,0,1024*1024,true);assert.ok(meta.data.length<raw.length);
  }finally{await clean(dir);}
});
test('compressed Desktop sessions resume, survive plain/compressed conversion and deduplicate both forms',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-zstd-')),logs=join(dir,'sessions'),workspace=join(dir,'project');await mkdir(logs);
  const file=join(logs,'rollout-root.jsonl'),store=new Store(join(dir,'meter.sqlite'));let observer=new DesktopObserver(store,logs,workspace);
  const meta={ordinal:0,type:'session_meta',timestamp:at,payload:{id:'root',cwd:workspace,originator:'codex_work_desktop',timestamp:at}};
  const row=(ordinal:number,payload:object)=>({ordinal,type:'event_msg',timestamp:at,payload});
  const rows=[meta,row(1,{type:'task_started',turn_id:'t'}),row(2,{type:'item_completed',turn_id:'t',item:{type:'UserMessage',content:[{type:'text',text:'압축된 이전 세션'}]}}),row(3,{type:'token_count',info:{total_token_usage:{total_tokens:123}}})];
  let raw=rows.map(r=>JSON.stringify(r)).join('\n')+'\n';
  try{
    await writeFile(file,raw);await observer.poll();const cursor=store.cursor();const run=store.list()[0]!;
    await writeFile(file+'.zst',zstdCompressSync(Buffer.from(raw)));await observer.configure(store.projects()[0]!);assert.equal(store.cursor(),cursor);assert.equal(observer.status().sessions,1);
    await unlink(file);await observer.close();observer=new DesktopObserver(store,logs,workspace);await observer.poll();assert.equal(store.cursor(),cursor);assert.equal(store.get(run.id)!.requestTitle,'압축된 이전 세션');
    await observer.poll();assert.equal(store.cursor(),cursor);
    raw+=JSON.stringify(row(4,{type:'task_complete',turn_id:'t'}))+'\n';await writeFile(file+'.zst',zstdCompressSync(Buffer.from(raw)));await observer.poll();assert.equal(store.get(run.id)!.status,'completed');assert.equal(store.get(run.id)!.totalTokens,123);
    const complete=store.cursor();await observer.close();observer=new DesktopObserver(store,logs,workspace);await observer.poll();assert.equal(store.cursor(),complete);
    await writeFile(file,raw);await observer.configure(store.projects()[0]!);assert.equal(store.cursor(),complete);assert.equal(observer.status().sessions,1);
    // New unrelated compressed projects are inspected only for metadata.
    const outside={...meta,payload:{...meta.payload,id:'outside',cwd:join(dir,'other')}};
    await writeFile(join(logs,'rollout-outside.jsonl.zst'),zstdCompressSync(Buffer.from(JSON.stringify(outside)+'\n'+JSON.stringify(row(1,{type:'task_started',turn_id:'private'}))+'\n')));
    await observer.configure(store.projects()[0]!);assert.equal(store.list().length,1);
  }finally{await observer.close();store.close();await clean(dir);}
});
test('damaged compressed sessions report a read issue without committing fabricated records',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-zstd-'));const store=new Store(':memory:'),observer=new DesktopObserver(store,dir,dir);
  try{await writeFile(join(dir,'rollout-broken.jsonl.zst'),'not a zstd frame');await observer.poll();assert.equal(observer.status().state,'degraded');assert.equal(store.list().length,0);assert.match(observer.status().issues.join(),/압축/u);}
  finally{await observer.close();store.close();await clean(dir);}
});
