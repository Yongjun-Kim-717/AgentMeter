import { createHash } from 'node:crypto';
import { resolve, relative, isAbsolute } from 'node:path';
import type { EventInput, Row } from '../../contracts/src/index.ts';
import { contextEvent } from './rollout-context.ts';
export const record = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
export const fingerprint = (v: string) => createHash('sha256').update(v).digest('hex');
const count = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const timestamp = (v: unknown): string | null => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const counters = ['total_tokens', 'input_tokens', 'output_tokens', 'cached_input_tokens', 'reasoning_output_tokens'] as const;
export interface RolloutMeta {
  id: string; parent: string | null; cwd: string; at: string; kind: 'main' | 'worker' | 'review';
  boundary: number; uncertainBaseline: boolean;
}
export interface RolloutState extends Row { baseline: Row; turn: string | null }
export const initialRolloutState = (): RolloutState => ({ baseline: {}, turn: null });
export function metadata(value: unknown): RolloutMeta | null {
  const row = record(value), p = record(row.payload);
  // Both identifiers occur in local Desktop sessions verified against the app's project/chat list.
  if (row.type !== 'session_meta' || !['Codex Desktop', 'codex_work_desktop'].includes(String(p.originator)) || typeof p.id !== 'string' || typeof p.cwd !== 'string') return null;
  const at = timestamp(p.timestamp ?? row.timestamp); if (!at) return null;
  const subagent = record(record(p.source).subagent);
  const parent = typeof p.parent_thread_id === 'string' ? p.parent_thread_id : null;
  return { id: p.id, parent, cwd: p.cwd, at, kind: subagent.other === 'guardian' ? 'review' : parent ? 'worker' : 'main',
    boundary: count(p.subagent_history_start_ordinal) ?? count(p.forked_from_ordinal_exclusive) ?? 0,
    uncertainBaseline: !!(p.history_base || p.forked_from_id) && p.subagent_history_start_ordinal == null && p.forked_from_ordinal_exclusive == null };
}
export function belongsToWorkspace(cwd: string, workspace: string): boolean {
  const canonical = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  const r = relative(canonical(workspace), canonical(cwd));
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}
export function metaEvent(meta: RolloutMeta, fileKey: string): EventInput {
  return { key: `${fileKey}:meta`, source: 'rollout', at: meta.at, payload: { method: 'agentmeter/thread',
    threadId: fingerprint(meta.id), fingerprint: fingerprint(meta.id), parentThreadId: meta.parent ? fingerprint(meta.parent) : null,
    canAcceptDirectInput: false, agentKind: meta.kind, uncertainBaseline: meta.uncertainBaseline } };
}
/** Numeric ledger plus explicitly selected user-visible task context; never raw reasoning or tool output. */
export function projectRolloutRow(value: unknown, meta: RolloutMeta, state: RolloutState, fileKey: string, offset: number): EventInput[] {
  const row = record(value), p = record(row.payload), at = timestamp(row.timestamp);
  if (!at || row.type !== 'event_msg') return [];
  const total = record(record(p.info).total_token_usage);
  const ordinal = count(row.ordinal);
  if ((ordinal !== null && ordinal < meta.boundary) || at < meta.at) {
    if (p.type === 'token_count') state.baseline = Object.fromEntries(counters.map(k => [k, count(total[k])]));
    return [];
  }
  if (typeof p.thread_id === 'string' && p.thread_id !== meta.id) return [];
  const threadId = fingerprint(meta.id);
  const turn = typeof p.turn_id === 'string' ? fingerprint(p.turn_id) : state.turn;
  let payload: Row | null = null;
  if (p.type === 'task_started') { state.turn = turn; payload = { method: 'turn/started', threadId, turnId: turn }; }
  if (p.type === 'task_complete' || p.type === 'turn_aborted') payload = { method: 'turn/completed', threadId, turnId: turn, status: p.type === 'task_complete' ? 'completed' : 'interrupted' };
  if (p.type === 'token_count' && count(total.total_tokens) !== null) {
    const usage: Row = {};
    let uncertain = meta.uncertainBaseline;
    for (const k of counters) {
      const current = count(total[k]), baseline = count(state.baseline[k]) ?? 0;
      if (current !== null && current < baseline) uncertain = true;
      usage[k] = current === null || uncertain ? null : current - baseline;
    }
    if (uncertain) for (const k of counters) usage[k] = null;
    payload = { method: 'agentmeter/observed-usage', threadId, turnId: turn, usage, cumulativeTokens: count(total.total_tokens), uncertain };
  }
  if (p.type === 'item_completed') {
    const item = record(p.item);
    const types: Record<string, string> = { CommandExecution: 'commandExecution', FileChange: 'fileChange', McpToolCall: 'mcpToolCall', CollabAgentToolCall: 'collabAgentToolCall', AgentMessage: 'agentMessage', Reasoning: 'reasoning', UserMessage: 'userMessage', SubAgentActivity: 'subAgentActivity', WebSearch: 'webSearch' };
    const itemType = types[String(item.type)];
    if (itemType) payload = { method: 'item/completed', threadId, turnId: turn, itemType,
      status: ['completed', 'failed', 'declined', 'in_progress'].includes(String(item.status)) ? item.status : 'completed',
      ...(typeof item.exit_code === 'number' && Number.isSafeInteger(item.exit_code) ? { exitCode: item.exit_code } : {}) };
  }
  const key = `${fileKey}:${ordinal ?? offset}:${String(p.type)}`;
  const context = contextEvent(row, meta, state, fileKey, offset, key, at);
  return [...(payload ? [{ key, source: 'rollout' as const, at, payload }] : []), ...(context ? [context] : [])];
}
