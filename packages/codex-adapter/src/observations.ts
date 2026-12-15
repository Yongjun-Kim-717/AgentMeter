import type { RpcNotification } from './client.ts';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordValue : {};
const counts = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'] as const;

/** Allowlist projection: prompts, tool output, paths, account details and credentials are never persisted. */
export class ObservationRecorder {
  #ids = new Map<string, string>();
  #sequence = 0;
  #typeCounts: Record<string, number> = {};

  alias(value: unknown, type: string): string | null {
    if (typeof value !== 'string') return null;
    const key = `${type}:${value}`;
    let alias = this.#ids.get(key);
    if (!alias) {
      const count = (this.#typeCounts[type] ?? 0) + 1;
      this.#typeCounts[type] = count;
      alias = `${type}-${count}`;
      this.#ids.set(key, alias);
    }
    return alias;
  }

  capture(notification: RpcNotification): RecordValue {
    const params = record(notification.params);
    const turn = record(params.turn);
    const item = record(params.item);
    const observation: RecordValue = {
      schemaVersion: 1, sequence: ++this.#sequence, receivedAt: new Date().toISOString(),
      source: 'app-server', method: notification.method,
      threadId: this.alias(params.threadId, 'thread'),
      turnId: this.alias(params.turnId ?? turn.id, 'turn'),
    };
    if (notification.method === 'thread/tokenUsage/updated') {
      const usage = record(params.tokenUsage);
      const projectCounts = (value: unknown) => {
        const data = record(value);
        return Object.fromEntries(counts.map(key => [key,
          typeof data[key] === 'number' && Number.isSafeInteger(data[key]) && data[key] >= 0 ? data[key] : null]));
      };
      observation.tokenUsage = {
        total: projectCounts(usage.total), last: projectCounts(usage.last),
        modelContextWindow: Number.isSafeInteger(usage.modelContextWindow) ? usage.modelContextWindow : null,
      };
    }
    if (notification.method === 'turn/started' || notification.method === 'turn/completed') {
      observation.status = ['inProgress', 'completed', 'interrupted', 'failed'].includes(String(turn.status)) ? turn.status : 'unknown';
      observation.hasError = turn.error != null;
    }
    if (notification.method === 'item/started' || notification.method === 'item/completed') {
      observation.itemId = this.alias(item.id, 'item');
      const allowed = ['commandExecution', 'fileChange', 'mcpToolCall', 'collabAgentToolCall', 'subAgentActivity', 'agentMessage', 'userMessage', 'reasoning', 'plan'];
      observation.itemType = allowed.includes(String(item.type)) ? item.type : 'other';
      observation.status = ['inProgress', 'completed', 'failed', 'declined'].includes(String(item.status)) ? item.status : null;
      if (Number.isInteger(item.exitCode)) observation.exitCode = item.exitCode;
      if (item.type === 'subAgentActivity') {
        observation.agentThreadId = this.alias(item.agentThreadId, 'thread');
        observation.activityKind = ['started', 'interacted', 'interrupted', 'completed'].includes(String(item.kind)) ? item.kind : 'unknown';
      }
      if (item.type === 'collabAgentToolCall') {
        const tools = ['spawnAgent', 'sendInput', 'resumeAgent', 'wait', 'closeAgent', 'sendMessage', 'followupTask', 'interruptAgent', 'listAgents'];
        observation.collabTool = tools.includes(String(item.tool)) ? item.tool : 'unknown';
        observation.senderThreadId = this.alias(item.senderThreadId, 'thread');
        observation.receiverThreadIds = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map(id => this.alias(id, 'thread')) : [];
      }
    }
    return observation;
  }
}
