import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createCodexClient } from '../packages/codex-adapter/src/runtime.ts';
import { RpcError } from '../packages/codex-adapter/src/client.ts';
import type { RpcNotification } from '../packages/codex-adapter/src/client.ts';
import { ObservationRecorder } from '../packages/codex-adapter/src/observations.ts';
import { fingerprintId } from '../packages/codex-adapter/src/hook-record.ts';
import { checkReadOnlyExecution } from '../packages/codex-adapter/src/preflight.ts';
import { assessControls } from '../packages/codex-adapter/src/control-evidence.ts';

if (!process.argv.includes('--run')) {
  console.error('Real model execution requires --run. Optional --control tests steering and interruption.');
  process.exit(2);
}
const control = process.argv.includes('--control');
const stem = control ? 'control' : 'children';
const fixture = resolve('fixtures/spike-workspace');
const recorder = new ObservationRecorder();
type Row = Record<string, unknown>;
type Turn = { id: string; status: string; items?: Item[] };
type Thread = { id: string; sessionId: string; parentThreadId: string | null; forkedFromId: string | null;
  canAcceptDirectInput: boolean | null; turns?: Turn[] };
type Item = { type: string; tool?: string; receiverThreadIds?: string[]; senderThreadId?: string; text?: string; kind?: string; agentThreadId?: string };
const report: Row = { schemaVersion: 1, checkedAt: new Date().toISOString(), mode: stem,
  limits: { milliseconds: 180000, usageNotifications: 10, children: 1 }, result: 'incomplete' };
