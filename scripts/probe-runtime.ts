import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AppServerClient } from '../packages/codex-adapter/src/client.ts';
import { findCodex, codexVersion } from '../packages/codex-adapter/src/discovery.ts';
import { checkReadOnlyExecution } from '../packages/codex-adapter/src/preflight.ts';

const candidates: { source: string; binary: string; args?: string[] }[] = [{ source: 'project-cli', binary: findCodex() }];
if (process.env.CODEX_APP_RUNTIME_CLI_PATH) candidates.push({ source: 'registered-app-runtime', binary: process.env.CODEX_APP_RUNTIME_CLI_PATH });
// Official preferred backend; existing managed policies and per-command permissions still apply.
candidates.push({ source: 'project-cli-prefer-mxc', binary: findCodex(), args: ['-c', 'features.prefer_mxc=true', 'app-server', '--listen', 'stdio://'] });
const results: Record<string, unknown>[] = [];
for (const candidate of candidates) {
  const client = new AppServerClient({ command: candidate.binary, cwd: resolve('fixtures/spike-workspace'), ...(candidate.args ? { args: candidate.args } : {}) });
  const result: Record<string, unknown> = { source: candidate.source, version: codexVersion(candidate.binary), permissions: 'read-only', modelExecution: 'not-run' };
  try {
    await client.start();
    Object.assign(result, await checkReadOnlyExecution(client, resolve('fixtures/spike-workspace')));
  } catch { result.failed = true; }
  finally { await client.close(); }
  results.push(result);
}
await mkdir('data', { recursive: true });
const report = { checkedAt: new Date().toISOString(), results };
await writeFile('data/runtime-probe.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
