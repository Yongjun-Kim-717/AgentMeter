import { createRoot } from 'react-dom/client';
import { useEffect,useState } from 'react';
import type { MonitorStatus,ProjectView,RunView } from '../../../packages/contracts/src/index.ts';
import { ProjectManager,SessionManager,sessionTitle } from './project-manager.tsx';
import { Modal } from './modal.tsx';
import { format,statusLabel } from './usage-dashboard.tsx';
import { LiveDashboard } from './live-dashboard.tsx';
import { apiFetch } from './api-client.ts';
import { observeState } from './state-connection.ts';
import './style.css';
import './projects.css';
import './insights.css';
import './work.css';
type SessionWork={taskId:string;title:string;total:number|null;partial:boolean;active:number;agents:number;completed:number;lastActivity:string|null;lastReportAt:string|null};
type State={runs:RunView[];progress:Record<string,SessionWork|null>;cursor:number;monitor:MonitorStatus|null;projects:ProjectView[]};
const remembered=(key:string)=>{try{return localStorage.getItem(key)??'';}catch{return '';}};
async function getState(signal?:AbortSignal):Promise<State>{const r=await apiFetch('/api/state',signal?{signal}:undefined);if(!r.ok)throw new Error('로컬 서비스 연결을 확인하고 있습니다. 자동으로 다시 시도합니다.');return r.json() as Promise<State>;}
function App(){
  const [state,setState]=useState<State|null>(null),[selected,setSelected]=useState(()=>remembered('agentmeter-session')),[projectId,setProjectId]=useState(()=>remembered('agentmeter-project'));
  const [search,setSearch]=useState(''),[filter,setFilter]=useState('active'),[taskId,setTaskId]=useState(''),[panel,setPanel]=useState<'projects'|'session'|'connection'|null>(null),[error,setError]=useState(''),[connected,setConnected]=useState(false);
  const refresh=async()=>setState(await getState());
  useEffect(()=>{try{localStorage.setItem('agentmeter-project',projectId);localStorage.setItem('agentmeter-session',selected);}catch{}},[projectId,selected]);
  useEffect(()=>observeState({read:getState,open:cursor=>new EventSource(`/api/events?after=${cursor}`),state:setState,connected:setConnected,error:setError}),[]);
  const projects=state?.projects??[],project=projects.find(p=>p.id===projectId),scoped=(state?.runs??[]).filter(r=>r.mode==='observed'&&(!project||r.workspaceId===project.id));
  const runs=scoped.filter(r=>(filter==='archived'?r.archived:!r.archived)&&(filter!=='running'||r.status==='running')&&(filter!=='completed'||r.status==='completed')&&(filter!=='attention'||['interrupted','failed','needs-attention'].includes(r.status)))
    .filter(r=>!search||`${sessionTitle(r)} ${r.id}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())).sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||(b.lastSeenAt??b.createdAt).localeCompare(a.lastSeenAt??a.createdAt));
  const run=runs.find(r=>r.id===selected)??runs[0],monitor=project?.monitor??state?.monitor,healthy=connected&&monitor?.state==='watching';
  // Keep the initial/fallback selection when live activity reorders the session list.
  useEffect(()=>{if(run&&run.id!==selected)setSelected(run.id);},[run?.id,selected]);
  const selectProject=(id:string)=>{setProjectId(id);setSelected('');setTaskId('');setSearch('');setFilter('active');};
  const navigate=(id:string,task:string)=>{const next=state?.runs.find(r=>r.id===id);if(!next)return;setProjectId(next.workspaceId);setSelected(id);setTaskId(task);setSearch('');setFilter(next.archived?'archived':'active');};
  return <div className="shell calm-shell"><aside className="sidebar">
    <a className="brand" href="/" aria-label="AgentMeter 홈"><span className="mark" aria-hidden="true"><i/><i/><i/></span><span>AgentMeter<small>작업과 사용량을 한눈에</small></span></a>
    <label className="project-select">프로젝트<select aria-label="관측 프로젝트 선택" value={project?.id??''} onChange={e=>selectProject(e.target.value)}><option value="">전체 프로젝트 ({projects.length})</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}{p.enabled?'':' · 수집 일시정지'}</option>)}</select></label>
    <button disabled={monitor?.demo} className="manage-projects-button" onClick={()=>setPanel('projects')}>프로젝트 관리</button>
    <div className="session-filters"><input aria-label="세션 검색" placeholder="세션 검색" value={search} onChange={e=>setSearch(e.target.value)}/><select aria-label="세션 상태 필터" value={filter} onChange={e=>{setFilter(e.target.value);setTaskId('');}}><option value="active">전체 세션 · 보관 제외</option><option value="running">진행 중</option><option value="completed">턴 완료</option><option value="attention">중단·확인 필요</option><option value="archived">보관함</option></select></div>
    <div className="list-heading"><span>세션</span><span>{runs.length} / {scoped.length}</span></div><nav className="run-list" aria-label="Codex 세션 목록">{runs.map(r=><button key={r.id} className={`run-link ${run?.id===r.id?'selected':''}`} title={sessionTitle(r)} onClick={()=>{setSelected(r.id);setTaskId('');}}><span className="run-link-title">{r.pinned?'★ ':''}{sessionTitle(r)}</span><span className="run-link-meta">{statusLabel(r.status)}<span>{r.requestCount??0}개 요청</span></span>{!project&&<small className="session-project-label">{projects.find(p=>p.id===r.workspaceId)?.name}</small>}</button>)}{!runs.length&&<p className="sidebar-empty">해당하는 세션이 없습니다.</p>}</nav>
    <button className="connection-button" onClick={()=>setPanel('connection')}><span className={`connection-dot ${healthy?'on':''}`}/>{monitor?.demo?'예시 데이터 보기':healthy?'자동 관측 중':monitor?.state==='paused'?'수집 일시정지':'연결 상태 확인'}</button>
  </aside><main><header className="topbar"><span>{run?projects.find(p=>p.id===run.workspaceId)?.name:project?.name??'전체 프로젝트'} <span className="breadcrumb">/ 작업 진행과 사용량</span></span><span className="version">{monitor?.demo?'예시 데이터 · 내 Codex 기록과 연결되지 않음 · ':monitor?.contentMode==='metadata'?'본문 저장 꺼짐 · ':''}AgentMeter 1.2.0</span></header><div className="content calm-content">
    {error&&<p role="alert" className="banner error">{error}</p>}{!!monitor?.issues.length&&<button className="monitor-alert" onClick={()=>setPanel('connection')}>일부 기록의 확인이 필요합니다 · 상태 보기</button>}
    {!!runs.length&&<details className="session-overview"><summary>세션별 최근 작업 · {runs.length}개</summary><p className="small-note">등록 프로젝트의 최근 요청 기준 · 실제 작업 완료율은 추정하지 않습니다.</p><div className="session-overview-list">{runs.map(r=>{const w=state?.progress?.[r.id];return <button key={r.id} className={`session-overview-row ${run?.id===r.id?'selected':''}`} onClick={()=>{setSelected(r.id);setTaskId('');}}><span><strong>{sessionTitle(r)}</strong><small>{projects.find(p=>p.id===r.workspaceId)?.name} · {statusLabel(r.status)}</small></span><span>{w?.title??'요청 기록 미확인'}<small>{w?.lastActivity?.slice(0,100)??'공개 활동 미기록'}</small></span><span><strong>{format(w?.total)} 토큰{w?.partial?' · 부분합':''}</strong><small>진행 {w?.active??0} / 작업 주체 {w?.agents??0} · 턴 완료 {w?.completed??0}</small></span></button>;})}</div></details>}
    {run?<><section className="session-heading"><div><h1>{sessionTitle(run)}</h1></div><button className="secondary" onClick={()=>setPanel('session')}>세션 관리</button></section><LiveDashboard available={connected&&['watching','degraded'].includes(projects.find(p=>p.id===run.workspaceId)?.monitor?.state??'')} sameTitle={sessionTitle(run)===state?.progress?.[run.id]?.title} demo={!!monitor?.demo} key={run.id} run={run} current={state?.progress?.[run.id]??null} taskId={taskId} onTask={setTaskId} onNavigate={navigate}/></>:<section className="welcome"><h1>살펴볼 세션을 선택하세요.</h1><p>프로젝트를 등록하면 기존 Codex 작업이 자동으로 연결됩니다. 검색과 보관함도 확인하세요.</p><button className="secondary" onClick={()=>setPanel('projects')}>프로젝트 관리 열기</button></section>}
  </div></main>
    {panel==='projects'&&<Modal title="프로젝트 관리" onClose={()=>setPanel(null)}><ProjectManager projects={projects} onChange={refresh} onSelect={selectProject} onClose={()=>setPanel(null)}/></Modal>}
    {panel==='session'&&run&&<Modal title="세션 관리·전체 기록" onClose={()=>setPanel(null)}><SessionManager key={run.id} run={run} onChange={refresh}/><h3>세션 전체의 관측 주체</h3><p className="task-note">아래는 모든 요청의 누적 합계로, 메인 화면에서 선택한 요청의 사용량과 범위가 다릅니다.</p><div className="session-agent-table"><table><thead><tr><th>구분</th><th>마지막 상태</th><th>누적 보고 토큰</th></tr></thead><tbody>{run.agents.map(a=><tr key={a.id}><td>{a.kind==='review'?'내부 검토':a.parentId?'작업 에이전트':'메인'} · {a.id.slice(0,8)}</td><td>{statusLabel(a.status)}</td><td>{format(a.reportedTokens)}</td></tr>)}</tbody></table></div><details><summary>기록 품질 안내</summary>{run.alerts.map(a=><p key={a}>{a}</p>)}</details></Modal>}
    {panel==='connection'&&<Modal title="관측 범위와 연결 상태" onClose={()=>setPanel(null)}>{monitor?.demo?<p>예시 데이터만 표시합니다. 실제 작업을 보려면 설치 후 npm.cmd start로 실행하세요.</p>:<p>작업은 Codex 앱에서 실행하고, 이 프로그램은 등록한 폴더의 로컬 기록을 읽습니다. 새 세션 탐색은 5초, 기록 확인은 1초 간격이며 원본 저장 지연이 더해질 수 있습니다.</p>}{projects.map(p=><section className="connection-project" key={p.id}><h3>{p.name}</h3><p>{p.path}</p><p>{p.enabled?p.monitor.state==='watching'?'관측 중':'연결 확인 필요':'수집 일시정지'}</p>{p.monitor.issues.map(i=><p key={i}>{i}</p>)}</section>)}<details><summary>이전 독립 실행기 검증 기록</summary>{state?.runs.filter(r=>r.mode!=='observed').map(r=><p key={r.id}>{r.title} · {statusLabel(r.status)} · {format(r.totalTokens)} 토큰</p>)}</details></Modal>}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
