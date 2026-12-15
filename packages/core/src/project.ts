import { buildRequestLedger } from '../../codex-adapter/src/request-ledger.ts';
import { projectObserved } from './project-observed.ts';
import type { AgentView, Row, RunInfo, RunStatus, RunView, StoredEvent, TimelineEntry } from '../../contracts/src/index.ts';
const record = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const number = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Rebuildable read model. Hook requests and App Server snapshots remain separate. */
export function projectRun(info: RunInfo, events: StoredEvent[]): RunView {
  if (info.mode === 'observed') return projectObserved(info, events);
  const agents = new Map<string, AgentView>();
  const get = (id: string): AgentView => {
    let agent = agents.get(id);
    if (!agent) {
      agent = { id, parentId: null, fingerprint: null, canSteer: false, status: 'unknown', turnId: null,
        reportedTokens: null, cumulativeTokens: null, inputTokens: null, outputTokens: null, cachedTokens: null,
        reasoningTokens: null, knownRequests: 0, unknownRequests: 0, conflicts: 0, lastTool: null, errors: 0 };
      agents.set(id, agent);
    }
    return agent;
  };
  let status: RunStatus = 'starting';
  let hookCoverage = false;
  const timeline: TimelineEntry[] = [], interventions: Row[] = [];
  for (const event of events) {
    const p = event.payload;
    if (p.method === 'agentmeter/run-status' && ['starting', 'running', 'completed', 'interrupted', 'failed', 'disconnected'].includes(String(p.status))) status = p.status as RunStatus;
    if (p.method === 'agentmeter/hook-coverage') hookCoverage = p.available === true;
    const id = typeof p.threadId === 'string' ? p.threadId : null;
    if (id) {
      const agent = get(id);
      if (p.method === 'agentmeter/thread') {
        agent.fingerprint = typeof p.fingerprint === 'string' ? p.fingerprint : null;
        agent.parentId = typeof p.parentThreadId === 'string' ? p.parentThreadId : null;
        agent.canSteer = p.canAcceptDirectInput === true;
      }
      if (p.method === 'turn/started') { agent.status = 'running'; agent.turnId = typeof p.turnId === 'string' ? p.turnId : null; }
      if (agent.status === 'unknown' && typeof p.turnId === 'string' && ['item/started', 'thread/tokenUsage/updated'].includes(String(p.method))) { agent.status = 'running'; agent.turnId = p.turnId; }
      if (p.method === 'turn/completed') {
        agent.status = String(p.status); agent.turnId = typeof p.turnId === 'string' ? p.turnId : agent.turnId;
      }
      if (p.method === 'thread/tokenUsage/updated') agent.cumulativeTokens = number(record(record(p.tokenUsage).total).totalTokens);
      if (p.method === 'item/started' || p.method === 'item/completed') {
        if (['commandExecution', 'fileChange', 'mcpToolCall', 'collabAgentToolCall'].includes(String(p.itemType))) agent.lastTool = String(p.itemType);
        if (p.method === 'item/completed' && (p.status === 'failed' || (typeof p.exitCode === 'number' && p.exitCode !== 0))) agent.errors++;
      }
    }
    if (p.method === 'agentmeter/control') interventions.push({ ...p, at: event.at, sequence: event.seq });
    const method = String(p.method ?? p.hookEventName ?? 'event');
    if (['turn/started', 'turn/completed', 'item/completed', 'thread/tokenUsage/updated', 'agentmeter/control', 'agentmeter/run-status', 'agentmeter/approval', 'agentmeter/issue'].includes(method)) {
      timeline.push({ sequence: event.seq, at: event.at, agentId: id, kind: String(p.itemType ?? method),
        status: typeof p.status === 'string' ? p.status : null, ...(typeof p.operation === 'string' ? { operation: p.operation } : {}) });
    }
  }
  const ledger = buildRequestLedger(events.filter(e => e.source === 'hook').map(e => e.payload));
  hookCoverage ||= events.some(e => e.source === 'hook' && e.payload.hookEventName === 'PreModelRequest')
    && events.some(e => e.source === 'hook' && e.payload.hookEventName === 'PostModelRequest');
  let total = 0, known = 0, unknown = 0, conflicts = 0;
  const matched = new Set<string>();
  for (const agent of agents.values()) {
    const summary = agent.fingerprint ? ledger.actors[agent.fingerprint] : undefined;
    if (!summary) continue;
    matched.add(agent.fingerprint!);
    agent.knownRequests = summary.knownRequests; agent.unknownRequests = summary.unknownRequests; agent.conflicts = summary.conflicts;
    agent.reportedTokens = summary.knownRequests > 0 ? summary.knownTotals.total_tokens : null;
    agent.inputTokens = summary.missingCounters.input_tokens === summary.requests ? null : summary.knownTotals.input_tokens;
    agent.outputTokens = summary.missingCounters.output_tokens === summary.requests ? null : summary.knownTotals.output_tokens;
    agent.cachedTokens = summary.missingCounters.cached_input_tokens === summary.requests ? null : summary.knownTotals.cached_input_tokens;
    agent.reasoningTokens = summary.missingCounters.reasoning_output_tokens === summary.requests ? null : summary.knownTotals.reasoning_output_tokens;
    total += agent.reportedTokens ?? 0; known += agent.knownRequests; unknown += agent.unknownRequests; conflicts += agent.conflicts;
  }
  const unmatchedActors = Object.keys(ledger.actors).filter(key => !matched.has(key)).length;
  const requestKey = (session: unknown, agent: unknown, turn: unknown, request: unknown) => JSON.stringify([session, agent ?? null, turn, request]);
  const knownUsage = new Map(ledger.requests.filter(r => !r.conflict && r.usage.total_tokens !== null && matched.has(r.agent ?? r.session))
    .map(r => [requestKey(r.session, r.agent, r.turn, r.request), r.usage.total_tokens!]));
  const counted = new Set<string>(); const trend: { at: string; tokens: number }[] = []; let trendTotal = 0;
  for (const event of events.filter(e => e.source === 'hook' && e.payload.hookEventName === 'PostModelRequest').sort((a, b) => a.at.localeCompare(b.at))) {
    const p = event.payload, key = requestKey(p.session_id, p.agent_id, p.turn_id, p.request_id);
    if (!knownUsage.has(key) || counted.has(key)) continue;
    counted.add(key); trendTotal += knownUsage.get(key)!; trend.push({ at: event.at, tokens: trendTotal });
  }
  const errors = [...agents.values()].reduce((sum, agent) => sum + agent.errors, 0);
  const alerts: string[] = [];
  if (!hookCoverage) alerts.push('모델 요청 훅 미확인 · 누적 보고만 보조 표시합니다.');
  if (unknown) alerts.push(`사용량 미확인 요청 ${unknown}개 · 확인된 부분합만 표시합니다.`);
  if (conflicts) alerts.push(`서로 다른 보고가 충돌한 요청 ${conflicts}개`);
  if (unmatchedActors || ledger.unkeyedEvents) alerts.push(`미귀속 실행 ${unmatchedActors}개 / 식별자 없는 이벤트 ${ledger.unkeyedEvents}개`);
  if (known && total >= info.threshold) alerts.push(`설정한 알림 기준 ${info.threshold.toLocaleString('ko-KR')}토큰에 도달했습니다. 자동 중단하지 않습니다.`);
  if (errors >= 2) alerts.push(`도구 오류 ${errors}회 · 타임라인에서 확인하세요.`);
  if (status === 'disconnected') alerts.push('서비스 연결이 종료됐습니다. 실행 종료 여부는 미확인입니다. 명령은 자동 재실행되지 않습니다.');
  return { ...info, status, cursor: events.at(-1)?.seq ?? 0, agents: [...agents.values()],
    totalTokens: known ? total : null, knownRequests: known, unknownRequests: unknown, conflicts,
    unmatchedActors, errors, hookCoverage, alerts, trend, timeline: timeline.slice(-250), interventions: interventions.slice(-100) };
}
