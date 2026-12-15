/** Opt-in clean installation smoke test. Uses only generated logs and its own spawned service. */
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,writeFile,readFile,appendFile } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import { spawn,execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID,createHash } from 'node:crypto';
import { once } from 'node:events';
import { fingerprint } from '../packages/codex-adapter/src/rollout.ts';
const zip=process.argv[2];if(!zip)throw Error('node scripts/verify-install.ts <source.zip> [--offline]');
const root=resolve('.');await mkdir(resolve(root,'tmp'),{recursive:true});
const folder=await mkdtemp(resolve(root,'tmp/install-clean-')),extract=join(folder,'사용자 설치 경로');await mkdir(extract);
const entries=execFileSync('tar',['-tf',resolve(zip)],{encoding:'utf8'}).split(/\r?\n/u).filter(Boolean);
assert(entries.every(p=>p.startsWith('AgentMeter/')&&!p.split('/').includes('..')&&!/(^|\/)(data|output|node_modules|dist|\.codex)(\/|$)|agentmeter\.local\.json/u.test(p)));
execFileSync('tar',['-xf',resolve(zip),'-C',extract]);const app=join(extract,'AgentMeter');
const home=join(folder,'개인 Codex 홈'),sessions=join(home,'sessions'),project=join(folder,'나의 프로젝트'),data=join(folder,'개인 데이터');
await mkdir(sessions,{recursive:true});await mkdir(project);
const marker='SYNTHETIC_AUTH_MUST_REMAIN_UNCHANGED';await writeFile(join(home,'auth.json'),marker);
const id=randomUUID(),worker=randomUUID(),turn=randomUUID(),childTurn=randomUUID();
const now=()=>new Date().toISOString(),row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:now(),payload})+'\n';
const meta=(who:string,parent?:string)=>JSON.stringify({type:'session_meta',payload:{id:who,cwd:project,timestamp:now(),originator:'Codex Desktop',...(parent?{parent_thread_id:parent}:{})}})+'\n';
const usage=(total:number,tid=turn)=>row({type:'token_count',turn_id:tid,info:{total_token_usage:{total_tokens:total,input_tokens:total,output_tokens:0,cached_input_tokens:0}}});
const mainFile=join(sessions,'rollout-main.jsonl');
await writeFile(mainFile,meta(id)+row({type:'task_started',turn_id:turn})+row({type:'item_completed',turn_id:turn,item:{type:'UserMessage',content:[{type:'text',text:'설치 검증용 합성 요청'}]}})+usage(100));
await writeFile(join(sessions,'rollout-worker.jsonl'),meta(worker,id)+row({type:'task_started',turn_id:childTurn,root_turn_id:turn})+usage(30,childTurn));
const env={...process.env};for(const key of ['CODEX_HOME','AGENTMETER_WORKSPACE','AGENTMETER_DATA_DIR','AGENTMETER_PORT'])delete env[key];
const logs:string[]=[];
async function command(args:string[]){console.log('INSTALL_CHECK',args[0],args.includes('--offline')?'offline':'');const p=spawn(process.execPath,args,{cwd:app,env,windowsHide:true,stdio:['ignore','pipe','pipe']});let text='';p.stdout!.on('data',c=>{text+=String(c);process.stdout.write(c);});p.stderr!.on('data',c=>{text+=String(c);process.stderr.write(c);});const timeout=setTimeout(()=>p.kill(),180000);try{const [code]=await once(p,'close');logs.push(text);assert.equal(code,0,text);}finally{clearTimeout(timeout);}}
await command(['scripts/setup.mjs','--project',project,'--codex-home',home,'--data-dir',data,'--port','0',...(process.argv.includes('--offline')?['--offline']:[])]);
await command(['scripts/doctor-observation.mjs']);
let service:ChildProcess|undefined;
const wait=async<T>(fn:()=>Promise<T|false>):Promise<T>=>{const end=Date.now()+20000;while(Date.now()<end){const v=await fn();if(v!==false)return v;await new Promise(r=>setTimeout(r,150));}throw Error('Observation timed out');};
async function start(){let output='';service=spawn(process.execPath,['scripts/start.mjs'],{cwd:app,env,windowsHide:true,stdio:['ignore','pipe','pipe']});service.stdout!.on('data',c=>{output+=String(c);});service.stderr!.on('data',c=>{output+=String(c);});const origin=await wait(async()=>{if(service!.exitCode!==null)throw Error(output);return output.match(/http:\/\/127\.0\.0\.1:\d+/u)?.[0]??false;});const auth=await fetch(origin+'/api/session',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'},body:'{}'});assert.equal(auth.status,200);const cookie=auth.headers.get('set-cookie')!.split(';')[0]!;return {origin,headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json','X-AgentMeter-Client':'1'}};}
async function stop(){if(service&&service.exitCode===null){const closed=once(service,'close');service.kill();await closed;}service=undefined;}
const evidence:Record<string,unknown>={at:new Date().toISOString(),archiveSha256:createHash('sha256').update(await readFile(resolve(zip))).digest('hex'),synthetic:true,installationPathHasSpacesAndKorean:true,offline:process.argv.includes('--offline'),newModelRuns:0};
try{
  let connection=await start();const run='desktop-'+fingerprint(id);
  const state=async()=>{const response=await fetch(connection.origin+'/api/state',{headers:connection.headers});assert.equal(response.status,200);return response.json();};
  await wait(async()=>{const s=await state();return s.runs.length===1&&s.runs[0].totalTokens===130?s:false;});
  const totals=[130];for(const total of [200,300]){await appendFile(mainFile,usage(total));const s=await wait(async()=>{const s=await state();return s.runs[0]?.totalTokens===total+30&&s.runs[0].status==='running'?s:false;});totals.push(s.runs[0].totalTokens);}
  const w=await(await fetch(connection.origin+`/api/runs/${run}/work`,{headers:connection.headers})).json();assert.equal(w.total,330);assert.equal(w.agents.length,2);
  const patch=await fetch(connection.origin+`/api/runs/${run}/tasks/${w.task.id}/budget`,{method:'PATCH',headers:connection.headers,body:'{"tokens":1000}'});assert.equal(patch.status,200);
  assert.equal((await fetch(connection.origin)).status,200);assert.equal((await fetch(connection.origin+'/api/state')).status,401);
  await stop();connection=await start();await wait(async()=>{const s=await state();return s.runs[0]?.totalTokens===330?s:false;});
  const resumed=await(await fetch(connection.origin+`/api/runs/${run}/work`,{headers:connection.headers})).json();assert.equal(resumed.budget,1000);
  assert.equal(await readFile(join(home,'auth.json'),'utf8'),marker);
  Object.assign(evidence,{totals,agents:2,firstProjectAutoRegistered:true,restartTotal:resumed.total,restartBudget:resumed.budget,settingsUsedWithoutEnv:true,authFileUnchanged:true,unauthenticatedAPI:401,html:200,result:'pass'});
}finally{await stop();await mkdir(resolve(root,'output/install-verification'),{recursive:true});await writeFile(resolve(root,'output/install-verification/install.json'),JSON.stringify(evidence,null,2));await writeFile(resolve(root,'output/install-verification/install-output.txt'),logs.join('\n'));}
console.log(JSON.stringify(evidence,null,2));console.log('검수용 폴더(합성 데이터만 포함): '+folder);
