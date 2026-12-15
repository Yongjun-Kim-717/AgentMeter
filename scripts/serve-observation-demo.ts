/** Synthetic UI inspection fixture. Never reads personal sessions or connects to Codex. */
import { progressFixture } from '../tests/fixtures/progress-fixture.ts';
import { Store } from '../packages/storage/src/store.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
import type { DesktopObserver } from '../apps/service/src/desktop-observer.ts';
if(!process.argv.includes('--run'))throw new Error('Use --run for the temporary synthetic UI server.');
const store=new Store(':memory:'),now=new Date(),project={id:'demo',name:'예시 프로젝트',path:'demo',enabled:true,createdAt:now.toISOString()};
store.saveProject(project);
for(let i=0;i<3;i++){
  const f=progressFixture(now);
  const prompt=f.events.find(e=>e.payload.kind==='prompt');if(prompt)prompt.payload.text=i===2?'테스트 재실행':i?'API 점검':'관측 대시보드 구현';
  if(i===2){
    for(const minute of [-4,-3.6,-3.2])f.emit(1,{type:'item_completed',turn_id:f.turns[1],item:{type:'CommandExecution',status:'failed',exit_code:1}},minute);
    f.usage(0,1500,-3);f.usage(1,5000,-2.7);
    f.emit(1,{type:'item_completed',turn_id:f.turns[1],item:{type:'CommandExecution',status:'completed',exit_code:0}},-2);
  }
  else if(i){f.usage(0,4000,-2);f.usage(1,2000,-2);for(let a=0;a<2;a++)f.emit(a,{type:'task_complete',turn_id:f.turns[a]},-1);}
  else {f.usage(0,2000,-9);f.usage(0,4000,-6);f.usage(0,5200,-4);f.usage(0,6000,-1);f.usage(1,2000,-4);
    for(const minute of [-1.75,-1.5,-1.25])f.emit(1,{type:'item_completed',turn_id:f.turns[1],item:{type:'CommandExecution',status:'failed',exit_code:1}},minute);
    f.usage(1,14000,-1.1);f.usage(2,1000,-1);f.emit(1,{type:'item_completed',turn_id:f.turns[1],item:{type:'AgentMessage',phase:'commentary',text:'API 인증과 집계 회귀 검사를 실행하고 있습니다.'}},-.5);}
  store.createWithEvents({id:f.runId,title:'예시 작업',mode:'observed',workspaceId:project.id,createdAt:f.at(-20),threshold:0},f.events.map(e=>({...e,source:'rollout' as const})));
  if(!i)store.saveBudget(f.runId,f.taskId,22000);
}
const monitor={demo:true,state:'watching',workspace:'demo',sessions:3,lastScanAt:now.toISOString(),lastEventAt:now.toISOString(),issues:[],intervalMs:1000};
const observer={start(){},close:async()=>{},status:()=>monitor,projects:()=>[{...project,monitor}]} as unknown as DesktopObserver;
const manager={approvals:()=>[],results:()=>({}),isLive:()=>false,close:async()=>{}} as unknown as RuntimeManager;
const service=await startService({demoTime:now,store,manager,observer,root:process.cwd(),port:process.env.AGENTMETER_DESKTOP==='1'?0:Number(process.env.AGENTMETER_DEMO_PORT??4318),workspaces:[]});
if(process.env.AGENTMETER_DESKTOP==='1'){
  process.stdin.once('end',async()=>{await service.close();store.close();});
  process.stdin.resume();
}
console.log(JSON.stringify({origin:service.origin,synthetic:true,modelCalls:0}));
console.log('예시 데이터만 표시합니다. 종료하려면 Ctrl+C를 누르세요.');
