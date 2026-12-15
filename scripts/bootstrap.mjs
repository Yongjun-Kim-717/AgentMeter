import { existsSync } from 'node:fs';
import { dirname,resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
export function requireNode(){
  const [major,minor]=process.versions.node.split('.').map(Number);
  if(major!==24||minor<15)throw Error(`Node.js 24.15 이상 24.x가 필요합니다. 현재 ${process.version}. https://nodejs.org/en/download 에서 24.x를 선택하세요.`);
}
export function npmRun(args,cwd){
  const cli=process.env.npm_execpath??resolve(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
  if(!existsSync(cli))throw Error('npm을 찾지 못했습니다. Node.js의 npm 포함 설치를 확인하고 npm.cmd run setup을 사용하세요.');
  const result=spawnSync(process.execPath,[cli,...args],{cwd,stdio:'inherit',windowsHide:true,env:process.env});
  if(result.error||result.status!==0)throw Error(`npm ${args[0]} 실패. 위 오류를 해결한 후 다시 실행하세요. 설정 파일은 저장하지 않았습니다.`);
}
