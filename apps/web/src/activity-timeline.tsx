import { useState } from 'react';
import type { WorkProgress } from '../../../packages/contracts/src/index.ts';
import { apiFetch } from './api-client.ts';
import { Modal } from './modal.tsx';
import './timeline.css';

const count=(n:number|null)=>n===null?'미확인':n.toLocaleString('ko-KR');
const time=(at:string)=>new Date(at).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const who=(work:WorkProgress,id:string)=>work.agents.find(a=>a.id===id)?.kind==='main'?'메인':'작업 '+id.slice(0,8);
export function ActivityTimeline({data,runId,focusAgent}:{data:WorkProgress;runId:string;focusAgent?:string|undefined}){
  const [view,setView]=useState<WorkProgress|null>(null);
  const [agent,setAgent]=useState('');
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const peak=data.buckets.filter(b=>b.tokens!==null&&b.tokens>0).sort((a,b)=>b.tokens!-a.tokens!)[0];
  const rows=view?.buckets.filter(b=>!agent||b.agentId===agent)??[];
  const max=rows.reduce((m,r)=>Math.max(m,r.tokens??0),1);
  const shift=async(end:string)=>{
    setLoading(true);setError('');
    try{
      const response=await apiFetch('/api/runs/'+runId+'/work?'+new URLSearchParams({task:data.task.id,until:end}));
      if(!response.ok)throw Error();
      setView(await response.json());
    }catch{setError('구간을 불러오지 못했습니다. 다시 시도하세요.');}
    finally{setLoading(false);}
  };
  const latest=view?.recent.to===data.recent.to;
  const evidence=view?.signals.find(s=>s.failure&&s.failure.agentId===agent)?.failure;
  return <>
    <button className={focusAgent?"secondary focus-timeline":"activity-entry"} onClick={()=>{setView(data);setAgent(focusAgent??'');setError('');}}>
      {focusAgent?'실패 시점 보기 →':<><span><small>최근 10분 · 가장 많이 증가한 1분</small>
        <strong>{peak?who(data,peak.agentId)+'  +'+count(peak.tokens)+' 토큰'+(peak.unknown?' (부분합)':''):'확인된 증가량 없음'}</strong>
        {peak&&<small>{time(peak.from)} – {time(peak.to)} · {peak.labels.join(' · ')||'같은 구간에 활동 기록 없음'}</small>}
      </span><span>활동 타임라인 보기 →</span></>}
    </button>
    {view&&<Modal title="활동과 토큰 증가 타임라인" onClose={()=>setView(null)}>
      {evidence&&<div className="failure-flow">
        <strong>{who(view,agent)} · {evidence.label} {evidence.count}회</strong>
        <p>같은 도구의 마지막 실패 {time(evidence.lastFailureAt)} → {evidence.successAt?'이후 성공 기록 '+time(evidence.successAt):'이후 성공 기록 미확인'}</p>
        <small>종료 코드 0을 성공으로 표시합니다. 같은 명령인지, 문제가 해결됐는지는 Codex에서 확인하세요.</small>
      </div>}
      <div className="time-controls">
        <select aria-label="타임라인 에이전트" value={agent} onChange={e=>setAgent(e.target.value)}>
          <option value="">메인과 작업 에이전트</option>
          {view.agents.map(a=><option key={a.id} value={a.id}>{who(view,a.id)}</option>)}
        </select>
        <button className="secondary" disabled={loading||view.trend[0]!.at<=view.task.at} onClick={()=>void shift(view.trend[0]!.at)}>이전 10분</button>
        <button className="secondary" disabled={loading||latest} onClick={()=>void shift(new Date(Math.min(Date.parse(data.recent.to),Date.parse(view.recent.to)+600000)).toISOString())}>다음 10분</button>
        <button className="secondary" disabled={loading} onClick={()=>{setView(data);setError('');}}>최근 10분</button>
        {data.lastReportAt&&<button className="secondary" disabled={loading} onClick={()=>void shift(data.lastReportAt!)}>마지막 보고 구간</button>}
      </div>
      <p className="task-note">{new Date(view.trend[0]!.at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'})} – {new Date(view.recent.to).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'})} · 한국 시간</p>
      <p className="task-note">사용량 보고와 공개 활동을 에이전트별로 1분씩 묶었습니다. 같은 구간의 활동에 토큰이 모두 쓰였다는 뜻은 아닙니다. 막대는 표시된 구간 중 최댓값 대비입니다.</p>
      {error&&<p role="alert">{error}</p>}
      {!rows.length&&<p>이 구간에 해당하는 활동이나 보고가 없습니다.</p>}
      <ol className="activity-rows" aria-busy={loading}>{rows.map(b=><li key={b.agentId+b.from}>
        <div><span>{time(b.from)} – {time(b.to)} · {who(view,b.agentId)}</span>
          <strong>{b.reports?b.tokens===null?'미확인':'+'+count(b.tokens)+' 토큰'+(b.unknown?' · 부분합':''):'보고 없음'}</strong></div>
        <div className="activity-track"><i style={{width:(b.tokens??0)/max*100+'%'}}/></div>
        <small>{b.labels.join(' · ')||'활동 기록 없음'} · 활동 {b.activities}회 · 보고 {b.reports}회{b.unknown?' · 미확인 '+b.unknown+'회':''}</small>
        {!!b.failures&&<b>실패 {b.failures}회</b>}
      </li>)}</ol>
    </Modal>}
  </>;
}
