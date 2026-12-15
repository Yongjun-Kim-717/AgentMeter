import { timeline, type ActivityPoint } from './activity-timeline.ts';
import { buildTasks } from './task-trace.ts';
import type { StoredEvent, WorkProgress, WorkAgent, TaskSummary, UsageSignal, UsageReport } from '../../contracts/src/index.ts';
const sum = (ns:(number|null)[]) => {const known=ns.filter((n):n is number=>n!==null);return known.length?known.reduce((a,b)=>a+b,0):null;};
export function comparisonSignal(comparison:UsageReport['comparison']):UsageSignal|null {
  if(comparison.reason||comparison.count<5||comparison.ratio===null||comparison.ratio<2)return null;
  return {id:'comparison',title:'같은 유형의 중앙값보다 사용량이 큽니다',evidence:`최근 90일 동일 유형 완료 요청 ${comparison.count}건 · 중앙값 ${comparison.median?.toLocaleString('ko-KR')} 토큰의 ${comparison.ratio.toFixed(1)}배 (표시 기준 2배 이상)`,caution:'유형만 맞춘 참고 비교입니다. 모델·난이도·작업 규모를 보정하지 않았으며 낭비 판정이 아닙니다.'};
}
/** Evidence only: no inferred task completion percentage, waiting state, or invented role. */
export function workProgress(events:StoredEvent[],options:{taskId?:string;budget?:number|null;now?:Date}={},built=buildTasks(events)):WorkProgress|null {
  const task=options.taskId?built.tasks.find(t=>t.summary.id===options.taskId):built.tasks[0];
  if(!task)return null;
  const now=options.now??new Date(),end=now.getTime(),start=end-300000,previous=start-300000;
  const bySeq=new Map(events.map(e=>[e.seq,e])),deltas=built.deltas,workers=[...task.agents.values()].filter(a=>a.kind!=='review');
  const points=task.events.filter(e=>e.kind==='usage'&&workers.some(a=>a.id===e.agentId)).map(e=>({agentId:e.agentId,time:Date.parse(e.at),at:e.at,tokens:deltas.get(String(bySeq.get(e.sequence)?.payload.baseKey))?.total_tokens??null}));
  const current=points.filter(p=>p.time>start&&p.time<=end),prior=points.filter(p=>p.time>previous&&p.time<=start);
  const total=sum(workers.map(a=>a.tokens)),partial=workers.some(a=>a.tokens===null||a.unknownReports>0);
  const activities=task.events.filter(e=>workers.some(a=>a.id===e.agentId)&&['progress','result','tool','plan','delegation','agent-activity'].includes(e.kind));
  const agents=workers.map(a=>{
    const direct=task.events.filter(e=>e.agentId===a.id&&e.kind==='prompt'&&e.text).at(-1);
    const label=task.events.filter(e=>e.kind==='agent-activity'&&e.receivers.includes(a.id)&&e.text).at(-1)?.text;
    const assignment=direct??task.events.filter(e=>e.kind==='delegation'&&e.receivers.includes(a.id)&&e.text).at(-1)??null;
    return {...a,role:assignment?.text?.replace(/\s+/gu,' ').slice(0,220)??(a.kind==='main'?task.summary.title:label?'기록된 이름 · '+label+' (지시 본문 미확인)':'담당 지시 미기록'),roleEvidence:assignment,activity:activities.filter(e=>e.agentId===a.id).at(-1)??null,
      share:a.tokens!==null&&total!==null&&total>0?100*a.tokens/total:null,recentTokens:sum(current.filter(p=>p.agentId===a.id).map(p=>p.tokens))};
  }).sort((a,b)=>Number(b.kind==='main')-Number(a.kind==='main')||(b.tokens??-1)-(a.tokens??-1));
  return renderWorkProgress(task.summary,agents,points,points.at(-1)?.at??null,options.budget??null,now,activities);
}

