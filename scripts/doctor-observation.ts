import { stat,mkdir,writeFile,unlink,readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { serviceConfig } from '../apps/service/src/config.ts';
const c=serviceConfig(),checks:{name:string;status:'OK'|'안내'|'오류';detail:string}[]=[];
checks.push({name:'Node.js',status:'OK',detail:process.version});
checks.push({name:'초기 설정',status:c.configured?'OK':'안내',detail:c.configured?c.settingsFile:'npm.cmd run setup으로 자신의 프로젝트를 지정하세요. 현재는 설치 폴더가 기본 대상입니다.'});
for(const [name,path] of [['프로젝트',c.workspace],['화면 빌드',resolve(c.root,'apps/web/dist/index.html')]] as const){try{const s=await stat(path);if(name==='프로젝트'&&!s.isDirectory())throw Error();checks.push({name,status:'OK',detail:path});}catch{checks.push({name,status:'오류',detail:`없거나 읽을 수 없습니다: ${path}. npm.cmd run setup을 확인하세요.`});}}
try{await readdir(c.sessions);checks.push({name:'Codex 기록 폴더',status:'OK',detail:c.sessions+' (폴더 접근 확인, 세션 형식/내용 전체 검증 아님)'});}catch(e){checks.push({name:'Codex 기록 폴더',status:(e as NodeJS.ErrnoException).code==='ENOENT'?'안내':'오류',detail:c.sessions+' — 경로를 확인하거나 Codex에서 작업을 한 번 실행하세요.'});}
const probe=resolve(c.data,`.agentmeter-doctor-${randomUUID()}`);
try{await mkdir(c.data,{recursive:true});await writeFile(probe,'',{flag:'wx'});checks.push({name:'로컬 저장',status:'OK',detail:c.data});}catch{checks.push({name:'로컬 저장',status:'오류',detail:c.data+' — 쓰기 권한을 확인하세요.'});}finally{await unlink(probe).catch(()=>{});}
await new Promise<void>(done=>{const server=createServer();server.once('error',()=>{checks.push({name:'포트',status:'안내',detail:`127.0.0.1:${c.port} 사용 불가. 실행 중인 AgentMeter인지 확인하거나 AGENTMETER_PORT를 바꾸세요.`});done();});server.listen(c.port,'127.0.0.1',()=>{checks.push({name:'포트',status:'OK',detail:`127.0.0.1:${c.port} 사용 가능 (진단 순간 기준)`});server.close(()=>done());});});
for(const c of checks)console.log(`[${c.status}] ${c.name}: ${c.detail}`);
console.log('관측 전용 진단입니다. Codex CLI·로그인·모델·훅·제어 서버를 실행하지 않았습니다.');
if(checks.some(c=>c.status==='오류'))process.exitCode=1;
