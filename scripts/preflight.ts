import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createCodexClient } from '../packages/codex-adapter/src/runtime.ts';
import { findCodex, requireSupportedVersion } from '../packages/codex-adapter/src/discovery.ts';
import { checkReadOnlyExecution } from '../packages/codex-adapter/src/preflight.ts';

const binary = findCodex();
const report: Record<string, unknown> = { schemaVersion: 1, checkedAt: new Date().toISOString(), codexVersion: requireSupportedVersion(binary), modelExecution: 'not-run' };
const fixture = resolve('fixtures/spike-workspace');
const client = createCodexClient({ cwd: fixture });
try {
  await client.start();
  Object.assign(report, await checkReadOnlyExecution(client, fixture));
  const hooks = await client.request<{ data: { hooks: { eventName: string; trustStatus: string; enabled: boolean }[]; warnings: unknown[]; errors: unknown[] }[] }>('hooks/list', { cwds: [fixture] });
  report.hooks = hooks.data.map(entry => ({ hooks: entry.hooks.map(hook => ({ event: hook.eventName, trust: hook.trustStatus, enabled: hook.enabled })), warnings: entry.warnings.length, errors: entry.errors.length }));
  report.result = report.ready ? 'passed' : 'blocked';
  if (!report.ready) process.exitCode = 1;
} finally {
  await client.close();
  await mkdir('data', { recursive: true });
  await writeFile('data/preflight.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
