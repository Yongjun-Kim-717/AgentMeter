import { resolve } from 'node:path';
import { serviceConfig } from './config.ts';
import { Store } from '../../../packages/storage/src/store.ts';
import { RuntimeManager } from './runtime-manager.ts';
import { startService } from './server.ts';
import { DesktopObserver } from './desktop-observer.ts';
import { DesktopControl } from './desktop-control.ts';
const config=serviceConfig(),{root,workspace}=config;
const store = new Store(resolve(config.data, config.contentMode==='metadata'?'agentmeter-metadata.sqlite':'agentmeter.sqlite'));
const manager = new RuntimeManager(store);
const observer = new DesktopObserver(store, config.sessions, workspace, config.contentMode);
const desktopControl = new DesktopControl(store, process.env.AGENTMETER_CONTROL_SOCKET ? { socket: process.env.AGENTMETER_CONTROL_SOCKET } : {});
const service = await startService({ store, manager, observer, desktopControl, root, port: config.port,
  workspaces: [{ id: observer.workspaceId(), name: '관측 프로젝트', path: workspace }] });
console.log(config.contentMode==='metadata'?'본문·변경 파일명 제외 / 별도 DB':'새 본문에 알려진 키 형식 마스킹 / 기존 저장 기록은 유지됩니다.');
console.log(`AgentMeter · ${service.origin}`);
console.log(`Codex Desktop 자동 관측 · 등록 프로젝트 ${store.projects().length}개`);
console.log(`기록 위치: ${config.sessions}\n저장 위치: ${config.data}`);
if(!config.configured)console.log('초기 설정 안내: npm.cmd run setup으로 자신의 프로젝트를 지정하거나 화면의 프로젝트 관리에서 추가하세요.');
console.log('작업은 Codex 앱에서 실행하세요. 이 서버를 종료해도 Codex 작업은 계속됩니다. 종료: Ctrl+C');
let closing = false;
const close = async () => { if (closing) return; closing = true; await service.close(); store.close(); };
process.on('SIGINT', () => { void close(); });
process.on('SIGTERM', () => { void close(); });
if(process.env.AGENTMETER_DESKTOP==='1'){
  // The desktop host owns the pipe. EOF also covers an unexpected host exit.
  process.stdin.once('end',()=>void close());
  process.stdin.resume();
}
