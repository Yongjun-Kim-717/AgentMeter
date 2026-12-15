import { requireNode } from './bootstrap.mjs';
try{requireNode();await import('./doctor-observation.ts');}catch(e){console.error(`진단 실패: ${e.message}`);process.exitCode=1;}
