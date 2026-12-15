import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { Store } from '../packages/storage/src/store.ts';
import { DesktopObserver } from '../apps/service/src/desktop-observer.ts';
import { fingerprint } from '../packages/codex-adapter/src/rollout.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
const at='2026-11-23T00:00:00Z';
const project=(path:string,name:string)=>({id:`project-${fingerprint(process.platform==='win32'?path.toLowerCase():path)}`,name,path,enabled:true,createdAt:at});
const row=(ordinal:number,payload:object)=>({ordinal,timestamp:at,type:'event_msg',payload});
const log=(id:string,cwd:string,parent?:string)=>[
  {ordinal:0,type:'session_meta',timestamp:at,payload:{id,cwd,originator:'Codex Desktop',timestamp:at,...(parent?{parent_thread_id:parent}:{})}},
  row(1,{type:'task_started',turn_id:`turn-${id}`,root_turn_id:parent?`turn-${parent}`:`turn-${id}`}),
  row(2,{type:'item_completed',turn_id:`turn-${id}`,item:{type:'UserMessage',content:[{type:'text',text:`${id} 사용자 요청`}]}}),
  row(3,{type:'token_count',info:{total_token_usage:{total_tokens:100}}})];
const jsonl=(rows:unknown[])=>rows.map(r=>JSON.stringify(r)).join('\n')+'\n';
async function cleanup(dir:string){const target=resolve(dir);if(!target.startsWith(resolve(tmpdir())+sep)||!basename(target).startsWith('agentmeter-projects-'))throw new Error('Unsafe cleanup');await rm(target,{recursive:true,force:true});}
test('multiple projects isolate sessions, resolve nested ownership once, pause/resume and preserve preferences across restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-projects-')),logs=join(dir,'sessions'),a=project(join(dir,'a'),'A'),b=project(join(dir,'b'),'B'),nested=project(join(dir,'a','nested'),'Nested');
  await mkdir(logs);let store=new Store(join(dir,'db.sqlite')),observer=new DesktopObserver(store,logs,a.path);
  try{
    await writeFile(join(logs,'rollout-a.jsonl'),jsonl(log('a',a.path)));
    await writeFile(join(logs,'rollout-a2.jsonl'),jsonl(log('a2',a.path)));
    await writeFile(join(logs,'rollout-nested.jsonl'),jsonl(log('nested',nested.path)));
    await writeFile(join(logs,'rollout-b.jsonl'),jsonl(log('b',b.path)));
    // Child working directory must not steal the parent's project assignment.
    await writeFile(join(logs,'rollout-child.jsonl'),jsonl(log('child',b.path,'a')));
    await observer.poll();assert.equal(store.list().length,3);assert.equal(store.list().find(r=>r.id===`desktop-${fingerprint('a')}`)!.agents.length,2);
    const before=store.cursor();await observer.configure(b);assert.equal(store.list().length,4);
    assert.equal(store.list().filter(r=>r.workspaceId===b.id).length,1);
    assert.ok(store.cursor()>before);const cursor=store.cursor();await observer.configure(nested);
    assert.equal(store.cursor(),cursor);assert.equal(store.list().filter(r=>r.workspaceId===nested.id).length,1);assert.equal(store.list().filter(r=>r.workspaceId===a.id).length,2);
    const id=`desktop-${fingerprint('a')}`;store.savePreferences(id,{displayTitle:'개발 세션',pinned:true,archived:true});
    await observer.configure({...a,enabled:false});const pausedCursor=store.cursor();
    await appendFile(join(logs,'rollout-a.jsonl'),jsonl([row(4,{type:'token_count',info:{total_token_usage:{total_tokens:150}}})]));
    await observer.poll();assert.equal(store.cursor(),pausedCursor);assert.equal(observer.projects().find(p=>p.id===a.id)!.monitor.state,'paused');
    await observer.configure(a);assert.equal(store.get(id)!.totalTokens,250);assert.equal(store.get(id)!.archived,true);
    await observer.configure({...nested,enabled:false});await appendFile(join(logs,'rollout-nested.jsonl'),jsonl([row(4,{type:'token_count',info:{total_token_usage:{total_tokens:800}}})]));
    const stable=store.cursor();await observer.poll();assert.equal(store.cursor(),stable,'paused nested project cannot fall through to enabled parent');
    await observer.close();store.close();store=new Store(join(dir,'db.sqlite'));store.recover();observer=new DesktopObserver(store,logs,a.path);await observer.poll();
    assert.equal(store.projects().length,3);assert.equal(store.get(id)!.displayTitle,'개발 세션');assert.equal(store.get(id)!.pinned,true);assert.equal(store.get(id)!.totalTokens,250);assert.equal(store.cursor(),stable);
    assert.equal(store.get(`desktop-${fingerprint('nested')}`)!.workspaceId,nested.id);
  }finally{await observer.close();store.close();await cleanup(dir);}
});
test('project and session APIs validate authenticated local edits and retain project scope',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-projects-')),a=join(dir,'a'),b=join(dir,'b'),logs=join(dir,'logs');await Promise.all([mkdir(a),mkdir(b),mkdir(logs)]);
  const store=new Store(join(dir,'db.sqlite')),observer=new DesktopObserver(store,logs,a);
  await writeFile(join(logs,'rollout-b.jsonl'),jsonl(log('b',b)));
  const manager={approvals:()=>[],results:()=>({}),isLive:()=>false,close:async()=>{},event:()=>{}} as unknown as RuntimeManager;
  const service=await startService({store,manager,root:resolve('.'),workspaces:[],observer,port:0});
  try{
    const headers:Record<string,string>={Origin:service.origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'};
    const call=(path:string,data:object,method='POST')=>fetch(service.origin+path,{method,headers,body:JSON.stringify(data)});
    assert.equal((await call('/api/projects',{name:'B',path:b})).status,401);
    const auth=await call('/api/session',{});headers.Cookie=auth.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await call('/api/projects',{name:'invalid',path:'relative'})).status,400);
    assert.equal((await call('/api/projects',{name:'missing',path:join(dir,'absent')})).status,400);
    const created=await call('/api/projects',{name:'B',path:b});assert.equal(created.status,201);const {project:p}=await created.json();
    assert.equal((await call('/api/projects',{name:'duplicate',path:b})).status,409);
    const state=await(await fetch(service.origin+'/api/state',{headers})).json();assert.equal(state.projects.length,2);assert.equal(state.runs.length,1);assert.equal(state.runs[0].workspaceId,p.id);assert.equal(state.runs[0].requestTitle,'b 사용자 요청');
    const id=state.runs[0].id;assert.equal((await fetch(service.origin+`/api/runs/${id}/trace`,{headers})).status,200);
    assert.equal((await call(`/api/projects/${p.id}`,{enabled:'false'},'PATCH')).status,400);
    assert.equal((await call(`/api/projects/${p.id}`,{path:a},'PATCH')).status,400);
    assert.equal((await call(`/api/projects/${p.id}`,{enabled:false,name:'renamed'},'PATCH')).status,200);
    assert.equal((await call(`/api/runs/${id}/preferences`,{displayTitle:'  title  ',pinned:true,archived:true},'PATCH')).status,200);
    assert.equal(store.get(id)!.displayTitle,'title');assert.equal(store.get(id)!.archived,true);
    assert.equal((await call(`/api/runs/${id}/preferences`,{pinned:'yes'},'PATCH')).status,400);
    assert.equal((await call('/api/runs/missing/preferences',{pinned:true},'PATCH')).status,404);
    const cross=await fetch(service.origin+`/api/projects/${p.id}`,{method:'PATCH',headers:{...headers,Origin:'https://evil.example'},body:'{"enabled":true}'});assert.equal(cross.status,403);
    store.create({id:'outside',workspaceId:'unregistered',mode:'observed',title:'other',threshold:0,createdAt:at});
    assert.equal((await call('/api/runs/outside/preferences',{pinned:true},'PATCH')).status,404);
    assert.equal((await fetch(service.origin+'/api/runs/outside/trace',{headers})).status,404);
    assert.equal((await(await fetch(service.origin+'/api/state',{headers})).json()).runs.length,1);
  }finally{await service.close();store.close();await cleanup(dir);}
});
test('session management does not hide projects beyond the previous global 100 session limit',()=>{
  const store=new Store(':memory:');try{for(let i=0;i<105;i++)store.create({id:`s${i}`,workspaceId:i===0?'older-project':'new-project',mode:'observed',title:`session ${i}`,threshold:0,createdAt:at});assert.equal(store.list().length,105);assert.ok(store.list().some(r=>r.workspaceId==='older-project'));}finally{store.close();}
});
