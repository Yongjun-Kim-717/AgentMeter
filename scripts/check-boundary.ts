import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { createCodexClient } from '../packages/codex-adapter/src/runtime.ts';

const cwd = resolve('fixtures/spike-workspace');
const probeName = `boundary-${randomUUID()}.txt`;
const client = createCodexClient({ cwd });
try {
  await client.start();
  const result = await client.request<{ exitCode: number; stdout: string }>('command/exec', {
    command: [process.execPath, '-e', "try { require('node:fs').writeFileSync(process.argv[1], 'probe', {flag:'wx'}); process.stdout.write('WRITE_ALLOWED'); } catch(e) { process.stdout.write(['EACCES','EPERM'].includes(e.code) ? 'WRITE_DENIED' : 'OTHER_ERROR'); }", probeName],
    cwd, timeoutMs: 10_000, sandboxPolicy: { type: 'readOnly', networkAccess: false },
  });
  const report = { checkedAt: new Date().toISOString(), sandboxPolicy: { type: 'readOnly', networkAccess: false },
    commandExitCode: result.exitCode, writeBlocked: result.stdout === 'WRITE_DENIED' };
  await mkdir('data', { recursive: true });
  await writeFile('data/boundary-check.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (!report.writeBlocked) process.exitCode = 1;
} finally {
  await client.close();
  // Only this invocation's exact randomly named probe, if the boundary unexpectedly allowed it.
  await rm(resolve(cwd, probeName), { force: true });
}
