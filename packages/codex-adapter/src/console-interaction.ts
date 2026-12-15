import { createInterface } from 'node:readline/promises';
import type { RpcRequest, ServerReply } from './client.ts';

/** Interactive decisions are per request. No session-wide permission grants. */
export async function consoleInteraction(request: RpcRequest): Promise<ServerReply> {
  const params = request.params as Record<string, unknown> | undefined;
  const approval = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return approval ? { result: { decision: 'decline' } }
      : { error: { code: -32601, message: 'This request requires an interactive terminal.' } };
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  // A second bound exists at the transport layer; the console also releases its input handles.
  const signal = AbortSignal.timeout(55_000);
  try {
    if (approval) {
      console.log(`\nCodex approval request: ${request.method}`);
      // Show the actual action locally so the user can make an informed decision; never persist it.
      for (const field of ['command', 'reason', 'grantRoot']) {
        if (typeof params?.[field] === 'string') console.log(`${field}: ${params[field]}`);
      }
      if (request.method === 'item/fileChange/requestApproval') {
        // The request alone may not include the full diff. The UI must implement review before allowing it.
        console.log('File change review is not implemented in the console. Request declined.');
        return { result: { decision: 'decline' } };
      }
      if (typeof params?.command !== 'string' || !params.command.trim()) {
        console.log('The command is unavailable for review. Request declined.');
        return { result: { decision: 'decline' } };
      }
      const answer = await terminal.question('Allow this command once? [y/N] ', { signal });
      return { result: { decision: answer.trim().toLowerCase() === 'y' ? 'accept' : 'decline' } };
    }
    if (request.method === 'item/tool/requestUserInput' && Array.isArray(params?.questions)) {
      const answers: Record<string, { answers: string[] }> = {};
      for (const candidate of params.questions) {
        const question = candidate as { id?: unknown; question?: unknown; isSecret?: unknown };
        if (typeof question.id !== 'string' || typeof question.question !== 'string' || question.isSecret === true) {
          return { error: { code: -32602, message: 'Unsupported question format or secret input.' } };
        }
        answers[question.id] = { answers: [await terminal.question(`${question.question}\n> `, { signal })] };
      }
      return { result: { answers } };
    }
    return { error: { code: -32601, message: 'Unsupported interactive request.' } };
  } catch {
    return approval ? { result: { decision: 'decline' } }
      : { error: { code: -32000, message: 'Input cancelled or timed out.' } };
  } finally { terminal.close(); }
}
