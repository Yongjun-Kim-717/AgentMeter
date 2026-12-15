import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { requireNode } from './bootstrap.mjs';
try{
  requireNode();
  if(!existsSync(fileURLToPath(new URL('../apps/web/dist/index.html',import.meta.url))))throw Error('화면 빌드가 없습니다. 먼저 npm.cmd run setup을 실행하세요.');
  await import('../apps/service/src/main.ts');
}catch(e){console.error(e.code==='EADDRINUSE'?'포트가 사용 중입니다. 기존 AgentMeter 주소를 열거나, 다른 포트로 설정 후 실행하세요: $env:AGENTMETER_PORT="4318"':`시작 실패: ${e.message}\n진단: npm.cmd run doctor`);process.exitCode=1;}