const events: Row[] = [];
const graph = new Map<string, Row>();
const active = new Map<string, string>();
const terminal = new Map<string, string>();
const joining = new Map<string, Promise<void>>();
const controls = new Map<string, Promise<void>>();
const timeline: Row[] = [];
let root: string | undefined;
let usageReports = 0;
let answer = false;
let ended = false;
let stopping = false;
let finish!: () => void;
const done = new Promise<void>(resolve => { finish = resolve; });
const client = createCodexClient({ cwd: fixture, handleServerRequest: async request => {
  events.push({ method: 'agentmeter/serverRequest', requestMethod: request.method, receivedAt: new Date().toISOString() });
  if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method)) return { result: { decision: 'decline' } };
  return { error: { code: -32601, message: 'Unattended integration test does not support this request.' } };
} });
const now = () => new Date().toISOString();
const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }];
const errorCode = (error: unknown) => error instanceof RpcError ? error.code : 'transport';
function metadata(thread: Thread): Row {
  return { threadId: recorder.alias(thread.id, 'thread'), fingerprint: fingerprintId(thread.id),
    sessionFingerprint: fingerprintId(thread.sessionId), parentThreadId: recorder.alias(thread.parentThreadId, 'thread'),
    forkedFromId: recorder.alias(thread.forkedFromId, 'thread'), canAcceptDirectInput: thread.canAcceptDirectInput };
}
async function interrupt(threadId: string, reason: string): Promise<void> {
  const turnId = active.get(threadId);
  if (!turnId || terminal.has(threadId)) return;
  const row: Row = { operation: 'interrupt', reason, threadId: recorder.alias(threadId, 'thread'),
    turnId: recorder.alias(turnId, 'turn'), sentAt: now(), acknowledged: false };
  timeline.push(row);
  try { await client.request('turn/interrupt', { threadId, turnId }); row.acknowledged = true; }
  catch (error) { row.errorCode = errorCode(error); }
  row.responseAt = now();
}
async function exerciseControl(threadId: string): Promise<void> {
  const turnId = active.get(threadId);
  if (!turnId || terminal.has(threadId)) return;
  for (const stale of [true, false]) {
    const row: Row = { operation: 'steer', staleTurn: stale, threadId: recorder.alias(threadId, 'thread'),
      turnId: recorder.alias(turnId, 'turn'), sentAt: now(), acknowledged: false };
    timeline.push(row);
    try {
      await client.request('turn/steer', { threadId, expectedTurnId: stale ? randomUUID() : turnId,
        input: textInput('Control test: keep files unchanged and finish without additional tool calls.') });
      row.acknowledged = true;
    } catch (error) { row.errorCode = errorCode(error); }
    row.responseAt = now();
  }
  await interrupt(threadId, 'explicit-control-test');
}
function runControl(threadId: string): void {
  if (!controls.has(threadId)) controls.set(threadId, exerciseControl(threadId));
}
async function joinChild(id: string): Promise<void> {
  try {
    const response = await client.request<{ thread: Thread }>('thread/read', { threadId: id });
    const row = metadata(response.thread);
    row.parentMatchesRoot = response.thread.parentThreadId === root;
    row.metadataRead = 'succeeded';
    Object.assign(graph.get(id)!, row);
    const running = response.thread.turns?.find(turn => turn.status === 'inProgress');
    if (running && !terminal.has(id)) {
      active.set(id, running.id);
      if (control && running.items?.some(item => item.type === 'commandExecution')) runControl(id);
    }
  } catch (error) { Object.assign(graph.get(id)!, { metadataRead: 'failed', errorCode: errorCode(error) }); }
}
function registerChild(id: string, evidence: string): void {
  if (id === root || graph.has(id)) return;
  graph.set(id, { threadId: recorder.alias(id, 'thread'), fingerprint: fingerprintId(id), evidence });
  joining.set(id, joinChild(id));
  if (graph.size > 2) void stopAll('child-limit');
}
async function stopAll(reason: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  report.stopReason = reason;
  await Promise.all([...active.keys()].map(id => interrupt(id, reason)));
}
client.on('notification', (notification: RpcNotification) => {
  const p = notification.params as { threadId?: string; turnId?: string; turn?: Turn; thread?: Thread; item?: Item } | undefined;
  if (notification.method === 'thread/started' && p?.thread && root && p.thread.parentThreadId === root) {
    registerChild(p.thread.id, 'thread/started.parentThreadId');
  }
  const id = p?.threadId;
  if (!id || !graph.has(id) || notification.method.endsWith('/delta')) return;
  const item = p?.item;
  if (id === root && item?.type === 'subAgentActivity' && item.agentThreadId) registerChild(item.agentThreadId, 'subAgentActivity.' + item.kind);
  if (id === root && item?.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
    for (const child of item.receiverThreadIds ?? []) registerChild(child, 'collabAgentToolCall.spawnAgent');
  }
  events.push(recorder.capture(notification));
  if (id !== root) graph.get(id)!.liveNotificationsObserved = true;
  if (p?.turnId && !terminal.has(id)) active.set(id, p.turnId);
  if (notification.method === 'turn/started' && p?.turn) { active.set(id, p.turn.id); terminal.delete(id); }
  if (notification.method === 'thread/tokenUsage/updated' && ++usageReports >= 10) void stopAll('usage-limit');
  if (notification.method === 'item/started' && item?.type === 'commandExecution' && id !== root && control) runControl(id);
  if (notification.method === 'item/completed' && id === root && item?.type === 'agentMessage') {
    answer ||= /\b42\b/u.test(item.text ?? '');
  }
  if (notification.method === 'turn/completed' && p?.turn) {
    terminal.set(id, p.turn.status);
    timeline.push({ operation: 'terminal-observation', threadId: recorder.alias(id, 'thread'),
      turnId: recorder.alias(p.turn.id, 'turn'), status: p.turn.status, observedAt: now() });
    if (id === root) { ended = true; finish(); }
    else if (control && root) runControl(root);
  }
});
client.on('closed', finish);
const files = ['input-a.txt', 'input-b.txt', 'README.md', '.codex/hooks.json'];
const hashes = async () => Object.fromEntries(await Promise.all(files.map(async name => [name,
  createHash('sha256').update(await readFile(resolve(fixture, name))).digest('hex')])));
