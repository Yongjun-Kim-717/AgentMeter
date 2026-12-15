import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRequestLedger } from '../packages/codex-adapter/src/request-ledger.ts';
const post = (request = 'r1', total: number | null = 10) => ({ hookEventName: 'PostModelRequest', session_id: 's1', turn_id: 't1', request_id: request,
  status: 'completed', tokenUsage: { total_tokens: total, input_tokens: 8, cached_input_tokens: 4, output_tokens: 2, reasoning_output_tokens: 1 } });
test('duplicate deliveries do not double count; equal counts with distinct IDs do', () => {
  const result = buildRequestLedger([post(), { ...post(), eventId: 'different-delivery-id' }, post('r2')]);
  assert.equal(result.sessions.s1?.knownTotals.total_tokens, 20);
  assert.equal(result.sessions.s1?.knownTotals.input_tokens, 16);
  assert.equal(result.requests[0]?.duplicatePosts, 1);
});
test('out of order pre/post arrivals preserve exact request identity', () => {
  const pre = { ...post(), hookEventName: 'PreModelRequest', tokenUsage: null };
  const a = buildRequestLedger([post(), pre]), b = buildRequestLedger([pre, post()]);
  assert.deepEqual(a, b);
});
test('missing completion and null usage stay unknown', () => {
  const result = buildRequestLedger([{ ...post(), hookEventName: 'PreModelRequest' }, post('r2', null)]);
  assert.equal(result.sessions.s1?.unknownRequests, 2);
  assert.equal(result.sessions.s1?.missingCounters.total_tokens, 2);
  assert.equal(result.requests[0]?.usage.total_tokens, null);
});
test('conflicting reports are excluded regardless of arrival order', () => {
  for (const events of [[post(), post('r1', 99)], [post('r1', 99), post()]]) {
    const result = buildRequestLedger(events);
    assert.equal(result.sessions.s1?.knownTotals.total_tokens, 0);
    assert.equal(result.sessions.s1?.conflicts, 1);
    assert.equal(result.requests[0]?.usage.total_tokens, null);
  }
});
test('missing identifiers are not inferred from tokens; sessions and turns scope IDs', () => {
  const result = buildRequestLedger([post(), { ...post(), turn_id: 't2' }, { ...post(), session_id: 's2' }, { ...post(), request_id: null }]);
  assert.equal(result.unkeyedEvents, 1);
  assert.equal(result.requests.length, 3);
  assert.equal(result.sessions.s1?.knownTotals.total_tokens, 20);
});
test('failed or cancelled reports preserve reported values without inventing zero', () => {
  const result = buildRequestLedger([{ ...post(), status: 'cancelled', tokenUsage: null }, { ...post('r2'), status: 'failed' }]);
  assert.equal(result.sessions.s1?.unknownRequests, 1);
  assert.equal(result.sessions.s1?.knownTotals.total_tokens, 10);
  assert.equal(result.requests[0]?.status, 'cancelled');
});
test('a shared session is a tree total; child agent ID separates actor totals', () => {
  const result = buildRequestLedger([post(), { ...post(), agent_id: 'child' }]);
  assert.equal(result.sessions.s1?.knownTotals.total_tokens, 20);
  assert.equal(result.actors.s1?.knownTotals.total_tokens, 10);
  assert.equal(result.actors.child?.knownTotals.total_tokens, 10);
});
