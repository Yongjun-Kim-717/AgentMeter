import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,appendFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve,sep,basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { serviceConfig } from '../apps/service/src/config.ts';
import { fingerprint } from '../packages/codex-adapter/src/rollout.ts';
import type { RunView,UsageReport,TaskTrace } from '../packages/contracts/src/index.ts';
type State={runs:RunView[];cursor:number};

test('default source follows the supplied user home and overrides are independent of author paths',()=>{
  for(const name of ['alpha','beta']){const home=resolve(tmpdir(),name),config=serviceConfig({},home);assert.equal(config.sessions,join(home,'.codex','sessions'));}
  const config=serviceConfig({CODEX_HOME:resolve('tmp/custom-home'),AGENTMETER_WORKSPACE:resolve('tmp/custom-project'),AGENTMETER_DATA_DIR:resolve('tmp/custom-data')});
  assert.equal(config.sessions,resolve('tmp/custom-home/sessions'));assert.equal(config.workspace,resolve('tmp/custom-project'));assert.equal(config.data,resolve('tmp/custom-data'));
  assert.throws(()=>serviceConfig({AGENTMETER_PORT:'NaN'}));
});

test('two clean homes use actual startup, isolate random sessions and update parent-child totals before completion',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-portable-')),children:ChildProcess[]=[];
  const pause=()=>new Promise(r=>setTimeout(r,100));
  async function until<T>(fn:()=>Promise<T|false>):Promise<T>{const end=Date.now()+15000;while(Date.now()<end){const result=await fn();if(result!==false)return result;await pause();}throw Error('Portable observation deadline exceeded');}
  const row=(ordinal:number,payload:object)=>JSON.stringify({type:'event_msg',ordinal,timestamp:new Date().toISOString(),payload})+'\n';
  const usage=(n:number)=>({type:'token_count',info:{total_token_usage:{total_tokens:n,input_tokens:n-10,output_tokens:10}}});
  async function launch(name:string){
    const home=join(dir,name),codexHome=join(home,'codex'),logs=join(codexHome,'sessions'),workspace=join(home,'project'),data=join(home,'data');await mkdir(logs,{recursive:true});await mkdir(workspace);
    const id=randomUUID(),worker=randomUUID(),turn=randomUUID(),file=join(logs,'rollout-main.jsonl'),childFile=join(logs,'rollout-child.jsonl');
    const meta=(agent:string,parent?:string)=>JSON.stringify({type:'session_meta',ordinal:0,timestamp:new Date().toISOString(),payload:{id:agent,cwd:workspace,originator:'Codex Desktop',...(parent?{parent_thread_id:parent}:{})}})+'\n';
    await writeFile(file,meta(id)+row(1,{type:'task_started',turn_id:turn})+row(2,{type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'검증용 API 구현'}]}})+row(3,usage(100)));
    await writeFile(childFile,meta(worker,id)+row(1,{type:'task_started',turn_id:randomUUID(),root_turn_id:turn})+row(2,usage(30)));
    const proc=spawn(process.execPath,['apps/service/src/main.ts'],{cwd:resolve('.'),env:{...process.env,CODEX_HOME:codexHome,AGENTMETER_WORKSPACE:workspace,AGENTMETER_DATA_DIR:data,AGENTMETER_PORT:'0'},stdio:['ignore','pipe','pipe'],windowsHide:true});children.push(proc);
    let output='';proc.stdout!.on('data',chunk=>{output+=String(chunk);});let errors='';proc.stderr!.on('data',chunk=>{errors+=String(chunk);});
    const origin=await until(async()=>{if(proc.exitCode!==null)throw Error(errors);return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]??false;});
    const headers:Record<string,string>={Origin:origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'};
    const auth=await fetch(origin+'/api/session',{method:'POST',headers,body:'{}'});assert.equal(auth.status,200);headers.Cookie=auth.headers.get('set-cookie')!.split(';')[0]!;
    const read=async<T>(path:string)=>{const r=await fetch(origin+path,{headers});assert.equal(r.status,200);return r.json() as Promise<T>;};
    return {proc,id,turn,file,childFile,read,origin,headers};
  }
  try{
    const a=await launch('alpha'),b=await launch('beta');
    for(const account of [a,b]){const state=await until(async()=>{const s=await account.read<State>('/api/state');return s.runs.length===1&&s.runs[0]?.totalTokens===130?s:false;});assert.equal(state.runs[0]?.id,'desktop-'+fingerprint(account.id));assert.equal(state.runs[0]?.agents.length,2);}
    const streamAbort=new AbortController(),stream=await fetch(a.origin+'/api/events',{headers:a.headers,signal:streamAbort.signal});assert.equal(stream.status,200);
    const reader=stream.body!.getReader();let sse='';const reading=(async()=>{try{for(;;){const chunk=await reader.read();if(chunk.done)break;sse+=new TextDecoder().decode(chunk.value);}}catch{}})();
    try{
      let lastCursor=0;const latency:number[]=[];
      for(const [ordinal,total] of [[4,200],[5,300]] as const){const start=Date.now();await appendFile(a.file,row(ordinal,usage(total)));const observed=await until(async()=>{const s=await a.read<State>('/api/state');return s.runs[0]?.totalTokens===total+30&&s.runs[0]?.status==='running'?s:false;});lastCursor=observed.cursor;latency.push(Date.now()-start);}
      const run='desktop-'+fingerprint(a.id),trace=await a.read<TaskTrace>(`/api/runs/${run}/trace`),usageReport=await a.read<UsageReport>(`/api/usage?run=${run}`);
      assert.equal(trace.task?.mainTokens,300);assert.equal(trace.task?.workerTokens,30);assert.equal(usageReport.selected?.tokens,330);assert.equal((await b.read<State>('/api/state')).runs[0]?.totalTokens,130);
      await until(async()=>sse.includes(`id: ${lastCursor}\nevent: change`)?true:false);
      console.log(`PORTABLE_EVIDENCE homes=2 random_ids=true isolated=true totals=130->230->330 main=300 worker=30 SSE=true status=running latency_ms=${latency.join(',')}`);
    }finally{streamAbort.abort();await reading;}
  }finally{
    for(const child of children)if(child.exitCode===null){const closed=once(child,'close');child.kill();await closed;}
    const target=resolve(dir);if(!target.startsWith(resolve(tmpdir())+sep)||!basename(target).startsWith('agentmeter-portable-'))throw Error('Unsafe cleanup');await rm(target,{recursive:true,force:true});
  }
});
