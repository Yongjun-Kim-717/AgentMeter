import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
import type { AppServerClient, RpcRequest, ServerReply } from '../packages/codex-adapter/src/client.ts';
import { Store } from '../packages/storage/src/store.ts';
class FakeClient extends EventEmitter {
  calls: { method: string; params: unknown }[] = []; failSteer = false;
  async start() { return {}; }
  async close() { this.emit('closed'); }
  async request(method: string, params?: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === 'command/exec') return { exitCode: 0, stdout: 'AGENTMETER_READY' };
    if (method === 'hooks/list') return { data: [{ hooks: ['preModelRequest', 'postModelRequest'].map(eventName => ({ eventName, enabled: true, trustStatus: 'trusted' })) }] };
    if (method === 'thread/start') return { thread: { id: 'root', parentThreadId: null, sessionId: 'root', canAcceptDirectInput: true } };
    if (method === 'thread/read') return { thread: { id: 'child', parentThreadId: 'root', sessionId: 'root', canAcceptDirectInput: false } };
    if (method === 'turn/start') { this.emitEvent('turn/started', { threadId: 'root', turn: { id: 'root-turn', status: 'inProgress' } }); return { turn: { id: 'root-turn' } }; }
    if (method === 'turn/steer' && this.failSteer) throw new Error('timeout');
    return {};
  }
  emitEvent(method: string, params: unknown) { this.emit('notification', { method, params }); }
}
async function setup() {
  const store = new Store(':memory:');
  store.create({ id: 'r', mode: 'live', title: 'test', createdAt: new Date().toISOString(), workspaceId: 'fixture', threshold: 10000 });
  const client = new FakeClient(); let interaction!: (request: RpcRequest) => Promise<ServerReply>;
  const manager = new RuntimeManager(store, options => { interaction = options.handleServerRequest; return client as unknown as AppServerClient; });
  await manager.start('r', { id: 'fixture', name: 'test', path: '.' }, 'private original prompt', 'read-only');
  return { store, manager, client, interaction };
}
test('live control rejects stale targets, distinguishes ACK from termination and preserves unknown outcomes', async () => {
  const { store, manager, client } = await setup();
  try {
    assert.equal(store.get('r')?.hookCoverage, true);
    await assert.rejects(manager.control('r', 'thread-1', 'stale', 'interrupt', '', 'c1'));
    assert.equal(client.calls.filter(c => c.method === 'turn/interrupt').length, 0);
    client.failSteer = true;
    assert.equal((await manager.control('r', 'thread-1', 'turn-1', 'steer', 'private new direction', 'c2')).outcome, 'unknown');
    assert.equal((await manager.control('r', 'thread-1', 'turn-1', 'interrupt', '', 'c3')).outcome, 'acknowledged');
    assert.equal(store.get('r')?.status, 'running');
    assert.equal(store.get('r')?.agents[0]?.status, 'running');
    client.emitEvent('turn/completed', { threadId: 'root', turn: { id: 'root-turn', status: 'interrupted' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.get('r')?.status, 'interrupted');
    assert.equal(manager.isLive('r'), false);
    assert.doesNotMatch(JSON.stringify(store.events('r')), /private original|private new direction/u);
  } finally { await manager.close(); store.close(); }
});
test('root interruption leaves live child observable; unsupported child steering cannot be sent', async () => {
  const { store, manager, client } = await setup();
  try {
    client.emitEvent('item/completed', { threadId: 'root', turnId: 'root-turn', item: { id: 'spawn', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child' } });
    client.emitEvent('turn/started', { threadId: 'child', turn: { id: 'child-turn', status: 'inProgress' } });
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(manager.control('r', 'thread-2', 'turn-2', 'steer', 'test', 'c4'));
    client.emitEvent('turn/completed', { threadId: 'root', turn: { id: 'root-turn', status: 'interrupted' } });
    assert.equal(store.get('r')?.status, 'running'); assert.equal(manager.isLive('r'), true);
    assert.equal(store.get('r')?.agents[1]?.status, 'running');
    await manager.control('r', 'thread-2', 'turn-2', 'interrupt', '', 'c5');
    client.emitEvent('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'interrupted' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.get('r')?.status, 'interrupted');
  } finally { await manager.close(); store.close(); }
});
test('approvals are per-command, expire on shutdown and never persist command text', async () => {
  const { store, manager, interaction } = await setup();
  try {
    const pending = interaction({ id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 'root', command: 'private-command-value', reason: 'review' } });
    const approval = manager.approvals()[0]!;
    assert.equal(approval.command, 'private-command-value');
    assert.equal(manager.approve(approval.id, 'accept'), true);
    assert.deepEqual(await pending, { result: { decision: 'accept' } });
    assert.equal(manager.approve(approval.id, 'accept'), false);
    assert.doesNotMatch(JSON.stringify(store.events('r')), /private-command-value/u);
    const second = interaction({ id: 2, method: 'item/commandExecution/requestApproval', params: { threadId: 'root', command: 'other-private-command' } });
    await manager.close(); assert.deepEqual(await second, { result: { decision: 'decline' } });
  } finally { await manager.close(); store.close(); }
});
