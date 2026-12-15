import { useEffect,useState } from 'react';
import type { RunView } from '../../../packages/contracts/src/index.ts';
import { WorkBoard } from './work-board.tsx';
import { UsageDashboard,statusLabel } from './usage-dashboard.tsx';
import { TaskExplorer } from './task-explorer.tsx';
import { Modal } from './modal.tsx';

/** Live work never fetches account history. Archive analysis starts only after an explicit click. */
export function LiveDashboard({available,sameTitle,demo,run,current,taskId,onTask,onNavigate}: {available:boolean;sameTitle:boolean;demo:boolean;run:RunView;current:{taskId:string;title:string}|null;taskId:string;onTask:(id:string)=>void;onNavigate:(run:string,task:string)=>void}){
  const [panel,setPanel]=useState<'trace'|'analysis'|null>(taskId?'analysis':null),[revision,setRevision]=useState(run.cursor),[capturedTask,setCapturedTask]=useState(current?.taskId??'');
  useEffect(()=>{if(taskId&&panel===null){setPanel('analysis');setRevision(run.cursor);}},[taskId]);
  const open=(value:'trace'|'analysis')=>{setCapturedTask(current?.taskId??'');setRevision(run.cursor);setPanel(value);};
  return <section className="usage-home" aria-label="실시간 요청 관측">
    {current?<><div className="current-request"><span className={`status ${run.status}`}>{statusLabel(run.status)}</span>{!sameTitle&&<h2 title={current.title}>{current.title}</h2>}{demo&&<p>예시 작업 · 시간과 사용량은 고정됩니다.</p>}</div>
      <WorkBoard available={available} live={!demo} key={current.taskId} runId={run.id} taskId={current.taskId} cursor={run.cursor} onHistory={()=>open('trace')}/>
    </>:<p className="empty-table">요청 시작 기록을 기다리고 있습니다.</p>}
    <p className="scope-line">메인·작업 에이전트의 관측 사용량입니다. 과거 사용량·비교는 상세 화면을 열 때 계산합니다.</p>
    <div className="detail-entry"><button className="secondary" disabled={!current} onClick={()=>open('trace')}>현재 요청·작업 분담 기록</button><button className="secondary" onClick={()=>open('analysis')}>과거 요청·사용량 비교</button></div>
    {panel&&<Modal title={panel==='trace'?'현재 요청 상세':'과거 이력·사용량 분석'} onClose={()=>{setPanel(null);onTask('');}}>
      <p className="task-note">상세 자료는 조회 시점 기준입니다. 새 기록을 포함하려면 다시 조회하세요.</p>
      <button className="secondary" onClick={()=>setRevision(v=>Math.max(v+1,run.cursor))}>최신 기록으로 다시 조회</button>
      {panel==='trace'?<TaskExplorer runId={run.id} cursor={revision} initialTaskId={capturedTask}/>:<UsageDashboard run={run} cursor={revision} taskId={taskId} onTask={onTask} onNavigate={onNavigate}/>}
    </Modal>}
  </section>;
}
