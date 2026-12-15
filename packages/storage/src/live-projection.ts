import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AgentView, RunInfo, RunView, StoredEvent, TaskAgent, TaskSummary, TraceEvent, WorkProgress } from '../../contracts/src/index.ts';
import { usageFields } from '../../core/src/usage-deltas.ts';
import type { UsageCounters } from '../../core/src/usage-deltas.ts';
import { projectObserved } from '../../core/src/project-observed.ts';
import { renderWorkProgress } from '../../core/src/work-progress.ts';

const str=(v:unknown):string|null=>typeof v==='string'?v:null;
const number=(v:unknown):number|null=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:null;
const sum=(values:(number|null)[])=>{const known=values.filter((n):n is number=>n!==null);return known.length?known.reduce((a,b)=>a+b,0):null;};
const newer=(a:TraceEvent|null,b:TraceEvent)=>!a||a.at<b.at||a.at===b.at&&a.sequence<b.sequence;
interface AgentState {view:AgentView;prior:UsageCounters|null;uncertain:boolean;deltaUncertain:boolean;meta:boolean;lastAt:string}
interface TaskActor {label?:string;agent:TaskAgent;turns:Record<string,string>;direct:TraceEvent|null;assignment:TraceEvent|null;activity:TraceEvent|null;lastReportAt:string|null}
interface Projection {version:2;cursor:number;root:string|null}
const emptyActor=(id:string,kind:TaskAgent['kind']):TaskActor=>({agent:{id,kind,status:'unknown',tokens:null,reports:0,unknownReports:0},turns:{},direct:null,assignment:null,activity:null,lastReportAt:null});
function trace(e:StoredEvent,taskId:string):TraceEvent {
  const p=e.payload,s=(p.source??{}) as Record<string,unknown>;
  return {sequence:e.seq,at:e.at,agentId:String(p.threadId),turnId:str(p.turnId),taskId,kind:String(p.kind),status:str(p.status),text:str(p.text),truncated:p.truncated===true,
    tool:str(p.tool),files:Array.isArray(p.files)?p.files.filter((x):x is string=>typeof x==='string'):[],receivers:Array.isArray(p.receivers)?p.receivers.filter((x):x is string=>typeof x==='string'):[],
    operation:str(p.operation),reason:str(p.reason),durationMs:number(p.durationMs),exitCode:typeof p.exitCode==='number'?p.exitCode:null,
    source:{fileId:String(s.fileId??''),ordinal:number(s.ordinal),offset:number(s.offset)??0,eventType:String(s.eventType??'unknown')}};
}

