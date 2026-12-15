import { workCheck } from '../../../packages/core/src/work-check.ts';
import { ActivityTimeline } from './activity-timeline.tsx';
import { apiFetch } from './api-client.ts';
import { useEffect,useState } from 'react';
import type { WorkProgress,WorkAgent,UsageReport } from '../../../packages/contracts/src/index.ts';
import { comparisonSignal } from '../../../packages/core/src/work-progress.ts';
import { Modal } from './modal.tsx';
import { manage } from './project-manager.tsx';
const n=(v:number|null)=>v===null?'미확인':v.toLocaleString('ko-KR');
const time=(at:string|null)=>at?new Date(at).toLocaleTimeString('ko-KR',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'}):'미기록';
const state=(s:string)=>({running:'진행 중',completed:'턴 완료',interrupted:'중단 기록',unknown:'상태 미확인'}[s]??s);
export function WorkBoard({runId,taskId,cursor,comparison,onHistory,available=true,live=true}:{runId:string;taskId:string;cursor:number;comparison?:UsageReport['comparison'];onHistory:()=>void;available?:boolean;live?:boolean}){
  const [data,setData]=useState<WorkProgress|null>(null),[error,setError]=useState(''),[revision,setRevision]=useState(0),[draft,setDraft]=useState(''),[saving,setSaving]=useState(false),[actor,setActor]=useState<WorkAgent|null>(null);
  useEffect(()=>{const abort=new AbortController();void apiFetch(`/api/runs/${runId}/work?task=${taskId}`,{signal:abort.signal}).then(async r=>{if(!r.ok)throw new Error('작업 현황을 불러오지 못했습니다.');return r.json();}).then(v=>{if(!abort.signal.aborted){setData(v);setError('');}}).catch(e=>{if(!abort.signal.aborted)setError(e instanceof Error?e.message:'연결 실패');});return()=>abort.abort();},[runId,taskId,cursor,revision]);
  useEffect(()=>{setDraft(data?.budget===null||!data?'':String(data.budget));},[data?.budget,taskId]);
  // Time windows expire even if the event cursor has not advanced.
  useEffect(()=>{if(!live)return;const timer=setInterval(()=>setRevision(v=>v+1),15000);return()=>clearInterval(timer);},[live]);
  const [showSignals,setShowSignals]=useState(false);
  const headline=data?workCheck(data,data.signals,available).level:null;
  useEffect(()=>{
    if(comparison||!headline)return;
    const previous=document.title;
    document.title='AgentMeter · '+({attention:'확인 필요',watch:'주의',unknown:'판단 보류',quiet:'작업 관측'})[headline];
    return()=>{document.title=previous;};
  },[comparison,headline]);
  const save=async()=>{setSaving(true);try{await manage(`/api/runs/${runId}/tasks/${taskId}/budget`,{tokens:draft.trim()?Number(draft):null});setRevision(v=>v+1);}catch(e){setError(e instanceof Error?e.message:'저장 실패');}finally{setSaving(false);}};
  if(error)return <p role="alert" className="banner error">{error}<button onClick={()=>setRevision(v=>v+1)}>다시 확인</button></p>;
  if(!data||data.task.id!==taskId)return <p role="status">작업 분담과 사용량을 확인하고 있습니다.</p>;
  const comparisonWarning=comparison?comparisonSignal(comparison):null,signals=[...data.signals,...(comparisonWarning?[comparisonWarning]:[])],maximum=Math.max(1,...data.trend.map(p=>p.tokens??0));
  const check=workCheck(data,signals,available);
  const focus=data.agents.find(a=>a.id===check.agentId);
  const repeat=signals.find(s=>s.failure&&s.failure.agentId===focus?.id)?.failure;
  const pace=signals.some(s=>s.id==='pace');
  const openEvidence=signals.some(s=>s.id==='budget'||s.id==='comparison')&&!focus;
  return <div className="work-board">
    <section className={'work-check '+check.level} aria-label="현재 작업 점검">
      <div><span>{({attention:'확인 필요',watch:'주의',unknown:'판단 보류',quiet:'관측 요약'})[check.level]}</span>
        <h3 role="status">{check.title}</h3>
        {focus&&<p className="focus-role" title={focus.role}>{focus.kind==='main'?'메인 요청':'담당 작업'} · {focus.role}</p>}
        <p>{check.next}</p>
      </div>
      {repeat?<ActivityTimeline data={data} runId={runId} focusAgent={check.agentId}/>:openEvidence?
        <button className="secondary" onClick={()=>setShowSignals(true)}>사용량 근거 보기</button>:
        <button className="secondary" onClick={onHistory}>작업 기록 보기</button>}
    </section>
    <section className="work-summary" aria-label="현재 요청 진행과 사용량">
      <div><span>이 요청의 관측 사용량</span><strong>{n(data.total)} <small>토큰</small></strong><small>{data.partial?'부분합 · ':''}{data.budgetPercent===null?'메인 + 작업 에이전트':'예산 '+n(data.budget)+'의 '+data.budgetPercent.toFixed(1)+'%'}</small></div>
      <div><span>작업 주체</span><strong>{data.active} <small>진행 중 / {data.agents.length}개</small></strong><small>응답 종료 {data.completed}개</small></div>
      <div><span>최근 5분 사용량 증가</span><strong>{n(data.recent.tokens)} <small>토큰</small></strong><small>{pace&&<b className="pace-alert">직전 5분의 {(data.recent.tokens!/data.recent.previousTokens!).toFixed(1)}배 · </b>}보고 {data.recent.reports}회{data.recent.unknownReports>0?` · 미확인 ${data.recent.unknownReports}회 / 부분합`:''} · 마지막 사용량 보고 {time(data.lastReportAt)}</small></div>
    </section>
    <div className="work-links">{repeat?<button className="secondary" onClick={onHistory}>요청과 전체 작업 기록</button>:<ActivityTimeline data={data} runId={runId}/>}
      <button className="secondary" onClick={()=>setShowSignals(true)}>사용량 근거 {signals.length?'('+signals.length+')':''} · 예산 설정</button>
    </div>
    <section className="work-actors"><div className="work-section-heading"><h3>누가 어떤 일을 하고 있나요?</h3></div>
      <p className="small-note">막대는 토큰 사용 비중입니다. 담당 지시와 최근 활동은 각 행을 눌러 확인하세요.</p>
      <div className="actor-grid" aria-label="에이전트별 담당 작업">{[...data.agents].sort((a,b)=>Number(b.id===check.agentId)-Number(a.id===check.agentId)).map(a=><button key={a.id} className={data.signals.some(s=>s.failure?.agentId===a.id&&!s.failure.laterSuccess)?"actor-row flagged":"actor-row"} onClick={()=>setActor(a)}>
        <div className="actor-identity"><strong>{a.kind==='main'?'메인':'작업 에이전트'} · {a.id.slice(0,8)}</strong><span className={`status ${a.status}`}>{state(a.status)}</span></div>
        <div className="actor-work"><strong>{a.role}</strong><small>최근 활동 {time(a.activity?.at??null)} · {a.activity?.text?.replace(/\s+/gu,' ').slice(0,140)??a.activity?.tool??a.activity?.operation??'공개 활동 미기록'}</small></div>
        <div className="actor-usage"><strong>{n(a.tokens)} 토큰</strong>{!!data.signals.find(s=>s.failure?.agentId===a.id)&&<small style={{color:'#973e16'}}>{data.signals.find(s=>s.failure?.agentId===a.id)?.title.split(' · ').at(-1)}</small>}<span>{a.share===null?'비중 미확인':`${a.share.toFixed(1)}%`}{a.unknownReports>0?' · 부분합':''}</span>{a.share!==null?<meter aria-label={`${a.id.slice(0,8)} 토큰 비중`} min={0} max={100} value={a.share}/>:<span className="unknown-bar">미확인</span>}</div>
      </button>)}</div>
      <p className="small-note">내부 승인 검토 {data.reviews}개 · {n(data.reviewTokens)} 토큰은 별도입니다. 위 합계·비중·주의 판단에는 포함하지 않습니다.</p>
    </section>
    {showSignals&&<Modal title="사용량 근거와 예산" onClose={()=>setShowSignals(false)}><section className={`work-attention ${signals.length?'has-signals':''}`} aria-label="사용량 확인 근거"><h3>{signals.length?`사용량 확인 항목 ${signals.length}개`:'설정된 주의 조건에 해당하는 항목 없음'}</h3>
      {signals.map(s=><details key={s.id} open><summary>{s.title}</summary><p>{s.evidence}</p><p className="small-note">{s.caution}</p></details>)}
      {!signals.length&&<p className="small-note">효율이 좋거나 사용량이 적다는 판정은 아닙니다.{data.partial?' 사용량 일부가 미확인입니다.':''} {comparison?.reason??(comparison?'유형 비교는 모델·난이도를 보정하지 않습니다.':'유사 작업 비교는 과거 이력 상세에서 조회할 수 있습니다.')}</p>}
      <details className="budget-settings" open><summary>요청 예산과 최근 증가 추이 {data.budget===null?'· 예산 미설정':`· ${n(data.budget)} 토큰`}</summary>
        <form onSubmit={e=>{e.preventDefault();void save();}}><label>이 요청의 참고 예산 (토큰)<input aria-label="요청 토큰 예산" type="number" min={1000} max={1000000000} step={1} placeholder="미설정" value={draft} onChange={e=>setDraft(e.target.value)}/></label><button className="secondary" disabled={saving}>예산 저장</button></form>
        <p>예산 비중: {data.budgetPercent===null?'미설정 또는 사용량 미확인':`${data.budgetPercent.toFixed(1)}%`}. 80%부터 안내하며 자동 중단하지 않습니다. 빈 값으로 저장하면 예산을 해제합니다.</p>
        <div className="token-spark" aria-label="최근 10분 토큰 증가 막대그래프">{data.trend.map(p=><div key={p.at} title={`${time(p.at)} 이후 1분: ${n(p.tokens)} 토큰 · 보고 ${p.reports}회 · 미확인 ${p.unknownReports}회`}><span className={p.tokens===null?'no-report':''} style={{height:`${p.tokens===null?4:Math.max(2,100*p.tokens/maximum)}%`}}/><small>{time(p.at)}</small></div>)}</div>
        <p className="small-note">1분 구간별 보고 증가분. 회색은 보고 없음/미확인입니다. 보고 지연을 포함하며 모델 실행 시각이나 속도가 아닙니다.</p>
        <details><summary>정확한 수치와 주의 기준</summary><ul>{data.trend.map(p=><li key={p.at}>{time(p.at)} 이후 1분 · {n(p.tokens)} 토큰 / 보고 {p.reports}회 / 미확인 {p.unknownReports}회</li>)}</ul><p>급증: 최근·직전 5분에 각각 확인된 보고 2회 이상, 최근 1만 토큰 이상·직전의 2배 이상. 기록 간격: 진행 중에 최근 5분 사용량이 증가했지만 공개 활동은 5분 이상 없음. 비교: 같은 유형 완료 표본 5건 이상이며 중앙값의 2배 이상. 모든 기준은 점검을 돕는 규칙이며 낭비 판정이 아닙니다.</p></details>
      </details>
    </section></Modal>}
    {actor&&<Modal title="에이전트 담당 작업과 근거" onClose={()=>setActor(null)}><h3>{actor.kind==='main'?'메인':'작업 에이전트'} · {actor.id.slice(0,8)}</h3><p>{n(actor.tokens)} 토큰 · {state(actor.status)} · 미확인 보고 {actor.unknownReports}회</p><h4>기록된 담당 지시</h4><pre className="task-text">{actor.roleEvidence?.text??'담당 지시 본문이 기록되지 않았거나 저장이 꺼져 있습니다.'}</pre>{actor.roleEvidence&&<p className="small-note">{time(actor.roleEvidence.at)} · {actor.roleEvidence.kind==='delegation'?'위임 기록':'받은 입력'} · 원본 {actor.roleEvidence.source.eventType} / 순번 {actor.roleEvidence.source.ordinal??'미기록'}</p>}<h4>마지막 공개 활동</h4><p>{actor.activity?.text??actor.activity?.tool??actor.activity?.operation??'미기록'}</p><button className="secondary" onClick={()=>{setActor(null);onHistory();}}>요청 전체 이력 보기</button></Modal>}
  </div>;
}
