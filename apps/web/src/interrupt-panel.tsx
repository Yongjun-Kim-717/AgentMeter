import { apiFetch } from './api-client.ts';
import { useState } from 'react';
import type { InterruptState, InterruptTarget } from '../../../packages/contracts/src/index.ts';

const label = (s: string) => ({requested:'중단 요청 전송',acknowledged:'요청 접수',interrupted:'실제 중단 확인',unconfirmed:'중단 미확인',unknown:'결과 불명',rejected:'요청 거절','finished-before-confirmation':'종료됐으나 중단 미확인'}[s] ?? s);
export function InterruptPanel({runId,taskId}:{runId:string;taskId:string}) {
  const [state,setState]=useState<InterruptState|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[selected,setSelected]=useState<InterruptTarget|null>(null);
  const url=`/api/runs/${encodeURIComponent(runId)}/tasks/${taskId}/interrupt`;
  async function check(){
    setBusy(true);setSelected(null);setMessage('');
    try{const r=await apiFetch(url);if(!r.ok)throw new Error('실행 서버 연결 상태를 확인할 수 없습니다.');setState(await r.json());}
    catch(e){setState(null);setMessage(e instanceof Error?e.message:'연결 확인 실패');}finally{setBusy(false);}
  }
  async function stop(){
    if(!selected||busy)return;
    setBusy(true);setMessage('중단 결과를 확인하고 있습니다.');
    try{
      const r=await apiFetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-AgentMeter-Client':'1','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({agentId:selected.agentId,turnId:selected.turnId})});
      const result=await r.json();setMessage(result.message??result.error??'중단 결과를 확인할 수 없습니다.');
      const refreshed=await apiFetch(url);if(refreshed.ok)setState(await refreshed.json());else setState(null);
    }catch{setState(null);setMessage('응답을 받지 못했습니다. 실제 중단 여부는 활동 기록에서 확인하세요. 자동 재전송하지 않습니다.');}
    finally{setSelected(null);setBusy(false);}
  }
  return <details className="request-card interrupt-panel"><summary>실험적 작업 중단 · 별도 서버 연결 필요</summary>
    <p className="small-note">실행 서버에서 확인된 에이전트의 현재 턴만 중단합니다. 자식 전체의 연쇄 중단이나 이미 수행한 파일 변경의 취소를 뜻하지 않습니다.</p>
    <button className="secondary" disabled={busy} onClick={()=>void check()}>{busy?'확인 중…':'실행 서버 연결 확인'}</button>
    {state&&<><p>{state.message}</p>{state.targets.map(t=><button className="secondary" key={`${t.agentId}:${t.turnId}`} disabled={busy} onClick={()=>setSelected(t)}>{t.kind==='main'?'메인':'작업 에이전트'} {t.agentId.slice(0,8)} 중단…</button>)}</>}
    {selected&&<div className="banner"><p>{selected.kind==='main'?'메인':'작업 에이전트'} {selected.agentId.slice(0,8)}의 턴 {selected.turnId.slice(0,8)}을 중단할까요?</p><button disabled={busy} onClick={()=>void stop()}>이 턴 중단</button> <button className="secondary" disabled={busy} onClick={()=>setSelected(null)}>취소</button></div>}
    {message&&<p role="status">{message}</p>}
    {!!state?.history.length&&<details><summary>AgentMeter 중단 요청 기록</summary><ul>{state.history.map((h,i)=><li key={i}>{new Date(String(h.at)).toLocaleTimeString('ko-KR')} · {String(h.threadId).slice(0,8)} · {label(String(h.status))}</li>)}</ul><p className="small-note">‘요청 접수’는 중단 완료가 아닙니다. 원본의 턴 중단 기록은 ‘활동·중단 근거’에서 별도로 확인합니다.</p></details>}
  </details>;
}
