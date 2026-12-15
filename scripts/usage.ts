import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { RpcError } from '../packages/codex-adapter/src/client.ts';
import { createCodexClient } from '../packages/codex-adapter/src/runtime.ts';
import type { RpcNotification } from '../packages/codex-adapter/src/client.ts';
import { ObservationRecorder } from '../packages/codex-adapter/src/observations.ts';
import { checkReadOnlyExecution } from '../packages/codex-adapter/src/preflight.ts';
import { fingerprintId } from '../packages/codex-adapter/src/hook-record.ts';
import { findCodex, requireSupportedVersion } from '../packages/codex-adapter/src/discovery.ts';

if (!process.argv.includes('--run')) {
  console.error('This check makes a real model call. Run npm run spike:usage -- --run to execute the bounded read-only fixture.');
  process.exit(2);
}
const binary = findCodex();
const version = requireSupportedVersion(binary);
const fixture = resolve('fixtures/spike-workspace');
const recorder = new ObservationRecorder();
const events: Record<string, unknown>[] = [];
const report: Record<string, unknown> = { schemaVersion: 1, checkedAt: new Date().toISOString(), codexVersion: version,
  mode: 'live-read-only-fixture', modelExecution: 'not-started', limits: { milliseconds: 180_000, usageNotifications: 10 }, result: 'incomplete' };
let activeThread: string | undefined;
let activeTurn: string | undefined;
let usageReports = 0;
let finished = false;
let stopRequested = false;
let sawExpectedAnswer = false;
let finish!: () => void;
const completed = new Promise<void>(resolve => { finish = resolve; });
const client = createCodexClient({ cwd: fixture,
  handleServerRequest: async request => {
    // Unattended fixture: no permission expansion, credential delegation or fabricated answers.
    events.push({ method: 'agentmeter/serverRequest', requestMethod: request.method, receivedAt: new Date().toISOString() });
    if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method)) {
      return { result: { decision: 'decline' } };
    }
    return { error: { code: -32601, message: 'Interactive requests are not supported by this unattended fixture.' } };
  },
});
async function interrupt(reason: string): Promise<void> {
  if (finished || stopRequested || !activeThread || !activeTurn) return;
  stopRequested = true;
  report.stopReason = reason;
  try {
    await client.request('turn/interrupt', { threadId: activeThread, turnId: activeTurn });
    report.interruptAcknowledged = true;
  } catch { report.interruptAcknowledged = false; }
}
client.on('notification', (notification: RpcNotification) => {
  const params = notification.params as { threadId?: string; turn?: { id?: string; status?: string }; item?: { type?: string; text?: string } } | undefined;
  // Only this client's fresh thread is measured. Account-wide notifications are reduced to method names.
  if (params?.threadId && params.threadId !== activeThread) return;
  if (notification.method.endsWith('/delta')) return;
  events.push(recorder.capture(notification));
  if (notification.method === 'turn/started' && params?.turn?.id) activeTurn = params.turn.id;
  if (notification.method === 'thread/tokenUsage/updated') {
    usageReports++;
    if (usageReports >= 10) void interrupt('usage-notification-limit');
  }
  if (notification.method === 'item/completed' && params?.item?.type === 'agentMessage') {
    sawExpectedAnswer ||= /\b42\b/u.test(params.item.text ?? '');
  }
  if (notification.method === 'turn/completed') {
    finished = true;
    report.turnStatus = params?.turn?.status ?? 'unknown';
    finish();
  }
});
client.on('closed', () => { finish(); });
const fileNames = ['input-a.txt', 'input-b.txt', 'README.md'];
const hashes = async () => Object.fromEntries(await Promise.all(fileNames.map(async name => [name,
  createHash('sha256').update(await readFile(resolve(fixture, name))).digest('hex')])));
