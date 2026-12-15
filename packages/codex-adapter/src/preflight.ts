import { AppServerClient, RpcError } from './client.ts';

export interface PreflightResult {
  windowsSandbox: string;
  readOnlyCommand: { expectedOutput: boolean; exitCode: number | null; errorCode: number | null; failureReason: string | null };
  ready: boolean;
}

export async function checkReadOnlyExecution(client: AppServerClient, cwd: string): Promise<PreflightResult> {
  const readiness = process.platform === 'win32'
    ? await client.request<{ status: string }>('windowsSandbox/readiness')
    : { status: 'not-applicable' };
  const result: PreflightResult = { windowsSandbox: readiness.status,
    readOnlyCommand: { expectedOutput: false, exitCode: null, errorCode: null, failureReason: null }, ready: false };
  try {
    const command = await client.request<{ exitCode: number; stdout: string }>('command/exec', {
      command: [process.execPath, '-e', "process.stdout.write(require('node:fs').readFileSync('input-a.txt','utf8'))"],
      cwd, timeoutMs: 10_000, sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
    result.readOnlyCommand = { exitCode: command.exitCode, expectedOutput: command.stdout.trim() === '17', errorCode: null, failureReason: command.exitCode === 0 ? null : 'command-failed' };
    result.ready = command.exitCode === 0 && result.readOnlyCommand.expectedOutput;
  } catch (error) {
    result.readOnlyCommand.errorCode = error instanceof RpcError ? error.code : null;
    result.readOnlyCommand.failureReason = error instanceof Error && error.message.includes('app runtime provisioning service is unavailable')
      ? 'app-runtime-provisioning-unavailable' : 'command-unavailable';
  }
  return result;
}
