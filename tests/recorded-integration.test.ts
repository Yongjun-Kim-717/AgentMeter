import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildRequestLedger } from '../packages/codex-adapter/src/request-ledger.ts';
import { assessControls } from '../packages/codex-adapter/src/control-evidence.ts';
const read = async (name: string) => readFile(new URL(`../docs/evidence/integration/${name}`, import.meta.url), 'utf8');
const hooks = async (name: string) => (await read(name)).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
test('actual parent and child hook totals survive duplicate and reverse replay', async () => {
  const events = await hooks('children-mxc-hooks.jsonl');
  const report = JSON.parse(await read('children-mxc-check.json'));
  const comparison = JSON.parse(await read('children-mxc-comparison.json'));
  for (const source of [events, [...events, ...events].reverse()]) {
    const ledger = buildRequestLedger(source);
    assert.equal(ledger.requests.length, 8);
    assert.equal(ledger.unkeyedEvents, 0);
    assert.equal(ledger.actors[report.threads[0].fingerprint]?.knownTotals.total_tokens, 128990);
    assert.equal(ledger.actors[report.threads[1].fingerprint]?.knownTotals.total_tokens, 41980);
    assert.equal(ledger.sessions[report.threads[0].sessionFingerprint]?.knownTotals.total_tokens, 170970);
    for (const row of comparison.comparisons) assert.equal(ledger.actors[row.fingerprint]?.knownTotals.total_tokens, row.lastCumulative);
  }
});
test('actual interrupted child keeps missing usage unknown and unsupported steering explicit', async () => {
  const ledger = buildRequestLedger(await hooks('control-mxc-hooks.jsonl'));
  const report = JSON.parse(await read('control-mxc-check.json'));
  const child = ledger.actors[report.threads[1].fingerprint];
  assert.equal(child?.knownRequests, 0);
  assert.equal(child?.unknownRequests, 1);
  const result = assessControls(report.threads, report.controls);
  assert.equal(result.result, 'passed-with-capability-limits');
  assert.equal(result.actors[1]?.directSteerUnsupported, true);
  assert.equal(result.actors[1]?.interruptedObserved, true);
});
