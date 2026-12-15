import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { AppServerClient } from '../packages/codex-adapter/src/client.ts';
import { checkReadOnlyExecution } from '../packages/codex-adapter/src/preflight.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-server.mjs', import.meta.url));
test('preflight detects unavailable runtime before a model invocation', async t => {
  const client = new AppServerClient({ command: process.execPath, args: [fixture, 'sandbox-blocked'] });
  t.after(() => client.close()); await client.start();
  const result = await checkReadOnlyExecution(client, process.cwd());
  assert.equal(result.ready, false);
  assert.equal(result.readOnlyCommand.errorCode, -32603);
  assert.equal(result.readOnlyCommand.failureReason, 'app-runtime-provisioning-unavailable');
});
test('preflight requires a successful command and the expected file content', async t => {
  const client = new AppServerClient({ command: process.execPath, args: [fixture] });
  t.after(() => client.close()); await client.start();
  const result = await checkReadOnlyExecution(client, process.cwd());
  assert.equal(result.ready, true);
  assert.equal(result.readOnlyCommand.expectedOutput, true);
});
