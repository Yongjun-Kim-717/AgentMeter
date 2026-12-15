import type { RunView, StoredEvent, TaskCategory, TaskSummary, UsagePeriod, UsageReport, UsageTask } from '../../contracts/src/index.ts';
import { buildTasks } from './task-trace.ts';
import type { UsageCounters } from './usage-deltas.ts';
export const categories:TaskCategory[]=['planning','implementation','debugging','review','research','other'];
type Counters=UsageCounters;
type Point=Counters&{at:string;taskId:string|null;kind:'main'|'worker'|'review'};
export interface PreparedUsage {points:Point[];tasks:{summary:TaskSummary;category:TaskCategory;missingWork:boolean;missingReview:boolean;prompts:number}[]}
export function suggestCategory(text:string):TaskCategory {
  const patterns:[TaskCategory,RegExp][]=[['debugging',/오류|버그|안[ ]?되|안[ ]?열|고쳐|수정해|bug|debug|fix\b/iu],['review',/검토|검수|리팩토링|review|refactor/iu],['planning',/기획|제안서|설계|계획|plan|design/iu],['research',/조사|분석|비교|설명|알려|정리|research|explain|analy/iu],['implementation',/구현|개발|만들|추가|implement|build|create/iu]];
  const matched=patterns.filter(([,pattern])=>pattern.test(text));return matched.length===1?matched[0]![0]:'other';
}
/** Derive deltas before applying dates: cumulative reports must never be summed or clipped first. */
export function prepareUsage(events:StoredEvent[],built=buildTasks(events)):PreparedUsage {
  const taskByBase=new Map<string,string>();
  const bySeq=new Map(events.map(e=>[e.seq,e]));
  for(const task of built.tasks)for(const e of task.events)if(e.kind==='usage'){
    const base=bySeq.get(e.sequence)?.payload.baseKey;if(typeof base==='string')taskByBase.set(base,task.summary.id);
  }
  const roles=new Map<string,Point['kind']>();
  for(const e of events)if(e.payload.method==='agentmeter/thread'&&typeof e.payload.threadId==='string')roles.set(e.payload.threadId,e.payload.agentKind==='review'?'review':e.payload.parentThreadId?'worker':'main');
  const deltas=built.deltas,points:Point[]=[];
  for(const e of events.slice().sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq)){
    const p=e.payload;if(p.method!=='agentmeter/observed-usage'||typeof p.threadId!=='string')continue;
    points.push({...deltas.get(e.key)!,at:e.at,taskId:taskByBase.get(e.key)??null,kind:roles.get(p.threadId)??'worker'});
  }
  return {points,tasks:built.tasks.map(task=>({summary:task.summary,category:suggestCategory(task.events.find(e=>e.kind==='prompt'&&e.agentId===built.root)?.text??''),
    missingWork:[...task.agents.values()].some(a=>a.kind!=='review'&&a.tokens===null),missingReview:[...task.agents.values()].some(a=>a.kind==='review'&&a.tokens===null),
    prompts:task.events.filter(e=>e.kind==='prompt'&&e.agentId===built.root).length}))};
}
const sum=(points:Point[],field:keyof Counters='total_tokens'):number|null=>{const values=points.map(p=>p[field]).filter((v):v is number=>v!==null);return values.length?values.reduce((a,b)=>a+b,0):null;};
const percent=(part:number|null,total:number|null)=>part!==null&&total!==null&&total>0?100*part/total:null;
export function quantile(sorted:number[],p:number):number|null {if(!sorted.length)return null;const index=(sorted.length-1)*p,lower=Math.floor(index),fraction=index-lower;return sorted[lower]!+(sorted[Math.ceil(index)]!-sorted[lower]!)*fraction;}
export function periodStart(now:Date,period:UsagePeriod):Date {
  const shifted=new Date(now.getTime()+9*3600000),days=period==='today'?1:period==='7d'?7:30;
  return new Date(Date.UTC(shifted.getUTCFullYear(),shifted.getUTCMonth(),shifted.getUTCDate()-(days-1))-9*3600000);
}
export function usageReport(sources:{run:RunView;data:PreparedUsage;categories:Record<string,TaskCategory>}[],names:Map<string,string>,options:{period:UsagePeriod;runId?:string;taskId?:string;includeReviews:boolean;now?:Date}):UsageReport {
  const now=options.now??new Date(),to=now.toISOString(),from=periodStart(now,options.period).toISOString(),cohortFrom=new Date(now.getTime()-90*86400000).toISOString();
  const accepted=(p:Point)=>options.includeReviews||p.kind!=='review';
  const inPeriod=(p:Point)=>p.at>=from&&p.at<=to;
  const allPoints=sources.flatMap(s=>s.data.points).filter(accepted),periodPoints=allPoints.filter(inPeriod),total=sum(periodPoints);
  const allTasks:UsageTask[]=sources.flatMap(({run,data,categories:overrides})=>data.tasks.map(t=>{
    const points=data.points.filter(p=>p.taskId===t.summary.id&&accepted(p)),tokens=sum(points);
    return {id:t.summary.id,runId:run.id,projectId:run.workspaceId,title:t.summary.title,at:t.summary.at,status:t.summary.status,category:overrides[t.summary.id]??t.category,
      categorySource:overrides[t.summary.id]?'manual':'automatic',tokens,periodTokens:points.some(inPeriod)?sum(points.filter(inPeriod)):tokens===null?null:0,
      completeUsage:tokens!==null&&!t.missingWork&&(!options.includeReviews||!t.missingReview)&&points.every(p=>p.total_tokens!==null)} as UsageTask;
  }));
  const tasks=allTasks.filter(t=>t.runId===options.runId).sort((a,b)=>b.at.localeCompare(a.at)),selected=options.taskId?tasks.find(t=>t.id===options.taskId)??null:tasks[0]??null;
  if(options.taskId&&!selected)throw new Error('Task not found');
  const sessions=sources.map(s=>({id:s.run.id,name:s.run.displayTitle||s.run.requestTitle||s.run.title,tokens:sum(s.data.points.filter(p=>accepted(p)&&inPeriod(p)))??0,percent:null as number|null}));
  for(const s of sessions)s.percent=percent(s.tokens,total);
  const projects=[...names].map(([id,name])=>({id,name,tokens:sources.filter(s=>s.run.workspaceId===id).reduce((n,s)=>n+(sum(s.data.points.filter(p=>accepted(p)&&inPeriod(p)))??0),0),percent:null as number|null}));
  for(const p of projects)p.percent=percent(p.tokens,total);
  const peers=selected?allTasks.filter(t=>!(t.id===selected.id&&t.runId===selected.runId)&&t.status==='completed'&&t.completeUsage&&t.category===selected.category&&t.category!=='other'&&t.at>=cohortFrom&&t.at<=to):[];
  const values=peers.map(t=>t.tokens!).sort((a,b)=>a-b);
  const reason=!selected?'요청을 선택하세요.':selected.category==='other'?'작업 유형을 지정하면 비교할 수 있습니다.':!selected.completeUsage?'이 요청의 사용량 일부가 미확인이어서 비교를 보류합니다.':peers.length<5?`비교 근거 부족 · 완료된 같은 유형 작업 ${peers.length}/5건`:null;
  const median=reason?null:quantile(values,.5),chosenSource=sources.find(s=>s.run.id===selected?.runId),chosen=chosenSource?.data.points.filter(p=>p.taskId===selected?.id)??[],chosenIncluded=chosen.filter(accepted);
  const taskMeta=chosenSource?.data.tasks.find(t=>t.summary.id===selected?.id);
  return {period:options.period,from,to,includeReviews:options.includeReviews,total,projects:projects.sort((a,b)=>b.tokens-a.tokens),sessions:sessions.sort((a,b)=>b.tokens-a.tokens),
    coverage:{projects:names.size,sessions:sources.length,unknownReports:periodPoints.filter(p=>p.total_tokens===null).length,unattributedTokens:sum(periodPoints.filter(p=>!p.taskId))??0,oldestReport:allPoints.reduce<string|null>((old,p)=>!old||p.at<old?p.at:old,null)},
    tasks,selected,share:{overall:percent(selected?.periodTokens??null,total),project:percent(selected?.periodTokens??null,projects.find(p=>p.id===selected?.projectId)?.tokens??null),session:percent(selected?.periodTokens??null,sessions.find(s=>s.id===selected?.runId)?.tokens??null)},
    comparison:{count:peers.length,median,q1:reason?null:quantile(values,.25),q3:reason?null:quantile(values,.75),ratio:median&&selected?.tokens!==null?selected!.tokens!/median:null,percentile:!reason&&selected?.tokens!==null?100*values.filter(v=>v<selected!.tokens!).length/values.length:null,reason,provisional:selected?.status!=='completed',peers:peers.sort((a,b)=>b.at.localeCompare(a.at)),from:cohortFrom},
    breakdown:{main:sum(chosen.filter(p=>p.kind==='main')),worker:sum(chosen.filter(p=>p.kind==='worker')),review:sum(chosen.filter(p=>p.kind==='review')),input:sum(chosenIncluded,'input_tokens'),output:sum(chosenIncluded,'output_tokens'),cached:sum(chosenIncluded,'cached_input_tokens'),prompts:taskMeta?.prompts??0,reports:chosenIncluded.length,spikes:chosenIncluded.filter(p=>p.total_tokens!==null&&p.total_tokens>0).sort((a,b)=>b.total_tokens!-a.total_tokens!).slice(0,5).map(p=>({at:p.at,tokens:p.total_tokens!}))}};
}
