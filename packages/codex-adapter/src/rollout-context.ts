import type { EventInput, Row } from '../../contracts/src/index.ts';
import { fingerprint, record } from './rollout.ts';
import type { RolloutMeta, RolloutState } from './rollout.ts';
const id = (v: unknown): string | null => typeof v === 'string' && v.length > 0 ? fingerprint(v) : null;
const integer = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const enumText = (v: unknown): string | null => typeof v === 'string' && /^[\w./:-]{1,160}$/u.test(v) ? v : null;
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter(v => ['text', 'Text', 'input_text', 'output_text'].includes(String(record(v).type)))
    .map(v => typeof record(v).text === 'string' ? String(record(v).text) : '').join('\n');
}
/** Versioned companion events enrich history without changing the existing token ledger. */
export function contextEvent(row: Row, meta: RolloutMeta, state: RolloutState, fileKey: string, offset: number, baseKey: string, at: string): EventInput | null {
  const p = record(row.payload), item = record(p.item), attribution = record(p.turn_attribution);
  const turnId = id(p.turn_id) ?? state.turn;
  if (p.type === 'task_started') {
    state.rootTurn = id(p.root_turn_id) ?? id(attribution.root_turn_id) ?? (meta.kind === 'main' ? turnId : null);
    state.parentTurn = id(attribution.parent_turn_id);
  }
  const rootTurnId = id(p.root_turn_id) ?? (meta.kind === 'main' ? turnId : turnId === state.turn && typeof state.rootTurn === 'string' ? state.rootTurn : null);
  let kind: string;
  let content = '', tool: string | null = null, operation: string | null = null, receivers: string[] = [], files: string[] = [];
  let status: string | null = null;
  if (p.type === 'task_started') { kind = 'start'; status = 'running'; }
  else if (p.type === 'task_complete') { kind = 'finish'; status = 'completed'; }
  else if (p.type === 'turn_aborted') { kind = 'interruption'; status = 'interrupted'; }
  else if (p.type === 'token_count' && integer(record(record(p.info).total_token_usage).total_tokens) !== null) kind = 'usage';
  else if (p.type === 'item_completed') {
    if (item.type === 'UserMessage') { kind = 'prompt'; if (meta.kind !== 'review') content = text(item.content); }
    else if (item.type === 'AgentMessage') {
      // Only messages intended for the user. Reasoning items and unknown message phases are excluded.
      if (!['commentary', 'final_answer', 'final'].includes(String(item.phase))) return null;
      kind = item.phase === 'commentary' ? 'progress' : 'result';
      if (meta.kind !== 'review') content = text(item.content ?? item.text);
    } else if (item.type === 'Plan') { kind = 'plan'; if (meta.kind !== 'review') content = text(item.text ?? item.content); }
    else if (item.type === 'CollabAgentToolCall') {
      kind = 'delegation'; operation = enumText(item.tool);
      const targets = item.receiver_thread_ids ?? item.receiverThreadIds;
      receivers = Array.isArray(targets) ? targets.slice(0, 50).flatMap(v => { const h = id(v); return h ? [h] : []; }) : [];
      if (meta.kind !== 'review') content = text(item.prompt);
    } else if (item.type === 'SubAgentActivity') {
      kind = 'agent-activity'; operation = enumText(item.kind);
      // Only use a public child path, never encrypted instructions or a tool payload.
      const path=enumText(item.agent_path);
      if(meta.kind!=='review'&&path?.startsWith('/root/'))content=path.split('/').at(-1)??'';
      const target = id(item.agent_thread_id ?? item.agentThreadId); receivers = target ? [target] : [];
    } else if (['CommandExecution', 'FileChange', 'McpToolCall', 'DynamicToolCall', 'WebSearch'].includes(String(item.type))) {
      kind = 'tool';
      tool = item.type === 'McpToolCall' ? [enumText(item.server), enumText(item.tool)].filter(Boolean).join('/') : enumText(item.type);
      if (item.type === 'FileChange') {
        const changes = item.changes;
        files = (Array.isArray(changes) ? changes.map(c => record(c).path) : Object.keys(record(changes)))
          .filter((v): v is string => typeof v === 'string').slice(0, 20).map(v => v.slice(0, 500));
      }
    } else return null;
    status = ['completed', 'failed', 'declined', 'in_progress'].includes(String(item.status)) ? String(item.status) : null;
  } else return null;
  const clipped = content.slice(0, 12000);
  return { key: `${baseKey}:context:v1`, source: 'rollout', at, payload: {
    method: 'agentmeter/context', baseKey, threadId: fingerprint(meta.id), turnId, rootTurnId,
    parentTurnId: typeof state.parentTurn === 'string' ? state.parentTurn : null,
    trigger: enumText(attribution.turn_trigger), kind, status, text: clipped || null, truncated: content.length > clipped.length,
    tool, files, receivers, operation, reason: p.type === 'turn_aborted' ? enumText(p.reason) : null,
    durationMs: integer(p.duration_ms), exitCode: typeof item.exit_code === 'number' && Number.isSafeInteger(item.exit_code) ? item.exit_code : null,
    source: { fileId: fileKey, ordinal: integer(row.ordinal), offset, eventType: String(p.type) },
  } };
}