/** Transactional materialized views. Normal appends never read the raw event archive. */
export class LiveProjection {
  #db:DatabaseSync; #statements=new Map<string,StatementSync>();
  stats={appliedEvents:0,rebuilds:0,replayedEvents:0};
  constructor(db:DatabaseSync){this.#db=db;db.exec(`
    CREATE TABLE IF NOT EXISTS live_projection(run_id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS live_agents(run_id TEXT NOT NULL,agent_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(run_id,agent_id));
    CREATE TABLE IF NOT EXISTS live_tasks(run_id TEXT NOT NULL,task_id TEXT NOT NULL,at TEXT NOT NULL,summary TEXT NOT NULL,progress TEXT,PRIMARY KEY(run_id,task_id));
    CREATE INDEX IF NOT EXISTS live_tasks_recent ON live_tasks(run_id,at DESC);
    CREATE TABLE IF NOT EXISTS live_task_agents(run_id TEXT NOT NULL,task_id TEXT NOT NULL,agent_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(run_id,task_id,agent_id));
    CREATE INDEX IF NOT EXISTS live_task_actor ON live_task_agents(run_id,agent_id);
    CREATE TABLE IF NOT EXISTS live_turns(run_id TEXT NOT NULL,turn_id TEXT NOT NULL,root_id TEXT,parent_id TEXT,PRIMARY KEY(run_id,turn_id));
    CREATE TABLE IF NOT EXISTS live_usage(run_id TEXT NOT NULL,event_key TEXT NOT NULL,agent_id TEXT NOT NULL,at TEXT NOT NULL,tokens INTEGER,task_id TEXT,PRIMARY KEY(run_id,event_key));
    CREATE INDEX IF NOT EXISTS live_usage_window ON live_usage(run_id,task_id,at,agent_id);
    CREATE TABLE IF NOT EXISTS live_pending(run_id TEXT NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(run_id,seq));
    CREATE TABLE IF NOT EXISTS live_activity(run_id TEXT,task_id TEXT,agent_id TEXT,at TEXT,seq INTEGER,kind TEXT,tool TEXT,status TEXT,exit_code INTEGER,PRIMARY KEY(run_id,seq));
    CREATE INDEX IF NOT EXISTS live_activity_window ON live_activity(run_id,task_id,at,seq);
    CREATE TABLE IF NOT EXISTS live_pending_base(run_id TEXT NOT NULL,event_key TEXT NOT NULL,PRIMARY KEY(run_id,event_key));
  `);}
  #q(sql:string){let query=this.#statements.get(sql);if(!query){query=this.#db.prepare(sql);this.#statements.set(sql,query);}return query;}
  #projection(id:string):Projection|null {const row=this.#q('SELECT data FROM live_projection WHERE run_id=?').get(id);return row?JSON.parse(String(row.data)):null;}
  current(id:string,cursor:number){const p=this.#projection(id);return p?.version===2&&p.cursor===cursor;}
  rebuild(info:RunInfo,events:StoredEvent[]):RunView {
    this.stats.rebuilds++;this.stats.replayedEvents+=events.length;
    for(const table of ['live_projection','live_agents','live_tasks','live_task_agents','live_turns','live_usage','live_activity','live_pending','live_pending_base'])this.#q(`DELETE FROM ${table} WHERE run_id=?`).run(info.id);
    return this.apply(info,projectObserved(info,[]),events,()=>events,true);
  }
  apply(info:RunInfo,previous:RunView,added:StoredEvent[],archive:()=>StoredEvent[],rebuilding=false):RunView {
    const id=info.id,existing=this.#projection(id);
    if(!rebuilding&&!existing&&previous.cursor)return this.rebuild(info,archive());
    const projection:Projection=existing??{version:2,cursor:0,root:null};
    let bindingsChanged=false;
    const sorted=[...added].sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq);
    const agents=new Map<string,AgentState>(),actors=new Map<string,TaskActor>(),tasks=new Map<string,TaskSummary>(),touched=new Set<string>();
    const agent=(key:string)=>{
      let a=agents.get(key);if(a)return a;
      const row=this.#q('SELECT data FROM live_agents WHERE run_id=? AND agent_id=?').get(id,key);
      a=row?JSON.parse(String(row.data)):{view:{id:key,parentId:null,fingerprint:key,canSteer:false,status:'unknown',turnId:null,reportedTokens:null,cumulativeTokens:null,inputTokens:null,outputTokens:null,cachedTokens:null,reasoningTokens:null,knownRequests:0,unknownRequests:0,conflicts:0,lastTool:null,errors:0},prior:null,uncertain:false,deltaUncertain:false,meta:false,lastAt:''};
      agents.set(key,a!);return a!;
    };
    const task=(key:string)=>{let t=tasks.get(key);if(t)return t;const row=this.#q('SELECT summary FROM live_tasks WHERE run_id=? AND task_id=?').get(id,key);if(row){t=JSON.parse(String(row.summary)) as TaskSummary;tasks.set(key,t);}return t;};
    const actor=(taskId:string,key:string)=>{
      const mapKey=taskId+'\0'+key;let a=actors.get(mapKey);if(a)return a;
      const row=this.#q('SELECT data FROM live_task_agents WHERE run_id=? AND task_id=? AND agent_id=?').get(id,taskId,key);
      a=row?JSON.parse(String(row.data)):emptyActor(key,agent(key).view.kind??'worker');actors.set(mapKey,a!);touched.add(taskId);return a!;
    };
    // Ordering is checked per actor, not globally: separate files naturally interleave.
    if(!rebuilding)for(const e of sorted){const key=str(e.payload.threadId);if(key&&agent(key).lastAt>e.at)return this.rebuild(info,archive());}
    for(const e of sorted)if(e.payload.method==='agentmeter/thread'){
      const p=e.payload,key=str(p.threadId);if(!key)continue;const a=agent(key);
      if(!rebuilding&&a.prior&&(p.uncertainBaseline&&!a.deltaUncertain||!a.meta))return this.rebuild(info,archive());
      a.meta=true;a.view.parentId=str(p.parentThreadId);a.view.kind=p.agentKind==='review'?'review':a.view.parentId?'worker':'main';
      if(p.uncertainBaseline){a.uncertain=true;a.deltaUncertain=true;}
      if(a.view.kind==='main'){if(projection.root&&projection.root!==key&&!rebuilding)return this.rebuild(info,archive());if(!projection.root)bindingsChanged=true;projection.root??=key;}
      for(const row of this.#q('SELECT task_id,data FROM live_task_agents WHERE run_id=? AND agent_id=?').all(id,key)){
        const t=String(row.task_id),value=JSON.parse(String(row.data)) as TaskActor;value.agent.kind=a.view.kind;actors.set(t+'\0'+key,value);touched.add(t);
      }
    }
    for(const e of sorted){const p=e.payload,turn=str(p.turnId);
      if(p.method!=='agentmeter/context'||p.threadId!==projection.root||!turn||!['start','prompt'].includes(String(p.kind))||task(turn))continue;
      const t:TaskSummary={id:turn,title:'사용자 요청 기록 미확인',at:e.at,status:'starting',mainTokens:null,workerTokens:null,reviewTokens:null,workers:0,reviews:0};tasks.set(turn,t);touched.add(turn);
      this.#q('INSERT INTO live_tasks(run_id,task_id,at,summary) VALUES(?,?,?,?)').run(id,turn,e.at,JSON.stringify(t));
      bindingsChanged=true;
    }
    for(const e of sorted){const p=e.payload,turn=str(p.turnId);if(p.method!=='agentmeter/context'||!turn)continue;
      const root=str(p.rootTurnId),parent=str(p.parentTurnId),old=this.#q('SELECT root_id,parent_id FROM live_turns WHERE run_id=? AND turn_id=?').get(id,turn);
      if(root&&task(root)){
        if(old?.root_id!==root)bindingsChanged=true;
        if(old?.root_id&&old.root_id!==root&&!rebuilding)return this.rebuild(info,archive());
        if(old?.root_id!==root||old?.parent_id!==parent)this.#q('INSERT INTO live_turns VALUES(?,?,?,?) ON CONFLICT(run_id,turn_id) DO UPDATE SET root_id=excluded.root_id,parent_id=excluded.parent_id').run(id,turn,root,parent);
      }else if(parent&&!old?.root_id&&old?.parent_id!==parent){bindingsChanged=true;this.#q('INSERT INTO live_turns VALUES(?,?,NULL,?) ON CONFLICT(run_id,turn_id) DO UPDATE SET parent_id=excluded.parent_id').run(id,turn,parent);}
    }
    if(bindingsChanged||rebuilding)for(let pass=0;pass<4;pass++)this.#q(`UPDATE live_turns AS child SET root_id=(SELECT parent.root_id FROM live_turns parent WHERE parent.run_id=child.run_id AND parent.turn_id=child.parent_id) WHERE child.run_id=? AND child.root_id IS NULL AND child.parent_id IS NOT NULL`).run(id);
    const taskFor=(e:StoredEvent)=>{const p=e.payload,turn=str(p.turnId);const candidate=p.threadId===projection.root?turn:str(p.rootTurnId)??(turn?str(this.#q('SELECT root_id FROM live_turns WHERE run_id=? AND turn_id=?').get(id,turn)?.root_id):null);return candidate&&task(candidate)?candidate:null;};
    if(!rebuilding&&bindingsChanged){
      for(const row of this.#q('SELECT events.seq,events.at,events.payload FROM live_pending JOIN events ON events.seq=live_pending.seq WHERE live_pending.run_id=?').all(id)){
        if(taskFor({seq:Number(row.seq),at:String(row.at),payload:JSON.parse(String(row.payload)),source:'rollout',key:''}))return this.rebuild(info,archive());
      }
    }
    let reports=previous.usageReports??0,lastSeen=previous.lastSeenAt??'';
    // Numeric deltas are computed before companion contexts, including when a batch arrived reversed.
    for(const e of sorted){const p=e.payload,key=str(p.threadId);if(!key)continue;const a=agent(key),v=a.view;
      a.lastAt=a.lastAt>e.at?a.lastAt:e.at;lastSeen=lastSeen>e.at?lastSeen:e.at;
      if(p.method==='agentmeter/context')continue;
      v.lastSeenAt=e.at;
      if(p.method==='turn/started'){v.status='running';v.turnId=str(p.turnId);}
      if(p.method==='turn/completed'&&(!v.turnId||v.turnId===p.turnId))v.status=p.status==='interrupted'?'interrupted':'completed';
      if(p.method==='agentmeter/observed-usage'){
        if(!rebuilding&&this.#q('SELECT 1 FROM live_pending_base WHERE run_id=? AND event_key=?').get(id,e.key))return this.rebuild(info,archive());
        reports++;const u=(p.usage??{}) as Record<string,unknown>,current=Object.fromEntries(usageFields.map(f=>[f,number(u[f])])) as UsageCounters;
        if(p.uncertain||current.total_tokens===null||a.prior?.total_tokens!=null&&current.total_tokens!==null&&current.total_tokens<a.prior.total_tokens)a.deltaUncertain=true;
        const delta=a.deltaUncertain||current.total_tokens===null||a.prior?.total_tokens===null?null:current.total_tokens-(a.prior?.total_tokens??0);
        a.prior=current;
        if(p.uncertain||v.reportedTokens!==null&&number(u.total_tokens)!==null&&Number(u.total_tokens)<v.reportedTokens)a.uncertain=true;
        v.cumulativeTokens=number(p.cumulativeTokens);v.reportedTokens=a.uncertain?null:number(u.total_tokens);
        v.inputTokens=a.uncertain?null:number(u.input_tokens);v.outputTokens=a.uncertain?null:number(u.output_tokens);v.cachedTokens=a.uncertain?null:number(u.cached_input_tokens);v.reasoningTokens=a.uncertain?null:number(u.reasoning_output_tokens);
        this.#q('INSERT INTO live_usage VALUES(?,?,?,?,?,NULL)').run(id,e.key,key,e.at,delta);
      }
      if(p.method==='item/completed'){
        if(['commandExecution','fileChange','mcpToolCall','collabAgentToolCall','webSearch'].includes(String(p.itemType)))v.lastTool=String(p.itemType);
        if(p.status==='failed'||typeof p.exitCode==='number'&&p.exitCode!==0)v.errors++;
      }
    }
    for(const e of sorted){const p=e.payload,key=str(p.threadId);if(p.method!=='agentmeter/context'||!key)continue;
      const taskId=taskFor(e);if(!taskId){this.#q('INSERT OR IGNORE INTO live_pending VALUES(?,?)').run(id,e.seq);continue;}
      const t=task(taskId)!,a=actor(taskId,key),event=trace(e,taskId),turn=str(p.turnId);
      if(['tool','progress','result','plan','delegation','agent-activity'].includes(event.kind)){
        this.#q('INSERT INTO live_activity VALUES(?,?,?,?,?,?,?,?,?)').run(id,taskId,key,e.at,e.seq,event.kind,event.tool,event.status,event.exitCode);
      }
      if(['start','finish','interruption'].includes(event.kind)){
        if(turn)a.turns[turn]=event.kind==='start'?'running':event.kind==='interruption'?'interrupted':'completed';
        a.agent.status=Object.values(a.turns).includes('running')?'running':event.kind==='interruption'?'interrupted':'completed';
      }
      if(event.kind==='usage'){
        a.lastReportAt=!a.lastReportAt||a.lastReportAt<e.at?e.at:a.lastReportAt;
        const base=String(p.baseKey),usage=this.#q('SELECT tokens FROM live_usage WHERE run_id=? AND event_key=?').get(id,base);
        const delta=usage?.tokens==null?null:Number(usage.tokens);a.agent.reports++;
        if(delta===null)a.agent.unknownReports++;else a.agent.tokens=(a.agent.tokens??0)+delta;
        if(usage)this.#q('UPDATE live_usage SET task_id=? WHERE run_id=? AND event_key=?').run(taskId,id,base);
        else {this.#q('INSERT INTO live_usage VALUES(?,?,?,?,NULL,?)').run(id,base,key,e.at,taskId);this.#q('INSERT OR IGNORE INTO live_pending_base VALUES(?,?)').run(id,base);}
      }
      if(event.kind==='prompt'&&event.text){if(newer(a.direct,event))a.direct=event;
        if(key===projection.root&&t.title==='사용자 요청 기록 미확인'){const text=event.text.includes('# My request:')?event.text.split('# My request:').at(-1)!:event.text;t.title=text.trim().replace(/\s+/gu,' ').slice(0,110);}}
      if(['delegation','agent-activity'].includes(event.kind))for(const target of event.receivers){const receiver=actor(taskId,target);if(event.kind==='agent-activity'&&event.text)receiver.label=event.text;if(event.kind==='delegation'&&event.text&&newer(receiver.assignment,event))receiver.assignment=event;}
      if(['progress','result','tool','plan','delegation','agent-activity'].includes(event.kind)&&newer(a.activity,event))a.activity=event;
    }
    for(const [key,a] of agents)this.#q('INSERT INTO live_agents VALUES(?,?,?) ON CONFLICT(run_id,agent_id) DO UPDATE SET data=excluded.data').run(id,key,JSON.stringify(a));
    for(const [key,a] of actors){const [taskId,agentId]=key.split('\0');this.#q('INSERT INTO live_task_agents VALUES(?,?,?,?) ON CONFLICT(run_id,task_id,agent_id) DO UPDATE SET data=excluded.data').run(id,taskId!,agentId!,JSON.stringify(a));}
    for(const taskId of touched){const t=task(taskId)!;const list=this.#actors(id,taskId),main=list.find(a=>a.agent.id===projection.root)?.agent,workers=list.filter(a=>a.agent.kind==='worker');
      t.status=main?.status==='interrupted'?'interrupted':main?.status==='running'||workers.some(a=>a.agent.status==='running')?'running':workers.some(a=>a.agent.status==='interrupted')?'needs-attention':main?.status==='completed'?'completed':'starting';
      t.mainTokens=sum(list.filter(a=>a.agent.kind==='main').map(a=>a.agent.tokens));t.workerTokens=sum(workers.map(a=>a.agent.tokens));t.reviewTokens=sum(list.filter(a=>a.agent.kind==='review').map(a=>a.agent.tokens));t.workers=workers.length;t.reviews=list.filter(a=>a.agent.kind==='review').length;
      const work=list.filter(a=>a.agent.kind!=='review'),last=work.map(a=>a.activity).filter((e):e is TraceEvent=>!!e).sort((a,b)=>b.at.localeCompare(a.at)||b.sequence-a.sequence)[0]??null;
      const latest=work.map(a=>a.lastReportAt).filter((s):s is string=>!!s).sort().at(-1)??null;
      const progress={taskId,title:t.title,total:sum(work.map(a=>a.agent.tokens)),partial:work.some(a=>a.agent.tokens===null||a.agent.unknownReports>0),active:work.filter(a=>a.agent.status==='running').length,agents:work.length,completed:work.filter(a=>a.agent.status==='completed').length,lastActivity:last?.text??last?.tool??null,lastReportAt:latest};
      this.#q('UPDATE live_tasks SET summary=?,progress=? WHERE run_id=? AND task_id=?').run(JSON.stringify(t),JSON.stringify(progress),id,taskId);
    }
    const latest=this.task(id),first=this.#q('SELECT summary FROM live_tasks WHERE run_id=? ORDER BY at ASC,rowid ASC LIMIT 1').get(id);
    // Placeholder delegation receivers belong to task summaries, not observed process totals.
    const states=this.#q('SELECT data FROM live_agents WHERE run_id=? ORDER BY rowid').all(id).map(r=>JSON.parse(String(r.data)) as AgentState).filter(a=>a.view.lastSeenAt);
    const views=states.map(a=>a.view).sort((a,b)=>Number(!!a.parentId)-Number(!!b.parentId)),root=views.find(a=>!a.parentId),known=views.filter(a=>a.reportedTokens!==null);
    const alerts=['Codex 로컬 기록 기준입니다. 토큰은 사용량 보고가 저장될 때 갱신되며, 상태는 마지막 기록을 뜻합니다.'];
    if(views.some(a=>a.kind==='review'))alerts.push('승인 검토 에이전트는 Codex 내부 검토 작업입니다. 직접 위임한 작업 에이전트와 구분합니다.');
    if(known.length<views.length)alerts.push(`사용량 미확인 에이전트 ${views.length-known.length}개 · 확인된 부분합만 표시합니다.`);
    if(states.some(a=>a.uncertain))alerts.push('상속 기준값 또는 누적값 변경이 불명확한 에이전트는 합계에서 제외했습니다.');
    projection.cursor=added.reduce((n,e)=>Math.max(n,e.seq),previous.cursor);this.#q('INSERT INTO live_projection VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET data=excluded.data').run(id,JSON.stringify(projection));
    this.stats.appliedEvents+=added.length;
    return {...info,requestTitle:first?(JSON.parse(String(first.summary)) as TaskSummary).title:info.title,requestCount:Number(this.#q('SELECT COUNT(*) AS n FROM live_tasks WHERE run_id=?').get(id)!.n),
      status:latest?.status??(views.some(a=>a.kind!=='review'&&a.status==='running')?'running':root?.status==='interrupted'?'interrupted':root?.status==='completed'?'completed':'starting'),cursor:projection.cursor,agents:views,totalTokens:sum(views.map(a=>a.reportedTokens)),knownRequests:0,unknownRequests:0,conflicts:0,unmatchedActors:0,errors:views.reduce((s,a)=>s+a.errors,0),hookCoverage:false,alerts,timeline:[],trend:[],interventions:[],usageReports:reports,...(lastSeen?{lastSeenAt:lastSeen}:{})};
  }
  #actors(run:string,task:string):TaskActor[]{return this.#q('SELECT data FROM live_task_agents WHERE run_id=? AND task_id=? ORDER BY rowid').all(run,task).map(r=>JSON.parse(String(r.data)));}
  task(run:string,task?:string):TaskSummary|null {const row=task?this.#q('SELECT summary FROM live_tasks WHERE run_id=? AND task_id=?').get(run,task):this.#q('SELECT summary FROM live_tasks WHERE run_id=? ORDER BY at DESC,rowid ASC LIMIT 1').get(run);return row?JSON.parse(String(row.summary)):null;}
  progress(run:string):Record<string,unknown>|null {const row=this.#q('SELECT progress FROM live_tasks WHERE run_id=? ORDER BY at DESC,rowid ASC LIMIT 1').get(run);return row?.progress?JSON.parse(String(row.progress)):null;}
  work(run:string,taskId:string|undefined,budget:(task:string)=>number|null,now=new Date()):WorkProgress|null {
    const task=this.task(run,taskId);if(!task)return null;
    const list=this.#actors(run,task.id).filter(a=>a.agent.kind!=='review');
    const start=now.getTime()-300000,previous=start-300000;
    const points=this.#q(`SELECT u.agent_id,u.at,u.tokens FROM live_usage u JOIN live_task_agents a ON a.run_id=u.run_id AND a.task_id=u.task_id AND a.agent_id=u.agent_id WHERE u.run_id=? AND u.task_id=? AND u.at>? AND u.at<=? AND json_extract(a.data,'$.agent.kind')!='review' ORDER BY u.at,u.rowid`).all(run,task.id,new Date(previous).toISOString(),now.toISOString()).map(r=>({agentId:String(r.agent_id),time:Date.parse(String(r.at)),at:String(r.at),tokens:r.tokens===null?null:Number(r.tokens)}));
    const last=list.map(a=>a.lastReportAt).filter((s):s is string=>!!s).sort().at(-1)??null;
    const agents=list.map(a=>{const assignment=a.direct??a.assignment;return {...a.agent,role:assignment?.text?.replace(/\s+/gu,' ').slice(0,220)??(a.agent.kind==='main'?task.title:a.label?'기록된 이름 · '+a.label+' (지시 본문 미확인)':'담당 지시 미기록'),roleEvidence:assignment,activity:a.activity,share:null,recentTokens:null};});
    const activities=this.#q('SELECT * FROM live_activity WHERE run_id=? AND task_id=? AND at>? AND at<=? ORDER BY at,seq')
      .all(run,task.id,new Date(previous).toISOString(),now.toISOString())
      .map(r=>({agentId:String(r.agent_id),at:String(r.at),kind:String(r.kind),tool:str(r.tool),status:str(r.status),exitCode:r.exit_code===null?null:Number(r.exit_code)}));
    return renderWorkProgress(task,agents,points,last,budget(task.id),now,activities);
  }
}
