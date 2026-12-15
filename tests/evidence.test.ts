import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectUsageEvidence } from '../packages/codex-adapter/src/evidence.ts';

test('does not sum cumulative snapshots or combine parent and child counters', () => {
  const observation = (threadId: string, total: number, last: number) => ({ threadId, method: 'thread/tokenUsage/updated', tokenUsage: { total: { totalTokens: total }, last: { totalTokens: last } } });
  const result = inspectUsageEvidence([observation('parent', 10, 10), observation('parent', 30, 20), observation('child', 7, 7),
    { threadId: 'parent', method: 'turn/completed' }, observation('parent', 35, 5)]);
  const threads = result.threads as Record<string, { lastCumulative: number; reportsBeforeCompletion: number }>;
  assert.equal(threads.parent?.lastCumulative, 35);
  assert.equal(threads.parent?.reportsBeforeCompletion, 2);
  assert.equal(threads.child?.lastCumulative, 7);
});

test('marks unavailable values instead of converting them to zero', () => {
  const result = inspectUsageEvidence([{ threadId: 'one', method: 'thread/tokenUsage/updated', tokenUsage: null }]);
  const threads = result.threads as Record<string, { lastCumulative: number | null; unknownReports: number }>;
  assert.equal(threads.one?.lastCumulative, null);
  assert.equal(threads.one?.unknownReports, 1);
});