const before = await hashes();
let deadline: NodeJS.Timeout | undefined;
let grace: NodeJS.Timeout | undefined;
try {
  report.stage = 'initialize';
  await client.start();
  report.stage = 'account/read';
  const account = await client.request<{ account: unknown; requiresOpenaiAuth: boolean }>('account/read', { refreshToken: false });
  if (!account.account && account.requiresOpenaiAuth) throw new Error('Codex login is required.');
  report.stage = 'read-only-preflight';
  const preflight = await checkReadOnlyExecution(client, fixture);
  report.preflight = preflight;
  if (!preflight.ready) {
    report.result = 'blocked';
    throw new Error('Read-only execution is unavailable. No model call was started. Resolve the sandbox/runtime preflight first.');
  }
  report.stage = 'thread/start';
  const thread = await client.request<{ thread: { id: string }; model: string; modelProvider: string; reasoningEffort: string | null; sandbox: unknown; approvalPolicy: unknown }>('thread/start', {
    cwd: fixture, sandbox: 'read-only', ephemeral: true,
  });
  activeThread = thread.thread.id;
  report.threadId = recorder.alias(activeThread, 'thread');
  report.threadFingerprint = fingerprintId(activeThread);
  report.model = thread.model;
  report.modelProvider = thread.modelProvider;
  report.reasoningEffort = thread.reasoningEffort;
  report.sandbox = thread.sandbox;
  report.approvalPolicy = thread.approvalPolicy;
  deadline = setTimeout(() => {
    void interrupt('wall-time-limit');
    grace = setTimeout(finish, 15_000);
  }, 180_000);
  report.stage = 'turn/start';
  report.modelExecution = 'requested';
  const turn = await client.request<{ turn: { id: string } }>('turn/start', { threadId: activeThread, input: [{ type: 'text', text:
    'Integration test. Stay inside this fixture directory. First read input-a.txt with one tool call. Then read input-b.txt in a separate later tool call. Report their sum. Do not modify any file, access external services, or delegate to subagents. Stop after the answer.', text_elements: [] }] });
  activeTurn = turn.turn.id;
  report.turnFingerprint = fingerprintId(activeTurn);
  report.modelExecution = 'started';
  report.stage = 'waiting-for-completion';
  await completed;
  report.observedTerminalState = finished;
  report.usageReports = usageReports;
  report.answerMatchesFixture = sawExpectedAnswer;
  report.fixtureUnchanged = JSON.stringify(before) === JSON.stringify(await hashes());
  const toolCompletions = events.filter(event => event.method === 'item/completed' && event.itemType === 'commandExecution').length;
  report.commandCompletions = toolCompletions;
  report.result = finished && report.turnStatus === 'completed' && usageReports >= 2 && toolCompletions >= 2
    && sawExpectedAnswer && report.fixtureUnchanged ? 'passed' : 'not-passed';
  if (report.result !== 'passed') process.exitCode = 1;
} catch (error) {
  if (report.result !== 'blocked') report.result = 'failed';
  report.failureCategory = error instanceof RpcError ? `rpc-${error.code}` : 'runtime';
  console.error(error instanceof RpcError ? `Runtime RPC failed (${error.code}).` : 'Runtime check did not complete.');
  if (error instanceof Error) console.error(error.message.replaceAll(homedir(), '[HOME]')
    .replace(/sk-[A-Za-z0-9_-]+/gu, '[REDACTED]').replace(/Bearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/[\w.+-]+@[\w.-]+/gu, '[EMAIL]').slice(0, 1200));
  process.exitCode = 1;
} finally {
  if (deadline) clearTimeout(deadline);
  if (grace) clearTimeout(grace);
  if (!finished) await interrupt('client-shutdown');
  await client.close();
  report.closed = client.state === 'closed';
  let spoolFiles: string[] = [];
  try { spoolFiles = await readdir('data/hook-spool'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const hookEvents: Record<string, unknown>[] = [];
  for (const file of spoolFiles.filter(name => name.endsWith('.json'))) {
    const event = JSON.parse(await readFile(resolve('data/hook-spool', file), 'utf8')) as Record<string, unknown>;
    if (event.session_id === report.threadFingerprint && String(event.receivedAt) >= String(report.checkedAt)) hookEvents.push(event);
  }
  report.hooks = { preModelRequests: hookEvents.filter(e => e.hookEventName === 'PreModelRequest').length,
    postModelRequests: hookEvents.filter(e => e.hookEventName === 'PostModelRequest').length };
  await mkdir('data', { recursive: true });
  await writeFile('data/usage-hooks.jsonl', hookEvents.map(event => JSON.stringify(event)).join('\n') + '\n');
  await writeFile('data/usage-events.jsonl', events.map(event => JSON.stringify(event)).join('\n') + '\n');
  await writeFile('data/usage-check.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
