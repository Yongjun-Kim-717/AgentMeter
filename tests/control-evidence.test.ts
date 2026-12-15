import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessControls } from '../packages/codex-adapter/src/control-evidence.ts';
const threads = [{ threadId: 'p', parentThreadId: null, canAcceptDirectInput: true },
  { threadId: 'c', parentThreadId: 'p', canAcceptDirectInput: false }];
const rows: Record<string, unknown>[] = ['p', 'c'].flatMap(threadId => [
  { threadId, operation: 'interrupt', acknowledged: true },
  { threadId, operation: 'terminal-observation', status: 'interrupted' },
  { threadId, operation: 'steer', staleTurn: true, acknowledged: false, errorCode: -32600 },
  { threadId, operation: 'steer', staleTurn: false, acknowledged: threadId === 'p', ...(threadId === 'c' ? { errorCode: -32600 } : {}) },
].map(row => ({ ...row, turnId: `${threadId}-turn` })));
test('child input rejection is a capability limit while main steering and both interrupts are verified', () => {
  const result = assessControls(threads, rows);
  assert.equal(result.result, 'passed-with-capability-limits');
  assert.equal(result.actors[1]?.currentAccepted, false);
  assert.equal(result.actors[1]?.directSteerUnsupported, true);
});
test('ACK alone does not confirm interrupt and transport failures do not confirm stale rejection', () => {
  assert.equal(assessControls(threads, rows.filter(r => r.operation !== 'terminal-observation')).mainPassed, false);
  assert.equal(assessControls(threads, rows.map(r => r.staleTurn ? { ...r, errorCode: 'timeout' } : r)).mainPassed, false);
});
test('terminal observation from another turn cannot confirm this interrupt', () => {
  const mismatched = rows.map(row => row.operation === 'terminal-observation' ? { ...row, turnId: 'previous-turn' } : row);
  assert.equal(assessControls(threads, mismatched).mainPassed, false);
});