const before = await hashes();
let deadline: NodeJS.Timeout | undefined;
let grace: NodeJS.Timeout | undefined;
try {
  await client.start();
  report.preflight = await checkReadOnlyExecution(client, fixture);
  if (!(report.preflight as Row).ready) throw new Error('preflight');
  const started = await client.request<{ thread: Thread; model: string; reasoningEffort: unknown; sandbox: unknown }>('thread/start', {
    cwd: fixture, sandbox: 'read-only', ephemeral: true,
  });
  root = started.thread.id;
  graph.set(root, { ...metadata(started.thread), evidence: 'thread/start' });
  report.model = started.model; report.reasoningEffort = started.reasoningEffort; report.sandbox = started.sandbox;
  deadline = setTimeout(() => { void stopAll('wall-time-limit'); grace = setTimeout(finish, 15000); }, 180000);
  const prompt = control
    ? 'Integration attribution and control test. Explicitly delegate to exactly ONE child agent (no grandchildren). Tell it to read input-b.txt in a tool call and report the integer, without modifying files or accessing external services. To leave time for the client control test, the child should wait 12 seconds in its read command before returning. Parent: read input-a.txt yourself, wait for the child, then report their sum. Do not close the child. Stay in this fixture. This explicitly authorizes one delegation. The test client may interrupt the work.'
    : 'Integration attribution test. Explicitly spawn exactly ONE child agent (no grandchildren), same model. Tell it to read input-b.txt in a tool call and report the integer, without modifying files or accessing external services. Parent: read input-a.txt yourself, wait for the child, then report their sum. Do not close the child. Stop after answering. Stay in this fixture. This explicitly authorizes one delegation.';
  const startedTurn = await client.request<{ turn: Turn }>('turn/start', { threadId: root, input: textInput(prompt) });
  if (!terminal.has(root)) active.set(root, startedTurn.turn.id);
  await done;
  await Promise.all(joining.values());
  await Promise.all(controls.values());
  report.observedRootTerminal = ended;
  report.answerMatchesFixture = answer;
  report.fixtureUnchanged = JSON.stringify(before) === JSON.stringify(await hashes());
  report.usageReports = usageReports;
  for (const id of graph.keys()) {
    try {
      const state = await client.request<{ thread: Thread & { status: unknown } }>('thread/read', { threadId: id });
      Object.assign(graph.get(id)!, metadata(state.thread), { finalStatus: state.thread.status,
        parentMatchesRoot: id === root ? null : state.thread.parentThreadId === root });
    } catch (error) { graph.get(id)!.finalReadError = errorCode(error); }
  }
  const child = [...graph.keys()].find(id => id !== root);
  const graphValid = graph.size === 2 && child && graph.get(child)?.parentMatchesRoot === true;
  const usageValid = [...graph.keys()].every(id => events.some(e => e.threadId === recorder.alias(id, 'thread') && e.method === 'thread/tokenUsage/updated'));
  const assessment = assessControls([...graph.values()], timeline);
  if (control) report.controlAssessment = assessment;
  const valid = graphValid && report.fixtureUnchanged && (control ? assessment.mainPassed && assessment.childrenPassed
    : usageValid && answer && terminal.size === graph.size && [...terminal.values()].every(s => s === 'completed'));
  report.result = valid ? (control ? assessment.result : 'passed') : 'not-passed';
} catch (error) { report.result = 'failed'; report.errorCode = errorCode(error); }
finally {
  if (deadline) clearTimeout(deadline);
  if (grace) clearTimeout(grace);
  await stopAll('shutdown');
  await client.close();
  report.closed = client.state === 'closed';
  report.threads = [...graph.values()];
  report.controls = timeline;
  const fingerprints = new Set([...graph.keys()].map(fingerprintId));
  const hooks: Row[] = [];
  for (const file of (await readdir('data/hook-spool')).filter(name => name.endsWith('.json'))) {
    const event = JSON.parse(await readFile(resolve('data/hook-spool', file), 'utf8')) as Row;
    if (String(event.receivedAt) >= String(report.checkedAt) && (fingerprints.has(String(event.session_id)) || fingerprints.has(String(event.agent_id)))) hooks.push(event);
  }
  hooks.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
  report.hookCounts = Object.fromEntries(['PreModelRequest', 'PostModelRequest', 'SubagentStart', 'SubagentStop'].map(name => [name, hooks.filter(e => e.hookEventName === name).length]));
  await mkdir('data', { recursive: true });
  await writeFile(`data/${stem}-events.jsonl`, events.map(e => JSON.stringify(e)).join('\n') + '\n');
  await writeFile(`data/${stem}-hooks.jsonl`, hooks.map(e => JSON.stringify(e)).join('\n') + '\n');
  await writeFile(`data/${stem}-check.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (!['passed', 'passed-with-capability-limits'].includes(String(report.result))) process.exitCode = 1;
}
