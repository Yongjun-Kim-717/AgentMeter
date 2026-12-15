import { apiFetch } from './api-client.ts';
import { useState } from 'react';
import type { ProjectView, RunView, SessionPreferences } from '../../../packages/contracts/src/index.ts';
export const sessionTitle=(run:RunView)=>run.displayTitle||run.requestTitle||run.title;
export async function manage(path:string,data:object,method='PATCH') {
  const response=await apiFetch(path,{method,headers:{'Content-Type':'application/json','X-AgentMeter-Client':'1'},body:JSON.stringify(data)});
  const result=await response.json();if(!response.ok)throw new Error(result.error??'설정을 저장하지 못했습니다.');return result;
}
export function ProjectManager({projects,onChange,onSelect,onClose}:{projects:ProjectView[];onChange:()=>Promise<void>;onSelect:(id:string)=>void;onClose:()=>void}) {
  const [name,setName]=useState(''),[path,setPath]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const act=async(callback:()=>Promise<void>)=>{setBusy(true);setError('');try{await callback();await onChange();}catch(e){setError(e instanceof Error?e.message:'저장 실패');}finally{setBusy(false);}};
  return <section className="project-manager" aria-label="프로젝트 관리"><div className="management-heading"><div><h2>프로젝트 관리</h2><p>등록한 폴더의 Codex 세션을 동시에 관측합니다.</p></div><button className="secondary" onClick={onClose}>관리 닫기</button></div>
    {error&&<p className="banner error" role="alert">{error}</p>}
    <form className="project-create" onSubmit={e=>{e.preventDefault();void act(async()=>{const result=await manage('/api/projects',{name,path},'POST');setName('');setPath('');onSelect(result.project.id);});}}>
      <label>새 프로젝트 이름<input required maxLength={100} value={name} onChange={e=>setName(e.target.value)} placeholder="예: 쇼핑몰 개발"/></label>
      <label>프로젝트 폴더의 절대 경로<input required maxLength={2048} value={path} onChange={e=>setPath(e.target.value)} placeholder="C:\projects\my-project"/></label>
      <button className="secondary" disabled={busy}>프로젝트 등록</button>
    </form><p className="task-note">등록하면 이 폴더와 하위 폴더의 기존·새 세션을 이 컴퓨터에 저장합니다. 본문 저장 여부는 설치 설정을 따릅니다. 폴더 범위가 겹치면 더 구체적인 프로젝트에 배정합니다.</p>
    <div className="managed-projects">{projects.map(p=><ProjectSettings key={p.id} project={p} busy={busy} save={data=>act(async()=>{await manage(`/api/projects/${p.id}`,data);})}/>)}</div>
    <p className="task-note">수집 일시정지는 AgentMeter에만 적용됩니다. Codex 작업과 저장된 기록은 유지되고, 수집 재개 시 놓친 기록을 이어서 읽습니다.</p>
  </section>;
}
function ProjectSettings({project:p,busy,save}:{project:ProjectView;busy:boolean;save:(data:object)=>Promise<void>}) {
  const [name,setName]=useState(p.name);
  return <form className="managed-project" onSubmit={e=>{e.preventDefault();void save({name});}}><label>프로젝트 이름<input aria-label={`${p.name} 프로젝트 이름`} required maxLength={100} value={name} onChange={e=>setName(e.target.value)}/></label><div className="project-path">{p.path}<small>{p.enabled?'수집 켜짐':'수집 일시정지'}</small></div><button className="secondary" disabled={busy||name.trim()===p.name}>이름 저장</button><button type="button" className="secondary" disabled={busy} onClick={()=>void save({enabled:!p.enabled})}>{p.enabled?'수집 일시정지':'수집 재개'}</button></form>;
}
export function SessionManager({run,onChange}:{run:RunView;onChange:()=>Promise<void>}) {
  const [name,setName]=useState(run.displayTitle??''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const save=async(data:Partial<SessionPreferences>)=>{setBusy(true);setError('');try{await manage(`/api/runs/${run.id}/preferences`,data);await onChange();}catch(e){setError(e instanceof Error?e.message:'저장 실패');}finally{setBusy(false);}};
  return <section className="session-manager" aria-label="세션 관리"><div className="session-actions"><span>요청 {run.requestCount??0}개 · {run.totalTokens==null?'토큰 미확인':`${run.totalTokens.toLocaleString('ko-KR')} 보고 토큰`}</span><button className="secondary" disabled={busy} aria-pressed={!!run.pinned} onClick={()=>void save({pinned:!run.pinned})}>{run.pinned?'고정 해제':'세션 고정'}</button><button className="secondary" disabled={busy} onClick={()=>void save({archived:!run.archived})}>{run.archived?'보관 해제':'세션 보관'}</button></div>
    <details><summary>세션 이름과 관리 안내</summary><form onSubmit={e=>{e.preventDefault();void save({displayTitle:name});}}><label>표시 이름<input maxLength={160} value={name} onChange={e=>setName(e.target.value)} placeholder={run.requestTitle||run.title}/></label><button className="secondary" disabled={busy}>세션 이름 저장</button></form><p className="task-note">빈 이름을 저장하면 첫 요청 제목을 사용합니다. 고정·보관·이름은 AgentMeter에만 적용됩니다. 보관해도 수집은 계속되며 ‘보관함’에서 다시 볼 수 있습니다. 토큰은 메인·작업·검토 에이전트의 확인된 보고량 합계입니다.</p><p className="task-note">세션 식별자: {run.id.replace('desktop-','').slice(0,12)}</p></details>{error&&<p className="banner error" role="alert">{error}</p>}</section>;
}

