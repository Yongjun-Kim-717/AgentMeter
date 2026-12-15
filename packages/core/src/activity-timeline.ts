import type { ActivityBucket, UsageSignal, TaskAgent } from '../../contracts/src/index.ts';
import type { WorkPoint } from './work-progress.ts';

export interface ActivityPoint {
  agentId:string; at:string; kind:string; tool:string|null; status:string|null; exitCode:number|null;
}

const activityNames:Record<string,string> = {
  progress:'진행 보고', result:'결과 보고', plan:'계획', delegation:'작업 위임',
  'agent-activity':'에이전트 활동', CommandExecution:'명령 실행', FileChange:'파일 변경', WebSearch:'웹 검색'
};
export function timeline(agents:TaskAgent[],points:WorkPoint[],activities:ActivityPoint[],end:number) {
  const roles=new Map(agents.filter(a=>a.kind!=='review').map(a=>[a.id,a.kind]));
  const buckets=new Map<string,ActivityBucket>();
  const failures=new Map<string,{agentId:string;label:string;times:string[]}>();
  const start=end-600000;
  function bucket(agentId:string,at:string){
    const ms=Date.parse(at);
    if(!roles.has(agentId)||!Number.isFinite(ms)||ms<=start||ms>end)return;
    const index=Math.floor((end-ms)/60000);
    const key=agentId+':'+index;
    let b=buckets.get(key);
    if(!b){
      b={agentId,from:new Date(end-(index+1)*60000).toISOString(),to:new Date(end-index*60000).toISOString(),
        tokens:null,reports:0,unknown:0,activities:0,failures:0,labels:[]};
      buckets.set(key,b);
    }
    return b;
  }
  for(const p of points){
    const b=bucket(p.agentId,p.at);if(!b)continue;
    b.reports++;
    if(p.tokens===null)b.unknown++;
    else b.tokens=(b.tokens??0)+p.tokens;
  }
  for(const e of activities){
    const b=bucket(e.agentId,e.at);
    if(!b||!['tool','progress','result','plan','delegation','agent-activity'].includes(e.kind))continue;
    const tool=e.tool??e.kind;
    const failed=e.kind==='tool'&&(e.status==='failed'||(e.exitCode!==null&&e.exitCode!==0));
    const name=activityNames[tool]??(e.tool||'도구');
    const label=name+(failed?' 실패'+(e.exitCode===null?'':' (종료 '+e.exitCode+')'):'');
    b.activities++;
    if(!b.labels.includes(label)&&b.labels.length<5)b.labels.push(label);
    if(!failed)continue;
    b.failures++;
    if(!e.tool||Date.parse(e.at)<=end-300000)continue;
    const key=JSON.stringify([e.agentId,e.tool,e.exitCode]);
    const group=failures.get(key)??{agentId:e.agentId,label,times:[]};
    group.times.push(e.at);failures.set(key,group);
  }
  const repeats:UsageSignal[]=[];
  for(const [key,g] of failures){
    if(g.times.length<3)continue;
    const who=(roles.get(g.agentId)==='main'?'메인':'작업 에이전트')+' · '+g.agentId.slice(0,8);
    repeats.push({id:'failure:'+key,failure:{agentId:g.agentId,label:g.label,count:g.times.length},title:who+' · '+g.label+' '+g.times.length+'회',
      evidence:'최근 5분에 같은 주체·도구·종료 코드로 실패가 3회 이상 기록됐습니다. 마지막 기록 '+new Date(g.times.at(-1)!).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul'}),
      caution:'종료 코드가 없으면 실패 상태로 묶습니다. 같은 명령의 재시도인지, 토큰 증가의 원인인지는 확인할 수 없습니다.'});
  }
  return {buckets:[...buckets.values()].sort((a,b)=>b.from.localeCompare(a.from)||a.agentId.localeCompare(b.agentId)),repeats};
}
