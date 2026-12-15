import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectHook, fingerprintId } from '../packages/codex-adapter/src/hook-record.ts';

test('hook projection excludes prompts, error text, and identifiers from stored telemetry', () => {
  const record = projectHook({ hook_event_name: 'PostModelRequest', session_id: 'actual-session', turn_id: 'actual-turn',
    token_usage: { input_tokens: 20, output_tokens: 3, cached_input_tokens: 10, total_tokens: 23, secret: 'private' },
    status: 'failed', error: 'secret token', prompt: 'private prompt', cwd: 'private path' });
  assert.equal(record.session_id, fingerprintId('actual-session'));
  assert.equal(record.errorPresent, true);
  assert.equal(record.request_id, null);
  assert.deepEqual(record.tokenUsage, { input_tokens: 20, output_tokens: 3, cached_input_tokens: 10, total_tokens: 23 });
  assert.doesNotMatch(JSON.stringify(record), /actual-session|actual-turn|private|secret token/u);
});
test('null usage stays unknown and unsupported hook payloads are rejected', () => {
  assert.equal(projectHook({ hook_event_name: 'PostModelRequest', token_usage: null }).tokenUsage, null);
  assert.throws(() => projectHook({ hook_event_name: 'UserPromptSubmit', prompt: 'sensitive' }));
});
