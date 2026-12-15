import { requireNode } from './bootstrap.mjs';
try{requireNode();await import('./setup.ts');}catch(e){console.error(`설치 준비 실패: ${e.message}`);process.exitCode=1;}
