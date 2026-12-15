import type { Row, RunStatus, StoredEvent, TaskAgent, TaskSummary, TaskTrace, TraceEvent } from '../../contracts/src/index.ts';
import { usageDeltas } from './usage-deltas.ts';
const obj = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
const str = (v: unknown): string | null => typeof v === 'string' ? v : null;
const num = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
type Role = TaskAgent['kind'];
interface Task { summary: TaskSummary; events: TraceEvent[]; agents: Map<string, TaskAgent>; activeTurns: Map<string, Map<string, string>> }
export function buildTasks(input: StoredEvent[]) {
  const metadata = new Map<string, { kind: Role; parent: string | null }>();
  for (const e of input) if (e.payload.method === 'agentmeter/thread' && typeof e.payload.threadId === 'string') metadata.set(e.payload.threadId, {
    kind: e.payload.agentKind === 'review' ? 'review' : e.payload.parentThreadId ? 'worker' : 'main', parent: str(e.payload.parentThreadId) });
  const root = [...metadata].find(([, m]) => m.kind === 'main')?.[0];
  const contexts = input.filter(e => e.payload.method === 'agentmeter/context').sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq);
  const tasks = new Map<string, Task>();
  for (const e of contexts) {
    const p = e.payload, turn = str(p.turnId);
    if (p.threadId !== root || !turn || !['start','prompt'].includes(String(p.kind))) continue;
    if (!tasks.has(turn)) tasks.set(turn, { summary: { id: turn, title: '사용자 요청 기록 미확인', at: e.at, status: 'starting', mainTokens: null, workerTokens: null, reviewTokens: null, workers: 0, reviews: 0 }, events: [], agents: new Map(), activeTurns: new Map() });
  }
  const rootByTurn = new Map<string, string>();
  for (const e of contexts) if (e.payload.turnId && e.payload.rootTurnId && tasks.has(String(e.payload.rootTurnId))) rootByTurn.set(String(e.payload.turnId), String(e.payload.rootTurnId));
  // A parent-turn reference is accepted only if it resolves to an explicit known root.
  for (let pass=0; pass<4; pass++) for (const e of contexts) {
    const p=e.payload;
    if (p.turnId && p.parentTurnId && !rootByTurn.has(String(p.turnId)) && rootByTurn.has(String(p.parentTurnId))) rootByTurn.set(String(p.turnId),rootByTurn.get(String(p.parentTurnId))!);
  }
  const deltas = usageDeltas(input);
  let unmappedEvents = 0;
  for (const e of contexts) {
    const p=e.payload, agentId=str(p.threadId), turnId=str(p.turnId);
    if (!agentId) continue;
    const candidate = str(p.rootTurnId) ?? (turnId ? rootByTurn.get(turnId) ?? null : null);
    const taskId = agentId===root ? turnId : candidate;
    const task=taskId ? tasks.get(taskId) : undefined;
    const role=metadata.get(agentId)?.kind ?? 'worker';
    const delta=deltas.get(String(p.baseKey))?.total_tokens??null;
    if (!task) { unmappedEvents++; continue; }
    let a=task.agents.get(agentId);
    if (!a) { a={id:agentId,kind:role,status:'unknown',tokens:null,reports:0,unknownReports:0}; task.agents.set(agentId,a); }
    if (p.kind==='start' || p.kind==='finish' || p.kind==='interruption') {
      const turns=task.activeTurns.get(agentId) ?? new Map<string,string>();
      if (turnId) turns.set(turnId,p.kind==='start'?'running':p.kind==='interruption'?'interrupted':'completed');
      task.activeTurns.set(agentId,turns);
      a.status=[...turns.values()].includes('running')?'running':p.kind==='interruption'?'interrupted':'completed';
    }
    if (p.kind==='usage') { a.reports++; if (delta!==null) a.tokens=(a.tokens??0)+delta; else a.unknownReports++; }
    if (['delegation','agent-activity'].includes(String(p.kind)) && Array.isArray(p.receivers)) {
      for (const receiver of p.receivers) if (typeof receiver==='string' && !task.agents.has(receiver)) task.agents.set(receiver,
        {id:receiver,kind:metadata.get(receiver)?.kind??'worker',status:'unknown',tokens:null,reports:0,unknownReports:0});
    }
    const source=obj(p.source);
    const event: TraceEvent={sequence:e.seq,at:e.at,agentId,turnId,taskId:task.summary.id,kind:String(p.kind),status:str(p.status),
      text:str(p.text),truncated:p.truncated===true,tool:str(p.tool),files:Array.isArray(p.files)?p.files.filter((v):v is string=>typeof v==='string'):[],
      receivers:Array.isArray(p.receivers)?p.receivers.filter((v):v is string=>typeof v==='string'):[],operation:str(p.operation),reason:str(p.reason),durationMs:num(p.durationMs),
      exitCode:typeof p.exitCode==='number'?p.exitCode:null,source:{fileId:String(source.fileId??''),ordinal:num(source.ordinal),offset:num(source.offset)??0,eventType:String(source.eventType??'unknown')}};
    task.events.push(event);
    if (agentId===root && p.kind==='prompt' && event.text && task.summary.title==='사용자 요청 기록 미확인') {
      const title=event.text.includes('# My request:')?event.text.split('# My request:').at(-1)!:event.text;
      task.summary.title=title.trim().replace(/\s+/gu,' ').slice(0,110);
    }
  }
  for (const task of tasks.values()) {
    const list=[...task.agents.values()], main=list.find(a=>a.id===root), workers=list.filter(a=>a.kind==='worker');
    const status:RunStatus=main?.status==='interrupted'?'interrupted':main?.status==='running'||workers.some(a=>a.status==='running')?'running':workers.some(a=>a.status==='interrupted')?'needs-attention':main?.status==='completed'?'completed':'starting';
    const sum=(kind:Role):number|null=>{const known=list.filter(a=>a.kind===kind&&a.tokens!==null);return known.length?known.reduce((s,a)=>s+a.tokens!,0):null;};
    Object.assign(task.summary,{status,mainTokens:sum('main'),workerTokens:sum('worker'),reviewTokens:sum('review'),workers:workers.length,reviews:list.filter(a=>a.kind==='review').length});
  }
  return { tasks:[...tasks.values()].sort((a,b)=>b.summary.at.localeCompare(a.summary.at)), root, unmappedEvents, deltas };
}
export function taskTrace(input: StoredEvent[], options: { taskId?: string; before?: number; agentId?: string; reviews?: boolean; limit?: number } = {}): TaskTrace {
  const built=buildTasks(input), task=options.taskId?built.tasks.find(t=>t.summary.id===options.taskId):built.tasks[0];
  if (options.taskId && !task) throw new Error('Task not found');
  if (!task) return {tasks:[],task:null,agents:[],prompts:[],plans:[],messages:[],delegations:[],interruptions:[],events:[],nextBefore:null,totalEvents:0,unmappedEvents:built.unmappedEvents};
  const agents=[...task.agents.values()];
  const userFacing=(e:TraceEvent)=>task.agents.get(e.agentId)?.kind!=='review';
  const filtered=task.events.filter(e=>(!options.agentId||e.agentId===options.agentId)&&(options.reviews||userFacing(e)))
    .sort((a,b)=>b.at.localeCompare(a.at)||b.sequence-a.sequence);
  const start=options.before?filtered.findIndex(e=>e.sequence===options.before)+1:0;
  if (options.before && start===0) throw new Error('History cursor not found');
  const limit=Math.max(1,Math.min(100,options.limit??40)), page=filtered.slice(start,start+limit);
  return { tasks:built.tasks.map(t=>t.summary),task:task.summary,agents,
    prompts:task.events.filter(e=>e.kind==='prompt'&&e.agentId===built.root),plans:task.events.filter(e=>e.kind==='plan'&&userFacing(e)),
    messages:task.events.filter(e=>['progress','result'].includes(e.kind)&&userFacing(e)).slice(-30),
    delegations:task.events.filter(e=>(['delegation','agent-activity'].includes(e.kind)||e.kind==='prompt'&&task.agents.get(e.agentId)?.kind==='worker')&&userFacing(e))
      .map(e=>e.kind==='prompt'?{...e,kind:'assignment',operation:'에이전트가 받은 지시',receivers:[e.agentId]}:e),
    interruptions:task.events.filter(e=>e.kind==='interruption'),events:page,
    nextBefore:start+page.length<filtered.length?page.at(-1)!.sequence:null,totalEvents:filtered.length,unmappedEvents:built.unmappedEvents };
}
