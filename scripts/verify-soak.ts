/** Synthetic sustained observation test: no real Codex files or model calls. */
import { mkdir,mkdtemp,writeFile,appendFile,readFile } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fingerprint } from '../packages/codex-adapter/src/rollout.ts';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
const {values}=parseArgs({options:{seconds:{type:'string',default:'600'},label:{type:'string',default:'soak'},restart:{type:'boolean'},port:{type:'string',default:'0'},history:{type:'string',default:'0'}}});
const duration=Number(values.seconds)*1000;if(!Number.isFinite(duration)||duration<10000||duration>86400000)throw Error('seconds must be 10..86400');
const history=Number(values.history);if(!Number.isSafeInteger(history)||history<0||history>10000)throw Error('history must be 0..10000 reports per agent');
if(!/^[a-z0-9-]+$/u.test(values.label!))throw Error('Invalid label');
const root=resolve('.'),output=resolve('output/stability',values.label!);await mkdir(output,{recursive:true});await mkdir(resolve('tmp'),{recursive:true});
const folder=await mkdtemp(resolve('tmp/soak-')),home=join(folder,'codex'),sessions=join(home,'sessions'),workspace=join(folder,'project'),data=join(folder,'data');await mkdir(sessions,{recursive:true});await mkdir(workspace);
const now=()=>new Date().toISOString();const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:now(),payload})+'\n';
const actors:{id:string;turn:string;file:string;total:number;run:string}[]=[],expected=new Map<string,number>();
for(let i=0;i<10;i++){const id=randomUUID(),worker=randomUUID(),turn=randomUUID(),run='desktop-'+fingerprint(id);expected.set(run,0);for(const [index,actor] of [id,worker].entries()){const tid=index?randomUUID():turn,file=join(sessions,`rollout-${i}-${index}.jsonl`);actors.push({id:actor,turn:tid,file,total:0,run});await writeFile(file,JSON.stringify({type:'session_meta',payload:{id:actor,cwd:workspace,timestamp:now(),originator:'Codex Desktop',...(index?{parent_thread_id:id}:{})}})+'\n'+row({type:'task_started',turn_id:tid,root_turn_id:turn})+row({type:'item_completed',turn_id:tid,item:{type:'UserMessage',content:[{type:'text',text:`합성 안정성 검사 ${i}-${index}`} ]}}));}}
for(const actor of actors){let rows='';for(let i=0;i<history;i++){actor.total+=10;rows+=row({type:'token_count',turn_id:actor.turn,info:{total_token_usage:{total_tokens:actor.total,input_tokens:actor.total,output_tokens:0,cached_input_tokens:0}}});}await appendFile(actor.file,rows);expected.set(actor.run,expected.get(actor.run)!+actor.total);}
const runner=join(folder,'runner.mjs');await writeFile(runner,`import {monitorEventLoopDelay} from 'node:perf_hooks';const delay=monitorEventLoopDelay({resolution:20});delay.enable();await import(${JSON.stringify(pathToFileURL(resolve('apps/service/src/main.ts')).href)});const started=Date.now();setInterval(()=>{process.send?.({type:'metrics',elapsed:Date.now()-started,rss:process.memoryUsage().rss,heap:process.memoryUsage().heapUsed,cpu:process.cpuUsage(),loopP99:delay.percentile(99)/1e6,resources:process.getActiveResourcesInfo().length});delay.reset();},5000).unref();`);
let child:ChildProcess|undefined,origin='',cookie='',streamAbort:AbortController|undefined,streamReading:Promise<void>|undefined,streamCursor=0,latestStateCursor=0,processStarts=0;
const metrics:unknown[]=[],latencies:number[]=[],sseLatencies:number[]=[],queries:number[]=[],failures:string[]=[],stdout:string[]=[],points:{at:number;run:string;target:number;api?:number;sse?:number;cursor?:number}[]=[];
const env={...process.env,CODEX_HOME:home,AGENTMETER_WORKSPACE:workspace,AGENTMETER_DATA_DIR:data,AGENTMETER_PORT:values.port!};
async function auth(){const r=await fetch(origin+'/api/session',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'},body:'{}'});assert.equal(r.status,200);cookie=r.headers.get('set-cookie')!.split(';')[0]!;}
async function launch(){let text='';processStarts++;child=spawn(process.execPath,[runner],{env,cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});child.stdout!.on('data',v=>{text+=String(v);});child.stderr!.on('data',v=>stdout.push(String(v)));child.on('message',m=>metrics.push({process:processStarts,...m as object}));const until=Date.now()+30000;while(!text.match(/http:\/\/127\.0\.0\.1:\d+/u)){if(child.exitCode!==null||Date.now()>until)throw Error('Server startup failed '+stdout.join(''));await new Promise(r=>setTimeout(r,50));}origin=text.match(/http:\/\/127\.0\.0\.1:\d+/u)![0];env.AGENTMETER_PORT=new URL(origin).port;await auth();await connect();}
async function disconnect(){streamAbort?.abort();await streamReading;streamReading=undefined;}
async function connect(){await disconnect();streamAbort=new AbortController();const r=await fetch(origin+`/api/events?after=${streamCursor}`,{headers:{Cookie:cookie,'Last-Event-ID':String(streamCursor)},signal:streamAbort.signal});assert.equal(r.status,200);const reader=r.body!.getReader();streamReading=(async()=>{let pending='';try{for(;;){const {done,value}=await reader.read();if(done)break;pending+=new TextDecoder().decode(value);let end;while((end=pending.indexOf('\n\n'))>=0){const item=pending.slice(0,end);pending=pending.slice(end+2);const id=/^id: (\d+)/mu.exec(item);if(id)streamCursor=Number(id[1]);for(const p of points)if(p.cursor!==undefined&&p.sse===undefined&&streamCursor>=p.cursor){p.sse=Date.now();sseLatencies.push(p.sse-p.at);}}}}catch(e){if(!streamAbort?.signal.aborted)failures.push('SSE '+String(e));}})();}
async function stop(){await disconnect();if(child&&child.exitCode===null){const closed=once(child,'close');child.kill();await closed;}child=undefined;}
const started=Date.now();let tick=0,lastWrite=0,lastProgress=0,lastDisconnect=0,restarted=false,partial:{actor:typeof actors[number];line:string;point:typeof points[number]}|undefined;
function reportStats(ns:number[]){const s=[...ns].sort((a,b)=>a-b);return {samples:s.length,p50:s[Math.ceil(s.length*.5)-1]??null,p95:s[Math.ceil(s.length*.95)-1]??null,p99:s[Math.ceil(s.length*.99)-1]??null,max:s.at(-1)??null};}
try{
 await launch();await writeFile(join(output,'active.json'),JSON.stringify({origin,folder,pid:child!.pid,startedAt:new Date().toISOString()}));
 while(Date.now()-started<duration){
  const elapsed=Date.now()-started;
  if(partial){await appendFile(partial.actor.file,partial.line.slice(Math.floor(partial.line.length/2)));partial.point.at=Date.now();points.push(partial.point);partial=undefined;}
  if(elapsed-lastWrite>=500){lastWrite=elapsed;for(let j=0;j<2;j++){const a=actors[(tick*2+j)%actors.length]!;a.total+=10;expected.set(a.run,expected.get(a.run)!+10);const line=row({type:'token_count',turn_id:a.turn,info:{total_token_usage:{total_tokens:a.total,input_tokens:a.total,output_tokens:0,cached_input_tokens:0}}});const p={at:Date.now(),run:a.run,target:expected.get(a.run)!};if(tick>0&&tick%101===0&&j===0){await appendFile(a.file,line.slice(0,Math.floor(line.length/2)));partial={actor:a,line,point:p};}else{await appendFile(a.file,line);points.push(p);}}tick++;}
  const q=Date.now();try{let r=await fetch(origin+'/api/state',{headers:{Cookie:cookie},signal:AbortSignal.timeout(10000)});if(r.status===401){await auth();r=await fetch(origin+'/api/state',{headers:{Cookie:cookie}});}assert.equal(r.status,200);const s=await r.json();queries.push(Date.now()-q);latestStateCursor=s.cursor;
   for(const p of points)if(p.api===undefined&&(s.runs.find((r:{id:string})=>r.id===p.run)?.totalTokens??-1)>=p.target){p.api=Date.now();p.cursor=Number(s.cursor);latencies.push(p.api-p.at);if(streamCursor>=p.cursor){p.sse=Date.now();sseLatencies.push(p.sse-p.at);}}
  }catch(e){failures.push('API '+String(e));}
  if(elapsed-lastDisconnect>=60000){lastDisconnect=elapsed;await connect();}
  if(values.restart&&!restarted&&elapsed>duration/2){await stop();await launch();restarted=true;}
  if(elapsed-lastProgress>=15000){lastProgress=elapsed;const progress={elapsedSeconds:Math.round(elapsed/1000),writes:points.length,pending:points.filter(p=>!p.api).length,api:reportStats(latencies),sse:reportStats(sseLatencies),failures:failures.length};await writeFile(join(output,'progress.json'),JSON.stringify(progress));console.log(JSON.stringify(progress));}
  await new Promise(r=>setTimeout(r,100));
 }
 // Drain final writes before exact-total validation.
 if(partial){await appendFile(partial.actor.file,partial.line.slice(Math.floor(partial.line.length/2)));partial.point.at=Date.now();points.push(partial.point);partial=undefined;}
 const drain=Date.now()+15000;let final:any;
 while(Date.now()<drain){const r=await fetch(origin+'/api/state',{headers:{Cookie:cookie},signal:AbortSignal.timeout(10000)});final=await r.json();for(const p of points)if(p.api===undefined&&(final.runs.find((r:{id:string})=>r.id===p.run)?.totalTokens??-1)>=p.target){p.api=Date.now();p.cursor=Number(final.cursor);latencies.push(p.api-p.at);if(streamCursor>=p.cursor){p.sse=Date.now();sseLatencies.push(p.sse-p.at);}}if([...expected].every(([id,n])=>final.runs.find((r:{id:string})=>r.id===id)?.totalTokens===n))break;await new Promise(r=>setTimeout(r,100));}
 assert([...expected].every(([id,n])=>final.runs.find((r:{id:string})=>r.id===id)?.totalTokens===n),'Final totals mismatch');
 const db=new DatabaseSync(join(data,'agentmeter.sqlite'),{readOnly:true});const usageCount=Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload,'$.method')='agentmeter/context' AND json_extract(payload,'$.kind')='usage'").get()!.n);const integrity=db.prepare('PRAGMA integrity_check').get();db.close();assert.equal(usageCount,points.length+actors.length*history);
 await new Promise(r=>setTimeout(r,400));
 const steady=points.filter(p=>p.at>=started+10000);
 const report={kind:'synthetic real-service soak; not model latency or paint latency',seconds:(Date.now()-started)/1000,sessions:10,agents:20,preloadedReports:actors.length*history,writes:points.length,apiMs:reportStats(latencies),sseAfterStateCursorMs:reportStats(sseLatencies),afterFirst10Seconds:{apiMs:reportStats(steady.filter(p=>p.api!==undefined).map(p=>p.api!-p.at)),sseMs:reportStats(steady.filter(p=>p.sse!==undefined).map(p=>p.sse!-p.at))},queryMs:reportStats(queries),restart:restarted,reconnects:Math.floor(lastDisconnect/60000),exactFinalTotals:true,storedUsageCount:usageCount,integrity,failures,processMetrics:metrics,latestStateCursor:final.cursor,platform:process.platform,node:process.version};
 await writeFile(join(output,'result.json'),JSON.stringify(report,null,2));await writeFile(join(output,'samples.json'),JSON.stringify(points));console.log(JSON.stringify({...report,processMetrics:`${metrics.length} samples`}));
 assert.equal(failures.length,0,'Unexpected transport failures; inspect result.json');
 assert.equal(latencies.length,points.length,'Missing API observations');
 assert.equal(sseLatencies.length,points.length,'Missing SSE observations');
 assert.equal(Object.values(integrity!)[0],'ok','SQLite integrity check failed');
}finally{await stop();await writeFile(join(output,'server-stderr.txt'),stdout.join(''));}
