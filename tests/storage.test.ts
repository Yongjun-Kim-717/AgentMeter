import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../packages/storage/src/store.ts';
import { importRecording } from '../packages/storage/src/recordings.ts';
import { ingestSpool, sanitizeHookRecord } from '../packages/storage/src/spool.ts';
const info = { id: 'run', title: 'test', mode: 'live' as const, workspaceId: 'fixture', createdAt: '2026-01-01T00:00:00Z', threshold: 100000 };
async function cleanup(directory: string): Promise<void> {
  const target = resolve(directory);
  if (!target.startsWith(resolve(tmpdir()) + sep) || !basename(target).startsWith('agentmeter-')) throw new Error('Unexpected test cleanup path.');
  await rm(target, { recursive: true, force: true });
}
test('SQLite restart reproduces actual parent-child totals and does not replay commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentmeter-db-'));
  let store = new Store(join(dir, 'data.sqlite'));
  try {
    const id = await importRecording(store, resolve('.'), 'children');
    const before = store.get(id);
    assert.equal(before?.totalTokens, 170970);
    assert.deepEqual(before?.agents.map(a => a.reportedTokens), [128990, 41980]);
    assert.equal(await importRecording(store, resolve('.'), 'children'), id);
    store.create(info); store.reserve('cmd', 'start', 'hash', 'run');
    store.close(); store = new Store(join(dir, 'data.sqlite')); store.recover();
    assert.deepEqual(store.get(id), before);
    assert.equal(store.get('run')?.status, 'disconnected');
    assert.equal(store.command('cmd', 'hash')?.outcome, 'unknown');
    assert.throws(() => store.command('cmd', 'different'));
  } finally { store.close(); await cleanup(dir); }
});
test('event writes, snapshot and cursor roll back together; duplicate identity is exact', () => {
  const store = new Store(':memory:');
  try {
    store.create(info);
    const event = { key: 'e1', source: 'service' as const, at: info.createdAt, payload: { method: 'agentmeter/run-status', status: 'running' } };
    const first = store.append('run', [event]);
    assert.deepEqual(store.append('run', [event]), first);
    assert.throws(() => store.append('run', [{ ...event, key: 'e2' }, { ...event, payload: { status: 'failed' } }]));
    assert.equal(store.events('run').length, 1);
    assert.equal(store.cursor(), first.cursor);
    assert.deepEqual(store.changes(0), [{ cursor: first.cursor, runId: 'run' }]);
    assert.deepEqual(store.changes(first.cursor), []);
    assert.throws(() => store.createWithEvents({ ...info, id: 'bad-import' }, [event, { ...event, payload: { different: true } }]));
    assert.equal(store.get('bad-import'), null);
  } finally { store.close(); }
});
test('spool resumes after restart without duplicate totals and strips unexpected content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentmeter-spool-'));
  const store = new Store(join(dir, 'store.sqlite'));
  try {
    const spool = join(dir, 'spool'); await mkdir(spool);
    store.create(info);
    store.append('run', [{ key: 'meta', source: 'service', at: info.createdAt, payload: { method: 'agentmeter/thread', threadId: 'thread-1', fingerprint: 'a'.repeat(64), parentThreadId: null } }]);
    const id = randomUUID();
    const record = { eventId: id, hookEventName: 'PostModelRequest', receivedAt: '2026-02-01T00:00:00Z', session_id: 'a'.repeat(64),
      turn_id: 'b'.repeat(64), request_id: 'c'.repeat(64), status: 'completed', tokenUsage: { total_tokens: 123 }, secret: 'never-persist', prompt: 'private' };
    assert.doesNotMatch(JSON.stringify(sanitizeHookRecord(record)), /never-persist|private/u);
    await writeFile(join(spool, `${id}.json`), JSON.stringify(record));
    await ingestSpool(store, spool, new Set()); await ingestSpool(store, spool, new Set());
    assert.equal(store.get('run')?.totalTokens, 123);
    assert.equal(store.events('run').length, 2);
  } finally { store.close(); await cleanup(dir); }
});
