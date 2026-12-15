import { apiFetch } from './api-client.ts';
import { useEffect, useRef, useState } from 'react';
import { InterruptPanel } from './interrupt-panel.tsx';
import type { TaskTrace, TraceEvent } from '../../../packages/contracts/src/index.ts';
const number=(v:number|null|undefined)=>v==null?'—':v.toLocaleString('ko-KR');
const date=(v:string)=>new Date(v).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const status=(v:string)=>({running:'진행 중',completed:'턴 완료',interrupted:'중단 기록',starting:'기록 대기','needs-attention':'작업 에이전트 중단',unknown:'미확인',failed:'실패',declined:'거절',in_progress:'진행 중'}[v]??v);
const kinds:Record<string,string>={start:'턴 시작',finish:'턴 종료',interruption:'중단 기록',prompt:'입력 지시',assignment:'에이전트가 받은 지시',progress:'진행 메시지',result:'결과 메시지',plan:'명시된 계획',delegation:'작업 위임', 'agent-activity':'에이전트 활동',tool:'도구 활동',usage:'사용량 보고'};
const short=(id:string)=>id.slice(0,8);
async function fetchTrace(runId:string,task:string,agent:string,reviews:boolean,signal?:AbortSignal,before?:number):Promise<TaskTrace>{
  const query=new URLSearchParams(); if(task)query.set('task',task);if(agent)query.set('agent',agent);if(reviews)query.set('reviews','1');if(before)query.set('before',String(before));
  const response=await apiFetch(`/api/runs/${encodeURIComponent(runId)}/trace?${query}`,signal?{signal}:{});
  if(!response.ok)throw new Error('작업 기록을 불러오지 못했습니다. 연결 상태를 확인하세요.');
  return response.json() as Promise<TaskTrace>;
}
export function TaskExplorer({runId,cursor,initialTaskId='',initialSection='request'}:{runId:string;cursor:number;initialTaskId?:string;initialSection?:'request'|'agents'|'history'}){
  const [taskId,setTaskId]=useState(initialTaskId),[agent,setAgent]=useState(''),[reviews,setReviews]=useState(false),[section,setSection]=useState(initialSection);
  const [data,setData]=useState<TaskTrace|null>(null),[history,setHistory]=useState<TraceEvent[]>([]),[next,setNext]=useState<number|null>(null);
  const [error,setError]=useState(''),[loadingMore,setLoadingMore]=useState(false),[evidence,setEvidence]=useState<TraceEvent|null>(null);
  const generation=useRef(0),loadedOlder=useRef(false),currentTask=useRef('');
  useEffect(()=>{generation.current++;loadedOlder.current=false;currentTask.current='';setHistory([]);setEvidence(null);setData(null);setNext(null);setLoadingMore(false);},[taskId,agent,reviews,runId]);
  useEffect(()=>{
    const controller=new AbortController(),version=generation.current;
    void fetchTrace(runId,taskId,agent,reviews,controller.signal).then(value=>{
      if(controller.signal.aborted||version!==generation.current)return;
      const changed=currentTask.current!==value.task?.id;
      if(changed){loadedOlder.current=false;currentTask.current=value.task?.id??'';}
      setData(value);setError('');
      setHistory(old=>loadedOlder.current&&!changed?[...new Map([...value.events,...old].map(e=>[e.sequence,e])).values()].sort((a,b)=>b.at.localeCompare(a.at)||b.sequence-a.sequence):value.events);
      if(!loadedOlder.current)setNext(value.nextBefore);
    }).catch(e=>{if(!controller.signal.aborted)setError(e instanceof Error?e.message:'기록 조회 실패');});
    return()=>controller.abort();
  },[runId,cursor,taskId,agent,reviews]);
  const loadMore=async()=>{
    if(!next||loadingMore||!data?.task)return;
    const version=generation.current,selected=data.task.id;setLoadingMore(true);
    try{const value=await fetchTrace(runId,selected,agent,reviews,undefined,next);if(version!==generation.current||selected!==currentTask.current)return;
      loadedOlder.current=true;setHistory(old=>[...new Map([...old,...value.events].map(e=>[e.sequence,e])).values()].sort((a,b)=>b.at.localeCompare(a.at)||b.sequence-a.sequence));setNext(value.nextBefore);
    }catch(e){if(version===generation.current)setError(e instanceof Error?e.message:'이전 기록 조회 실패');}
    finally{if(version===generation.current)setLoadingMore(false);}
  };
  const task=data?.task,workers=data?.agents.filter(a=>a.kind!=='review')??[],internal=data?.agents.filter(a=>a.kind==='review')??[];
  const agentLabel=(id:string)=>{const a=data?.agents.find(a=>a.id===id);return `${a?.kind==='review'?'내부 승인 검토':a?.kind==='main'?'메인':'작업 에이전트'} · ${short(id)}`;};
  const body=(e:TraceEvent)=><>{e.text?<pre className="task-text">{e.text}</pre>:<p className="small-note">본문이 기록되지 않았습니다.</p>}{e.truncated&&<p className="small-note">긴 메시지는 앞 12,000자까지 표시됩니다.</p>}</>;
  const interruption=(e:TraceEvent)=><div className="interruption-row" key={e.sequence}><div><strong>{agentLabel(e.agentId)}</strong><p>{date(e.at)} · 중단 이벤트 기록</p><span>기록된 사유: {e.reason??'미기록'} · 중단 주체와 상세 원인: 미확인</span></div><button className="secondary" onClick={()=>setEvidence(e)}>중단 근거 보기</button></div>;
  return <section className="task-explorer" aria-label="요청별 작업 흐름">
    <nav className="detail-tabs" aria-label="요청 상세 보기">{(['request','agents','history'] as const).map(s=><button key={s} aria-current={section===s?'page':undefined} onClick={()=>setSection(s)}>{s==='request'?'요청·응답':s==='agents'?'계획·에이전트':'활동·중단 근거'}</button>)}</nav>
    {error&&<div className="banner error" role="alert">{error}</div>}
    {!initialTaskId&&<label className="request-select">살펴볼 사용자 요청<select aria-label="살펴볼 사용자 요청" value={taskId} onChange={e=>{setTaskId(e.target.value);setAgent('');}}><option value="">가장 최근 요청 자동 선택</option>{data?.tasks.map((t,i)=><option value={t.id} key={t.id}>{data.tasks.length-i}. {t.title} · {date(t.at)}</option>)}</select></label>}
    {!task?<p className="empty-table">기존 요청 기록을 연결하고 있습니다. 원본이 없으면 요청 내용을 복원할 수 없습니다.</p>:<>
      <div className="request-heading"><h3>{task.title}</h3><span className={`status ${task.status}`}>{status(task.status)}</span></div>
      <p className="task-note">{date(task.at)} 시작 · ‘턴 완료’는 이 응답 턴의 종료이며 프로젝트 전체 완료를 뜻하지 않습니다.</p>
      {section==='request'&&<section className="request-card"><h3>사용자가 맡긴 작업</h3>{data.prompts.length?data.prompts.map((e,i)=><div className="message-block" key={e.sequence}><div className="message-meta">{i?'진행 중 추가 입력':'최초 요청'} · {date(e.at)}<button onClick={()=>setEvidence(e)}>기록 근거</button></div>{body(e)}</div>):<p className="empty-table">사용자 프롬프트 기록이 없습니다.</p>}</section>}
      {section==='agents'&&<section className="request-card"><h3>계획과 작업 분담</h3>{data.plans.length?data.plans.map(e=><div key={e.sequence}>{body(e)}</div>):<p className="small-note">별도의 구조화된 계획 기록은 없습니다. 공개된 설명은 ‘요청·응답’에서 확인할 수 있습니다.</p>}
        {data.delegations.length?data.delegations.map(e=><div className="delegation" key={e.sequence}><div className="message-meta">{e.kind === 'assignment' ? agentLabel(e.agentId) + ' · 받은 지시' : agentLabel(e.agentId) + ' → ' + (e.receivers.length ? e.receivers.map(short).join(', ') : '대상 미확인')}<button onClick={()=>setEvidence(e)}>위임 근거</button></div><strong>{e.operation??'에이전트 활동'}</strong>{e.text&&body(e)}{!e.text&&<p className="small-note">활동 기록은 있으나 담당 지시 본문은 제공되지 않았습니다.</p>}</div>):<p className="no-delegation">이 요청에서 실제 작업 위임 기록은 확인되지 않았습니다. 승인 검토 에이전트는 작업 분담에 포함하지 않습니다.</p>}
        <div className="task-agent-list">{workers.map(a=><div key={a.id}><span>{agentLabel(a.id)}</span><span className={`status ${a.status}`}>{status(a.status)}</span><strong>{number(a.tokens)} 토큰{a.unknownReports > 0 && ' · 확인된 부분합'}</strong></div>)}</div>
      </section>}
      {section==='request'&&<section className="request-card"><h3>공개된 진행·결과 메시지</h3><p className="small-note">사용자에게 보낸 최근 30개 메시지입니다. 이전 메시지는 ‘활동·중단 근거’에서 조회합니다.</p>{data.messages.length?data.messages.map(e=><details className="public-message" key={e.sequence} open={e.sequence===data.messages.at(-1)?.sequence}><summary>{e.kind==='result'?'결과':'진행'} · {date(e.at)} · {agentLabel(e.agentId)}</summary>{body(e)}<button className="text-button" onClick={()=>setEvidence(e)}>메시지 근거 보기</button></details>):<p className="empty-table">공개 메시지를 기다리는 중입니다.</p>}</section>}
      {section==='history'&&data.interruptions.filter(e=>workers.some(a=>a.id===e.agentId)).map(interruption)}
      {section!=='request'&&<details className="internal-review"><summary>내부 승인 검토 {internal.length}개 · 작업 분담과 별도</summary><p className="task-note">Codex 내부 승인 검토입니다. 이 상태만으로 메인 작업의 완료·중단을 판정하지 않습니다. 검토 메시지 본문은 수집하지 않습니다.</p>{internal.map(a=><div className="internal-agent" key={a.id}><span>{short(a.id)}</span><span className={`status ${a.status}`}>{status(a.status)}</span><span>{number(a.tokens)} 토큰{a.unknownReports > 0 && ' · 확인된 부분합'}</span></div>)}{data.interruptions.filter(e=>internal.some(a=>a.id===e.agentId)).map(interruption)}</details>}
      {section==='history'&&<section className="request-card task-history"><div className="history-heading"><div><h3>이 요청의 전체 활동 이력</h3><p>{data.totalEvents}개 중 {history.length}개 표시 · 과거 기록도 이어서 조회할 수 있습니다.</p></div><div className="history-controls"><label><span className="sr-only">요청 활동 에이전트</span><select aria-label="요청 활동 에이전트" value={agent} onChange={e=>setAgent(e.target.value)}><option value="">모든 작업 에이전트</option>{data.agents.filter(a=>reviews||a.kind!=='review').map(a=><option key={a.id} value={a.id}>{agentLabel(a.id)}</option>)}</select></label><label><input type="checkbox" checked={reviews} onChange={e=>{setReviews(e.target.checked);setAgent('');}}/> 내부 검토 포함</label></div></div>
        <div className="trace-events">{history.map(e=><button className="trace-event" key={e.sequence} onClick={()=>setEvidence(e)}><span>{date(e.at)}<small>{agentLabel(e.agentId)}</small></span><span><strong>{kinds[e.kind]??e.kind}{e.tool&&` · ${e.tool}`}</strong><small>{e.text?.replace(/\s+/gu,' ').slice(0,110)??(e.files.length?e.files.join(', '):e.reason?`기록된 사유: ${e.reason}`:e.status?(e.kind!=='finish' && e.status==='completed' ? '완료' : status(e.status)):'기록 수신')}</small></span><span>근거 보기 →</span></button>)}</div>{!history.length&&<p className="empty-table">이 조건에 해당하는 활동이 없습니다.</p>}{next&&<button className="secondary load-history" onClick={()=>void loadMore()} disabled={loadingMore}>{loadingMore?'불러오는 중…':'이전 활동 더 보기'}</button>}
      </section>}
      {data.unmappedEvents>0&&<p className="task-note">대화에서 요청 연결을 확인하지 못한 활동 {data.unmappedEvents}개는 임의로 귀속하지 않았습니다.</p>}
      {section==='history'&&<InterruptPanel key={`${runId}:${task.id}`} runId={runId} taskId={task.id}/>}
    </>}
    {evidence&&<Evidence event={evidence} agentLabel={agentLabel(evidence.agentId)} onClose={()=>setEvidence(null)}/>}
  </section>;
}
function Evidence({event:e,agentLabel,onClose}:{event:TraceEvent;agentLabel:string;onClose:()=>void}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{const dialog=ref.current;const previous=document.activeElement as HTMLElement|null;dialog?.showModal();return()=>{dialog?.close();previous?.focus();};},[]);
  return <dialog ref={ref} className="evidence-dialog" onCancel={ev=>{ev.stopPropagation();onClose();}} onClick={ev=>{if(ev.target===ev.currentTarget)onClose();}} aria-labelledby="evidence-title"><section><div className="evidence-heading"><h2 id="evidence-title">{e.kind === 'interruption' ? '중단 근거' : (kinds[e.kind]??e.kind) + '의 기록 근거'}</h2><button onClick={onClose} aria-label="근거 창 닫기">×</button></div><dl><div><dt>대상</dt><dd>{agentLabel}</dd></div><div><dt>기록 시각</dt><dd>{date(e.at)}</dd></div><div><dt>원본 이벤트</dt><dd><code>{e.source.eventType}</code></dd></div><div><dt>원본 기록 순번</dt><dd>{number(e.source.ordinal)}</dd></div><div><dt>기록 위치</dt><dd>세션 파일 지문 {short(e.source.fileId)} · 바이트 {e.source.offset}</dd></div><div><dt>연결된 턴</dt><dd>{e.turnId?short(e.turnId):'미확인'}</dd></div>{e.durationMs!==null&&<div><dt>기록된 소요 시간</dt><dd>{(e.durationMs/1000).toFixed(1)}초</dd></div>}{e.exitCode!==null&&<div><dt>종료 코드</dt><dd>{e.exitCode}</dd></div>}</dl>
    {e.kind==='interruption'&&<div className="interruption-explanation"><strong>확인된 사실: Codex가 턴 중단 이벤트를 기록했습니다.</strong><p>원본 사유 값: <code>{e.reason??'미기록'}</code></p><p>중단을 요청한 주체와 구체적인 원인은 이 기록만으로 확인할 수 없습니다. 사용자 중단 또는 프로그램 오류로 단정하지 않습니다.</p></div>}
    {e.text&&<pre className="task-text">{e.text}</pre>}{e.truncated&&<p>본문은 앞 12,000자까지 보존되었습니다.</p>}{!!e.files.length&&<ul>{e.files.map(f=><li key={f}>{f}</li>)}</ul>}
    <p className="task-note">로컬 원본에서 선별한 필드입니다. 설명을 추정해 생성하거나 원본 전체를 복사한 내용이 아닙니다.</p></section></dialog>;
}

