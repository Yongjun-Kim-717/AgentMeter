import { createHash } from 'node:crypto';

const names = ['PreModelRequest', 'PostModelRequest', 'SubagentStart', 'SubagentStop'] as const;
const ids = ['session_id', 'turn_id', 'agent_id', 'request_id', 'model_request_id', 'attempt_id'] as const;
const counters = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'reasoning_output_tokens', 'total_tokens',
  'inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens', 'totalTokens'];

export function projectHook(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Hook payload must be an object.');
  const payload = input as Record<string, unknown>;
  if (!names.includes(payload.hook_event_name as typeof names[number])) throw new Error('Unexpected hook event.');
  const result: Record<string, unknown> = {
    schemaVersion: 1, hookEventName: payload.hook_event_name,
    receivedAt: new Date().toISOString(), errorPresent: payload.error != null,
    presentIdentityFields: ids.filter(key => typeof payload[key] === 'string'),
  };
  // A stable local fingerprint supports joining sources without publishing actual session identifiers.
  for (const key of ids) {
    result[key] = typeof payload[key] === 'string' ? fingerprintId(payload[key]) : null;
  }
  if (['completed', 'failed', 'cancelled'].includes(String(payload.status))) result.status = payload.status;
  const usage = payload.token_usage;
  result.tokenUsage = usage && typeof usage === 'object' && !Array.isArray(usage)
    ? Object.fromEntries(counters.filter(key => key in usage).map(key => {
      const value = (usage as Record<string, unknown>)[key];
      return [key, typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null];
    })) : null;
  return result;
}

export function fingerprintId(value: string): string {
  return createHash('sha256').update('agentmeter-local-id-v1:').update(value).digest('hex');
}
