import type { AgentView, Row, RunInfo, RunView, StoredEvent, TimelineEntry } from '../../contracts/src/index.ts';
import { buildTasks } from './task-trace.ts';
const n = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
/** A latest cumulative snapshot per agent, never a sum of repeated snapshots. */
export function projectObserved(info: RunInfo, input: StoredEvent[]): RunView {
  const agents = new Map<string, AgentView>(), timeline: TimelineEntry[] = [], trend: { at: string; tokens: number }[] = [];
  const uncertain = new Set<string>(); let reports = 0;
  // Separate files may be discovered in any order; chronology defines the merged view.
  const events = input.slice().sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq);
  for (const event of events) {
    const p = event.payload, id = p.threadId;
    if (p.method === 'agentmeter/context') continue;
    if (typeof id !== 'string') continue;
    let a = agents.get(id);
    if (!a) {
      a = { id, parentId: null, fingerprint: id, canSteer: false, status: 'unknown', turnId: null, reportedTokens: null,
        cumulativeTokens: null, inputTokens: null, outputTokens: null, cachedTokens: null, reasoningTokens: null,
        knownRequests: 0, unknownRequests: 0, conflicts: 0, lastTool: null, errors: 0 };
      agents.set(id, a);
    }
    a.lastSeenAt = event.at;
    if (p.method === 'agentmeter/thread') {
      a.parentId = typeof p.parentThreadId === 'string' ? p.parentThreadId : null;
      a.kind = p.agentKind === 'review' ? 'review' : a.parentId ? 'worker' : 'main';
      if (p.uncertainBaseline) uncertain.add(id);
    }
    if (p.method === 'turn/started') { a.status = 'running'; a.turnId = typeof p.turnId === 'string' ? p.turnId : null; }
    if (p.method === 'turn/completed' && (!a.turnId || a.turnId === p.turnId)) a.status = p.status === 'interrupted' ? 'interrupted' : 'completed';
    if (p.method === 'agentmeter/observed-usage') {
      reports++;
      const u = p.usage as Row;
      if (p.uncertain || (a.reportedTokens !== null && n(u.total_tokens) !== null && Number(u.total_tokens) < a.reportedTokens)) uncertain.add(id);
      a.cumulativeTokens = n(p.cumulativeTokens);
      a.reportedTokens = uncertain.has(id) ? null : n(u.total_tokens);
      a.inputTokens = uncertain.has(id) ? null : n(u.input_tokens); a.outputTokens = uncertain.has(id) ? null : n(u.output_tokens);
      a.cachedTokens = uncertain.has(id) ? null : n(u.cached_input_tokens); a.reasoningTokens = uncertain.has(id) ? null : n(u.reasoning_output_tokens);
      const total = [...agents.values()].reduce((sum, value) => sum + (value.reportedTokens ?? 0), 0);
      if (trend.at(-1)?.tokens !== total) trend.push({ at: event.at, tokens: total });
    }
    if (p.method === 'item/completed') {
      if (['commandExecution', 'fileChange', 'mcpToolCall', 'collabAgentToolCall', 'webSearch'].includes(String(p.itemType))) a.lastTool = String(p.itemType);
      if (p.status === 'failed' || typeof p.exitCode === 'number' && p.exitCode !== 0) a.errors++;
    }
    if (p.method !== 'agentmeter/thread') timeline.push({ sequence: event.seq, at: event.at, agentId: id,
      kind: String(p.itemType ?? p.method), status: p.method === 'turn/started' ? 'running' : typeof p.status === 'string' ? p.status : null });
  }
  const list = [...agents.values()].sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId));
  const root = list.find(a => !a.parentId);
  const tasks=buildTasks(input).tasks;
  const latestTask=tasks[0]?.summary;
  const status = latestTask?.status ?? (list.some(a => a.kind !== 'review' && a.status === 'running') ? 'running' : root?.status === 'interrupted' ? 'interrupted' : root?.status === 'completed' ? 'completed' : 'starting');
  const known = list.filter(a => a.reportedTokens !== null);
  const total = known.length ? known.reduce((sum, a) => sum + a.reportedTokens!, 0) : null;
  const alerts = ['Codex 로컬 기록 기준입니다. 토큰은 사용량 보고가 저장될 때 갱신되며, 상태는 마지막 기록을 뜻합니다.'];
  if (list.some(a => a.kind === 'review')) alerts.push('승인 검토 에이전트는 Codex 내부 검토 작업입니다. 직접 위임한 작업 에이전트와 구분합니다.');
  if (known.length < list.length) alerts.push(`사용량 미확인 에이전트 ${list.length - known.length}개 · 확인된 부분합만 표시합니다.`);
  if (uncertain.size) alerts.push('상속 기준값 또는 누적값 변경이 불명확한 에이전트는 합계에서 제외했습니다.');
  return { ...info, requestTitle:tasks.at(-1)?.summary.title??info.title, requestCount:tasks.length, status, cursor: input.at(-1)?.seq ?? 0, agents: list, totalTokens: total,
    knownRequests: 0, unknownRequests: 0, conflicts: 0, unmatchedActors: 0, errors: list.reduce((sum, a) => sum + a.errors, 0),
    hookCoverage: false, alerts, timeline: timeline.slice(-250), interventions: [], trend: trend.slice(-200),
    usageReports: reports, ...(events.at(-1) ? { lastSeenAt: events.at(-1)!.at } : {}) };
}
