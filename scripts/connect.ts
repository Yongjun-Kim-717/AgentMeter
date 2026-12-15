import { mkdir, writeFile } from 'node:fs/promises';
import { RpcError } from '../packages/codex-adapter/src/client.ts';
import { createCodexClient } from '../packages/codex-adapter/src/runtime.ts';
import { findCodex, requireSupportedVersion } from '../packages/codex-adapter/src/discovery.ts';
import { consoleInteraction } from '../packages/codex-adapter/src/console-interaction.ts';

const binary = findCodex();
const version = requireSupportedVersion(binary);
const client = createCodexClient({ cwd: process.cwd(), handleServerRequest: consoleInteraction });
let diagnosticBytes = 0;
const diagnosticCategories = new Set<string>();
const notifications: Record<string, number> = {};
client.on('diagnostic', (text: string) => {
  diagnosticBytes += Buffer.byteLength(text);
  if (/access.*denied|permission denied|os error 5|액세스.*거부/iu.test(text)) diagnosticCategories.add('filesystem-permission-denied');
  if (/database|sqlite/iu.test(text)) diagnosticCategories.add('database');
  if (/config/iu.test(text)) diagnosticCategories.add('configuration');
  if (/lock/iu.test(text)) diagnosticCategories.add('lock');
});
client.on('notification', ({ method }: { method: string }) => { notifications[method] = (notifications[method] ?? 0) + 1; });
const report: Record<string, unknown> = {
  schemaVersion: 1, checkedAt: new Date().toISOString(), codexVersion: version,
  modelExecution: 'not-run', checks: {},
};
try {
  const initialized = await client.start() as { platformOs?: string; platformFamily?: string };
  const account = await client.request<{ account: { type: string } | null; requiresOpenaiAuth: boolean }>('account/read', { refreshToken: false });
  const models = await client.request<{ data: { model: string; isDefault: boolean; defaultReasoningEffort: string }[] }>('model/list', { limit: 100 });
  let invalidMethodRejected = false;
  let invalidMethodCode: number | null = null;
  try { await client.request('agentmeter/invalidProbe', {}); }
  catch (error) {
    // Codex 0.129.0 rejects unknown method variants while decoding ClientRequest (-32600).
    if (error instanceof RpcError && [-32600, -32601].includes(error.code)) {
      invalidMethodRejected = true; invalidMethodCode = error.code;
    } else throw error;
  }
  report.checks = { initialize: true, accountRead: true, modelList: true, invalidMethodRejected, invalidMethodCode };
  report.platform = { os: initialized.platformOs, family: initialized.platformFamily };
  // Never persist account identifiers, tokens, full config, prompts or raw diagnostics.
  report.account = { authenticated: account.account !== null, type: account.account?.type ?? null, requiresOpenaiAuth: account.requiresOpenaiAuth };
  report.models = models.data.map(model => ({ model: model.model, default: model.isDefault, defaultReasoningEffort: model.defaultReasoningEffort }));
  if (!invalidMethodRejected) throw new Error('Unknown method was unexpectedly accepted.');
  report.result = 'passed';
} catch (error) {
  report.result = 'failed';
  report.failure = error instanceof RpcError ? { category: 'rpc', code: error.code }
    : { category: 'connection-or-protocol', message: 'Connection checks did not complete. See local terminal diagnostics if needed.' };
  console.error(error instanceof RpcError ? `RPC check failed (${error.code}).` : error instanceof Error ? error.message : 'Connection failed.');
  process.exitCode = 1;
} finally {
  await client.close();
  report.closed = client.state === 'closed';
  report.diagnosticBytes = diagnosticBytes;
  report.diagnosticCategories = [...diagnosticCategories];
  report.notifications = notifications;
  await mkdir('data', { recursive: true });
  await writeFile('data/connection-check.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
