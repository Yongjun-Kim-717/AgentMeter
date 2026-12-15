import { stat,mkdir,writeFile,rename,unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { serviceConfig } from '../apps/service/src/config.ts';
import { validateSettings } from '../packages/core/src/local-settings.ts';
import { npmRun } from './bootstrap.mjs';
const {values}=parseArgs({options:{content:{type:'string'},project:{type:'string'},'codex-home':{type:'string'},'data-dir':{type:'string'},port:{type:'string'},offline:{type:'boolean'},'skip-install':{type:'boolean'},help:{type:'boolean'}}});
if(values.help){console.log('npm.cmd run setup -- --project "C:\\Projects\\MyApp" [--codex-home "C:\\Users\\me\\.codex"] [--data-dir "D:\\AgentMeterData"] [--port 4318] [--offline] [--content masked|metadata]\n프로젝트 미지정 시 입력받습니다. --skip-install은 의존성이 이미 설치된 환경용입니다.');}
else {
  const defaults=serviceConfig();let project=values.project;
  if(!project){if(!process.stdin.isTTY)throw Error('--project에 관측할 프로젝트 폴더를 지정하세요.');const rl=createInterface({input:process.stdin,output:process.stdout});try{project=(await rl.question(`관측할 프로젝트의 절대 경로${defaults.configured?` [${defaults.workspace}]`:''}: `)).trim()||(defaults.configured?defaults.workspace:undefined);}finally{rl.close();}}
  if(!project)throw Error('관측할 프로젝트 경로가 필요합니다.');
  const settings=validateSettings({schemaVersion:1,contentMode:values.content??defaults.contentMode,workspace:project,codexHome:values['codex-home']??defaults.codexHome,data:values['data-dir']??defaults.data,port:values.port===undefined?defaults.port:Number(values.port)});
  if(!(await stat(settings.workspace)).isDirectory())throw Error('프로젝트 경로는 기존 폴더여야 합니다.');
  await mkdir(settings.data,{recursive:true});const probe=resolve(settings.data,`.agentmeter-write-${randomUUID()}`);
  try{await writeFile(probe,'',{flag:'wx'});}finally{await unlink(probe).catch(()=>{});}
  console.log(`관측 프로젝트: ${settings.workspace}\nCodex 기록: ${resolve(settings.codexHome,'sessions')}\n저장 폴더: ${settings.data}\n설정 위치: ${defaults.settingsFile}`);
  console.log(settings.contentMode==='metadata'?'새 기록은 본문과 변경 파일명을 제외합니다.':'새 공개 본문에서 알려진 키 형식을 가려 로컬에 저장합니다. 본문 제외 옵션은 --content metadata입니다.');
  console.log('의존성 설치와 화면 빌드를 진행합니다. Codex 모델 실행·훅 등록·전역 설정 변경은 하지 않습니다.');
  if(!values['skip-install'])npmRun(['ci','--ignore-scripts','--include=dev','--no-audit','--no-fund',...(values.offline?['--offline']:[])],defaults.root);
  npmRun(['run','build'],defaults.root);
  const pending=defaults.settingsFile+`.${randomUUID()}.tmp`;
  try{await writeFile(pending,JSON.stringify(settings,null,2)+'\n',{flag:'wx'});await rename(pending,defaults.settingsFile);}finally{await unlink(pending).catch(()=>{});}
  try{if(!(await stat(resolve(settings.codexHome,'sessions'))).isDirectory())throw Error();}
  catch{console.log('안내: Codex sessions 폴더가 아직 없습니다. Codex에서 프로젝트 작업을 한 번 실행하거나 --codex-home 경로를 확인하세요.');}
  console.log('설치 완료. npm.cmd run doctor로 확인하고 npm.cmd start로 실행하세요. 이후 프로젝트는 GUI에서 추가할 수 있습니다.');
}
