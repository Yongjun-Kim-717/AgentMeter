import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { AppServerClient, RpcError } from '../packages/codex-adapter/src/client.ts';
import type { ClientOptions } from '../packages/codex-adapter/src/client.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-server.mjs', import.meta.url));
function client(mode = 'normal', options: Partial<ClientOptions> = {}): AppServerClient {
  return new AppServerClient({ command: process.execPath, args: [fixture, mode], requestTimeoutMs: 1500, closeTimeoutMs: 100, ...options });
}

test('requires initialization and routes out-of-order responses by id', async t => {
  const c = client(); t.after(() => c.close());
  await assert.rejects(c.request('echo'), /not ready/u);
  await c.start();
  const [a, b] = await Promise.all([c.request('echo', { delay: 25, value: 'a' }), c.request('echo', { delay: 1, value: 'b' })]);
  assert.deepEqual(a, { delay: 25, value: 'a' });
  assert.deepEqual(b, { delay: 1, value: 'b' });
  assert.equal(c.pendingCount, 0);
  await assert.rejects(c.start(), /only be started once/u);
});

test('reassembles split UTF-8 notifications separately from diagnostics', async t => {
  const c = client(); t.after(() => c.close());
  const diagnostic = once(c, 'diagnostic');
  await c.start();
  const notification = once(c, 'notification');
  await c.request('notify');
  assert.deepEqual((await notification)[0], { method: 'thread/test', params: { text: '한글' } });
  assert.match(String((await diagnostic)[0]), /not JSON/u);
});

test('preserves RPC errors without disconnecting', async t => {
  const c = client(); t.after(() => c.close()); await c.start();
  await assert.rejects(c.request('rpc-error'), error => error instanceof RpcError && error.code === -32601);
  assert.equal(c.state, 'ready');
});

test('times out once, ignores a late response and keeps the connection usable', async t => {
  const c = client(); t.after(() => c.close()); await c.start();
  const orphan = once(c, 'orphanResponse');
  await assert.rejects(c.request('late', {}, 20), /Outcome is unknown/u);
  await orphan;
  assert.equal(c.pendingCount, 0);
  assert.deepEqual(await c.request('echo', { value: 'still-ready' }), { value: 'still-ready' });
});

test('rejects pending requests on disconnect', async t => {
  const c = client(); t.after(() => c.close()); await c.start();
  const waiting = assert.rejects(c.request('hang'), /disconnected/u);
  await assert.rejects(c.request('exit'), /disconnected/u);
  await waiting;
  assert.equal(c.pendingCount, 0);
});

test('does not automatically approve server requests', async t => {
  const c = client(); t.after(() => c.close()); await c.start();
  const reply = await c.request<{ error: { code: number } }>('ask');
  assert.equal(reply.error.code, -32601);
});

test('supports explicit server request decisions', async t => {
  const c = client('normal', { handleServerRequest: async () => ({ result: { decision: 'decline' } }) });
  t.after(() => c.close()); await c.start();
  const reply = await c.request<{ result: { decision: string } }>('ask');
  assert.equal(reply.result.decision, 'decline');
});

test('bounds unanswered server interactions', async t => {
  const c = client('normal', { serverRequestTimeoutMs: 20, handleServerRequest: () => new Promise(() => {}) });
  t.after(() => c.close()); await c.start();
  const reply = await c.request<{ error: { code: number } }>('ask');
  assert.equal(reply.error.code, -32000);
});

for (const mode of ['early-exit', 'hang-initialize', 'malformed']) {
  test(`cleans up initialization failure: ${mode}`, async () => {
    const c = client(mode, { requestTimeoutMs: 200 });
    await assert.rejects(c.start());
    assert.equal(c.state, 'closed');
    assert.equal(c.pendingCount, 0);
    await c.close();
  });
}

test('rejects oversized frames and closes its process', async () => {
  const c = client('normal', { maxFrameBytes: 1024 }); await c.start();
  await assert.rejects(c.request('oversize'), /exceeds limit/u);
  await c.close();
  assert.equal(c.state, 'closed');
});

test('close is idempotent and rejects pending work', async () => {
  const c = client(); await c.start();
  const waiting = assert.rejects(c.request('hang'), /closing/u);
  await Promise.all([c.close(), c.close()]); await waiting;
  assert.equal(c.state, 'closed');
  await assert.rejects(c.request('echo'), /not ready/u);
});

test('handles a missing executable without an unhandled error', async () => {
  const c = client('normal', { command: '__agentmeter_missing_executable__' });
  await assert.rejects(c.start());
  assert.equal(c.state, 'closed');
});
