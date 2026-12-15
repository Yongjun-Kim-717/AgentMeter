export type Row = Record<string, unknown>;
export interface UsageSignal { id: string; title: string; evidence: string; caution: string; failure?: { agentId:string; label:string; count:number; laterSuccess:boolean; lastFailureAt:string; successAt:string|null } }
export interface WorkAgent extends TaskAgent { role: string; roleEvidence: TraceEvent | null; activity: TraceEvent | null; share: number | null; recentTokens: number | null }
export interface ActivityBucket {
  from:string; to:string; agentId:string; tokens:number|null; reports:number; unknown:number;
  activities:number; failures:number; labels:string[];
}
export interface WorkProgress {
  buckets:ActivityBucket[];
  task: TaskSummary; agents: WorkAgent[]; total: number | null; partial: boolean; reviewTokens: number | null; reviews: number;
  active: number; completed: number; lastActivity: TraceEvent | null; lastReportAt: string | null;
  budget: number | null; budgetPercent: number | null; signals: UsageSignal[];
  recent: { from: string; to: string; tokens: number | null; previousTokens: number | null; reports: number; previousReports: number; unknownReports: number };
  trend: { at: string; tokens: number | null; reports: number; unknownReports: number }[];
}
export interface InterruptTarget { agentId: string; turnId: string; kind: 'main' | 'worker' }
export interface InterruptState { available: boolean; message: string; targets: InterruptTarget[]; history: Row[] }
export type RunMode = 'live' | 'recording' | 'observed';
export type RunStatus = 'starting' | 'running' | 'completed' | 'interrupted' | 'failed' | 'disconnected' | 'needs-attention';
export interface RunInfo { id: string; mode: RunMode; title: string; workspaceId: string; createdAt: string; threshold: number }
export interface AgentView {
  kind?: 'main' | 'worker' | 'review'; lastSeenAt?: string;
  id: string; parentId: string | null; fingerprint: string | null; canSteer: boolean;
  status: string; turnId: string | null; reportedTokens: number | null; cumulativeTokens: number | null;
  inputTokens: number | null; outputTokens: number | null; cachedTokens: number | null; reasoningTokens: number | null;
  knownRequests: number; unknownRequests: number; conflicts: number; lastTool: string | null; errors: number;
}
export interface TimelineEntry { sequence: number; at: string; agentId: string | null; kind: string; status: string | null; operation?: string }
export interface RunView extends RunInfo {
  displayTitle?: string; pinned?: boolean; archived?: boolean; requestTitle?: string; requestCount?: number;
  usageReports?: number; lastSeenAt?: string;
  status: RunStatus; cursor: number; agents: AgentView[]; totalTokens: number | null; knownRequests: number;
  unknownRequests: number; conflicts: number; unmatchedActors: number; errors: number;
  hookCoverage: boolean; alerts: string[]; timeline: TimelineEntry[]; interventions: Row[];
  trend: { at: string; tokens: number }[];
}
export interface StoredEvent { seq: number; key: string; source: string; at: string; payload: Row }
export interface EventInput { key: string; source: 'app-server' | 'hook' | 'service' | 'rollout'; at: string; payload: Row }
export interface MonitorStatus { demo?:boolean; contentMode?:'metadata'|'masked'; state: 'scanning' | 'watching' | 'degraded' | 'unavailable' | 'paused'; workspace: string; sessions: number; lastScanAt: string | null; lastEventAt: string | null; issues: string[]; intervalMs: number }
export interface ObservedProject { id: string; name: string; path: string; enabled: boolean; createdAt: string }
export interface ProjectView extends ObservedProject { monitor: MonitorStatus }
export interface SessionPreferences { displayTitle: string; pinned: boolean; archived: boolean }
export interface TraceEvent {
  sequence: number; at: string; agentId: string; turnId: string | null; taskId: string | null;
  kind: string; status: string | null; text: string | null; truncated: boolean;
  tool: string | null; files: string[]; receivers: string[]; operation: string | null;
  source: { fileId: string; ordinal: number | null; offset: number; eventType: string };
  reason: string | null; durationMs: number | null; exitCode: number | null;
}
export interface TaskAgent { id: string; kind: 'main' | 'worker' | 'review'; status: string; tokens: number | null; reports: number; unknownReports:number }
export interface TaskSummary { id: string; title: string; at: string; status: RunStatus; mainTokens: number | null; workerTokens: number | null; reviewTokens: number | null; workers: number; reviews: number }
export interface TaskTrace {
  tasks: TaskSummary[]; task: TaskSummary | null; agents: TaskAgent[];
  prompts: TraceEvent[]; plans: TraceEvent[]; messages: TraceEvent[]; delegations: TraceEvent[]; interruptions: TraceEvent[];
  events: TraceEvent[]; nextBefore: number | null; totalEvents: number; unmappedEvents: number;
}
export interface PendingApproval { id: string; runId: string; agentId: string; command: string; reason: string; expiresAt: string }
export interface WorkspaceOption { id: string; name: string; path: string }
export type TaskCategory = 'planning' | 'implementation' | 'debugging' | 'review' | 'research' | 'other';
export type UsagePeriod = 'today' | '7d' | '30d';
export interface UsageTask {
  id:string;runId:string;projectId:string;title:string;at:string;status:RunStatus;
  category:TaskCategory;categorySource:'automatic'|'manual';tokens:number|null;periodTokens:number|null;completeUsage:boolean;
}
export interface UsageShare { id:string;name:string;tokens:number;percent:number|null }
export interface UsageReport {
  period:UsagePeriod;from:string;to:string;includeReviews:boolean;total:number|null;projects:UsageShare[];sessions:UsageShare[];
  coverage:{projects:number;sessions:number;unknownReports:number;unattributedTokens:number;oldestReport:string|null};
  tasks:UsageTask[];selected:UsageTask|null;
  share:{overall:number|null;project:number|null;session:number|null};
  comparison:{count:number;median:number|null;q1:number|null;q3:number|null;ratio:number|null;percentile:number|null;reason:string|null;provisional:boolean;peers:UsageTask[];from:string};
  breakdown:{main:number|null;worker:number|null;review:number|null;input:number|null;output:number|null;cached:number|null;prompts:number;reports:number;spikes:{at:string;tokens:number}[]};
}
