import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObservationRecorder } from '../packages/codex-adapter/src/observations.ts';

test('preserves token snapshots separately and replaces invalid/missing counts with null', () => {
  const recorder = new ObservationRecorder();
  const result = recorder.capture({ method: 'thread/tokenUsage/updated', params: {
    threadId: 'real-private-thread', turnId: 'real-private-turn', secret: 'sk-example',
    tokenUsage: { total: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 80, outputTokens: 20, reasoningOutputTokens: 10 },
      last: { totalTokens: -1 }, modelContextWindow: null },
  } });
  assert.equal(result.threadId, 'thread-1');
  assert.deepEqual(result.tokenUsage, {
    total: { totalTokens: 120, inputTokens: 100, cachedInputTokens: 80, outputTokens: 20, reasoningOutputTokens: 10 },
    last: { totalTokens: null, inputTokens: null, cachedInputTokens: null, outputTokens: null, reasoningOutputTokens: null },
    modelContextWindow: null,
  });
  assert.doesNotMatch(JSON.stringify(result), /private|sk-example/u);
});

test('preserves parent-child aliases but excludes prompts and tool output', () => {
  const recorder = new ObservationRecorder();
  const result = recorder.capture({ method: 'item/completed', params: { threadId: 'parent', item: {
    id: 'item', type: 'collabAgentToolCall', senderThreadId: 'parent', receiverThreadIds: ['child'],
    prompt: 'private prompt', aggregatedOutput: 'secret token', command: 'sensitive command',
  } } });
  assert.equal(result.threadId, 'thread-1');
  assert.equal(result.senderThreadId, 'thread-1');
  assert.deepEqual(result.receiverThreadIds, ['thread-2']);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|sensitive/u);
  assert.equal(recorder.alias('child', 'thread'), 'thread-2');
});

test('captures actual sub-agent activity without paths or untrusted activity text', () => {
  const recorder = new ObservationRecorder();
  const capture = (kind: string) => recorder.capture({ method: 'item/completed', params: { threadId: 'parent', item: {
    id: 'activity', type: 'subAgentActivity', agentThreadId: 'child', agentPath: '/private/path', kind,
  } } });
  assert.equal(capture('started').agentThreadId, 'thread-2');
  assert.equal(capture('started').activityKind, 'started');
  assert.equal(capture('secret').activityKind, 'unknown');
  assert.doesNotMatch(JSON.stringify(capture('secret')), /secret|private|\/path/u);
});