export interface WorkPoint {agentId:string;time:number;at:string;tokens:number|null}
/** Shared presentation rules for indexed incremental views and explicit archive analysis. */
export function renderWorkProgress(task:TaskSummary,actors:WorkAgent[],points:WorkPoint[],lastReportAt:string|null,budget:number|null,now:Date,activities:ActivityPoint[]=[]):WorkProgress {
  const end=now.getTime(),start=end-300000,previous=start-300000;
  const current=points.filter(p=>p.time>start&&p.time<=end),prior=points.filter(p=>p.time>previous&&p.time<=start);
  const total=sum(actors.map(a=>a.tokens)),partial=actors.some(a=>a.tokens===null||a.unknownReports>0);
  const agents=actors.map(a=>({...a,share:a.tokens!==null&&total!==null&&total>0?100*a.tokens/total:null,recentTokens:sum(current.filter(p=>p.agentId===a.id).map(p=>p.tokens))})).sort((a,b)=>Number(b.kind==='main')-Number(a.kind==='main')||(b.tokens??-1)-(a.tokens??-1));
  const recent=sum(current.map(p=>p.tokens)),before=sum(prior.map(p=>p.tokens)),budgetPercent=budget&&total!==null?100*total/budget:null;
  const {buckets,repeats}=timeline(actors,points,activities,end);
  const signals:UsageSignal[]=[...repeats];
  if(budgetPercent!==null&&budgetPercent>=80)signals.push({id:'budget',title:budgetPercent>100?'설정한 요청 예산을 넘었습니다':budgetPercent===100?'설정한 요청 예산에 도달했습니다':'요청 예산에 가까워졌습니다',evidence:`확인된 ${total!.toLocaleString('ko-KR')} / 설정 예산 ${budget!.toLocaleString('ko-KR')} 토큰 · ${budgetPercent.toFixed(1)}% (주의 기준 80%)`,caution:`사용자가 정한 참고 예산이며 자동 중단하지 않습니다.${partial?' 일부 사용량이 미확인이므로 실제 사용량은 더 클 수 있습니다.':''}`});
  if(current.length>=2&&prior.length>=2&&current.every(p=>p.tokens!==null)&&prior.every(p=>p.tokens!==null)&&recent!==null&&before!==null&&before>0&&recent>=10000&&recent>=2*before)
    signals.push({id:'pace',title:'최근 토큰 증가량이 커졌습니다',evidence:`최근 5분 ${recent.toLocaleString('ko-KR')} / 직전 5분 ${before.toLocaleString('ko-KR')} 토큰 · ${(recent/before).toFixed(1)}배. 기준: 각 구간 보고 2회 이상, 최근 1만 토큰 이상·2배 이상.`,caution:'보고 저장 시각 기준입니다. 지연된 보고가 몰릴 수 있으며 낭비나 실행 속도를 뜻하지 않습니다.'});
  const lastActivity=agents.map(a=>a.activity).filter((e):e is NonNullable<typeof e>=>!!e).sort((a,b)=>b.at.localeCompare(a.at)||b.sequence-a.sequence)[0]??null;
  if(task.status==='running'&&recent!==null&&recent>0&&end-Date.parse(lastActivity?.at??task.at)>=300000)
    signals.push({id:'activity-gap',title:'최근 공개 활동 기록을 확인해 보세요',evidence:`최근 5분 토큰 증가 ${recent.toLocaleString('ko-KR')} · 마지막 공개 활동 ${lastActivity?.at??task.at} 이후 5분 이상.`,caution:'중간 작업이나 도구 실행이 기록되지 않았을 수 있습니다. 작업 정지나 낭비로 단정하지 않습니다.'});
  const trend=Array.from({length:10},(_,i)=>{const from=previous+i*60000,to=from+60000,ps=points.filter(p=>p.time>from&&p.time<=to);return {at:new Date(from).toISOString(),tokens:sum(ps.map(p=>p.tokens)),reports:ps.length,unknownReports:ps.filter(p=>p.tokens===null).length};});
  return {task,buckets,agents,total,partial,reviewTokens:task.reviewTokens,reviews:task.reviews,active:agents.filter(a=>a.status==='running').length,completed:agents.filter(a=>a.status==='completed').length,
    lastActivity,lastReportAt,budget,budgetPercent,signals,
    recent:{from:new Date(start).toISOString(),to:now.toISOString(),tokens:recent,previousTokens:before,reports:current.length,previousReports:prior.length,unknownReports:current.filter(p=>p.tokens===null).length},trend};
}
