import { randomUUID } from 'node:crypto';
import type { AppServerClient, RpcNotification, RpcRequest, ServerReply } from '../../../packages/codex-adapter/src/client.ts';
import { RpcError } from '../../../packages/codex-adapter/src/client.ts';
import { createCodexClient } from '../../../packages/codex-adapter/src/runtime.ts';
import { ObservationRecorder } from '../../../packages/codex-adapter/src/observations.ts';
import { fingerprintId } from '../../../packages/codex-adapter/src/hook-record.ts';
import type { Store } from '../../../packages/storage/src/store.ts';
import type { PendingApproval, Row, WorkspaceOption } from '../../../packages/contracts/src/index.ts';

type Thread = { id: string; parentThreadId: string | null; sessionId: string; canAcceptDirectInput: boolean | null };
type Context = { client: AppServerClient; recorder: ObservationRecorder; root: string | null;
  threads: Map<string, { alias: string; turn: string | null; turnAlias: string | null; terminal: boolean; canSteer: boolean }>;
  deadline: NodeJS.Timeout | null; finishing: boolean; reports: number };
type Approval = PendingApproval & { resolve: (reply: ServerReply) => void; timer: NodeJS.Timeout };
export type ClientFactory = (options: { cwd: string; handleServerRequest: (request: RpcRequest) => Promise<ServerReply> }) => AppServerClient;
export class RuntimeManager {
  #store: Store; #factory: ClientFactory;
  #live = new Map<string, Context>();
  #approvals = new Map<string, Approval>();
  #results = new Map<string, { agentId: string; text: string }>();
  constructor(store: Store, factory: ClientFactory = createCodexClient) { this.#store = store; this.#factory = factory; }
  isLive(id: string): boolean { return this.#live.has(id); }
  approvals(): PendingApproval[] { return [...this.#approvals.values()].map(({ resolve: _resolve, timer: _timer, ...row }) => row); }
  results(): Record<string, { agentId: string; text: string }> { return Object.fromEntries(this.#results); }
  event(id: string, payload: Row): void { this.#store.append(id, [{ key: randomUUID(), source: 'service', at: new Date().toISOString(), payload }]); }
  async start(id: string, workspace: WorkspaceOption, prompt: string, sandbox: 'read-only' | 'workspace-write'): Promise<void> {
    const recorder = new ObservationRecorder();
    const client = this.#factory({ cwd: workspace.path, handleServerRequest: request => this.#interaction(id, request) });
    const context: Context = { client, recorder, root: null, threads: new Map(), deadline: null, finishing: false, reports: 0 };
    this.#live.set(id, context);
    client.on('notification', (event: RpcNotification) => {
      try { this.#notification(id, context, event); }
      catch { void this.#finish(id, 'disconnected'); }
    });
    client.on('closed', () => { if (!context.finishing) void this.#finish(id, 'disconnected'); });
    try {
      await client.start();
      // General workspace probe; unlike the spike this does not require a specific input file.
      const probe = await client.request<{ exitCode: number; stdout: string }>('command/exec', {
        command: [process.execPath, '-e', "process.stdout.write('AGENTMETER_READY')"], cwd: workspace.path,
        timeoutMs: 10000, sandboxPolicy: { type: 'readOnly', networkAccess: false },
      });
      if (probe.exitCode !== 0 || probe.stdout !== 'AGENTMETER_READY') throw new Error('Runtime preflight failed.');
      const hooks = await client.request<{ data: { hooks: { eventName: string; trustStatus: string; enabled: boolean }[] }[] }>('hooks/list', { cwds: [workspace.path] });
      const names = new Set(hooks.data.flatMap(e => e.hooks).filter(h => h.enabled && h.trustStatus === 'trusted').map(h => h.eventName));
      this.event(id, { method: 'agentmeter/hook-coverage', available: names.has('preModelRequest') && names.has('postModelRequest') });
      const result = await client.request<{ thread: Thread }>('thread/start', { cwd: workspace.path, sandbox, ephemeral: true });
      context.root = result.thread.id;
      this.#thread(id, context, result.thread);
      this.event(id, { method: 'agentmeter/run-status', status: 'running' });
      context.deadline = setTimeout(() => { void this.#stopAll(id, 'limit'); }, 180000);
      const turn = await client.request<{ turn: { id: string } }>('turn/start', { threadId: result.thread.id,
        input: [{ type: 'text', text: prompt, text_elements: [] }] });
      const state = context.threads.get(result.thread.id)!;
      if (!state.terminal) { state.turn = turn.turn.id; state.turnAlias = recorder.alias(turn.turn.id, 'turn'); }
    } catch (error) {
      this.event(id, { method: 'agentmeter/issue', status: 'failed', code: error instanceof RpcError ? error.code : 'runtime' });
      await this.#finish(id, 'failed');
    }
  }
  #thread(id: string, context: Context, thread: Thread): void {
    const current = context.threads.get(thread.id);
    const alias = context.recorder.alias(thread.id, 'thread')!;
    context.threads.set(thread.id, { alias, turn: current?.turn ?? null, turnAlias: current?.turnAlias ?? null,
      terminal: current?.terminal ?? false, canSteer: thread.canAcceptDirectInput === true });
    this.event(id, { method: 'agentmeter/thread', threadId: alias, fingerprint: fingerprintId(thread.id),
      parentThreadId: context.recorder.alias(thread.parentThreadId, 'thread'), canAcceptDirectInput: thread.canAcceptDirectInput === true });
  }
  #child(id: string, context: Context, childId: string, parentId: string): void {
    if (context.threads.has(childId)) return;
    this.#thread(id, context, { id: childId, parentThreadId: parentId, sessionId: context.root!, canAcceptDirectInput: false });
    void context.client.request<{ thread: Thread }>('thread/read', { threadId: childId }).then(result => {
      if (!context.finishing) this.#thread(id, context, result.thread);
    }).catch(() => { this.event(id, { method: 'agentmeter/issue', status: 'metadata-unavailable' }); });
    if (context.threads.size > 2) void this.#stopAll(id, 'child-limit');
  }
  #notification(id: string, context: Context, notification: RpcNotification): void {
    if (context.finishing) return;
    const p = notification.params as { threadId?: string; turnId?: string; thread?: Thread;
      turn?: { id: string; status: string }; item?: { type: string; text?: string; agentThreadId?: string; tool?: string; receiverThreadIds?: string[] } } | undefined;
    if (notification.method === 'thread/started' && p?.thread?.parentThreadId && context.threads.has(p.thread.parentThreadId)) this.#child(id, context, p.thread.id, p.thread.parentThreadId);
    if (!p?.threadId || !context.threads.has(p.threadId) || notification.method.toLowerCase().endsWith('delta')) return;
    if (p.item?.type === 'subAgentActivity' && p.item.agentThreadId) this.#child(id, context, p.item.agentThreadId, p.threadId);
    if (p.item?.type === 'collabAgentToolCall' && p.item.tool === 'spawnAgent') for (const child of p.item.receiverThreadIds ?? []) this.#child(id, context, child, p.threadId);
    const state = context.threads.get(p.threadId)!;
    const turn = p.turn?.id ?? p.turnId;
    if (turn && !state.terminal) { state.turn = turn; state.turnAlias = context.recorder.alias(turn, 'turn'); }
    const observation = context.recorder.capture(notification);
    if (p.threadId === context.root && notification.method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.text === 'string') {
      this.#results.set(id, { agentId: state.alias, text: p.item.text.slice(0, 16000) });
      if (this.#results.size > 100) this.#results.delete(this.#results.keys().next().value!);
    }
    this.#store.append(id, [{ key: `app-${observation.sequence}`, source: 'app-server', at: String(observation.receivedAt), payload: observation }]);
    if (notification.method === 'thread/tokenUsage/updated' && ++context.reports >= 10) void this.#stopAll(id, 'usage-limit');
    if (notification.method === 'turn/completed') {
      state.terminal = true;
      if (p.threadId === context.root) {
        // A root terminal event does not establish child termination. Keep the connection if children remain.
        if ([...context.threads.values()].every(t => t.terminal)) void this.#finish(id, this.#terminalStatus(p.turn?.status));
        else this.event(id, { method: 'agentmeter/issue', status: 'root-ended-children-active' });
      } else if ([...context.threads.values()].every(t => t.terminal)) {
        const rootStatus = this.#store.get(id)?.agents.find(a => a.id === context.threads.get(context.root!)?.alias)?.status;
        void this.#finish(id, this.#terminalStatus(rootStatus));
      }
    }
  }
  #terminalStatus(status: string | undefined): 'completed' | 'interrupted' | 'failed' {
    return status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed';
  }
  async control(id: string, agentId: string, turnAlias: string, operation: 'interrupt' | 'steer', text: string, commandId: string): Promise<Row> {
    const context = this.#live.get(id);
    const target = context && [...context.threads.entries()].find(([, value]) => value.alias === agentId);
    if (!context || context.finishing || !target || target[1].terminal || !target[1].turn || target[1].turnAlias !== turnAlias) throw new Error('활성 턴이 변경됐거나 실행 연결이 없습니다. 화면을 갱신하세요.');
    if (operation === 'steer' && !target[1].canSteer) throw new Error('이 실행 주체는 직접 추가 지시를 지원하지 않습니다.');
    const [threadId, state] = target;
    this.event(id, { method: 'agentmeter/control', threadId: agentId, turnId: turnAlias, operation, status: 'requested', commandId });
    try {
      await context.client.request(operation === 'interrupt' ? 'turn/interrupt' : 'turn/steer', operation === 'interrupt'
        ? { threadId, turnId: state.turn }
        : { threadId, expectedTurnId: state.turn, input: [{ type: 'text', text, text_elements: [] }] });
      this.event(id, { method: 'agentmeter/control', threadId: agentId, turnId: turnAlias, operation, status: 'acknowledged', commandId });
      return { runId: id, outcome: 'acknowledged' };
    } catch (error) {
      const outcome = error instanceof RpcError ? 'rejected' : 'unknown';
      this.event(id, { method: 'agentmeter/control', threadId: agentId, turnId: turnAlias, operation, status: outcome, commandId });
      return { runId: id, outcome };
    }
  }
  async #interaction(id: string, request: RpcRequest): Promise<ServerReply> {
    const p = request.params as Row | undefined;
    if (request.method === 'item/commandExecution/requestApproval' && typeof p?.command === 'string' && p.command.trim()) {
      const context = this.#live.get(id);
      const approvalId = randomUUID();
      this.event(id, { method: 'agentmeter/approval', status: 'pending', approvalId });
      return new Promise(resolve => {
        const timer = setTimeout(() => this.approve(approvalId, 'decline', 'expired'), 55000);
        this.#approvals.set(approvalId, { id: approvalId, runId: id,
          agentId: context?.recorder.alias(p.threadId, 'thread') ?? 'unknown', command: p.command as string,
          reason: typeof p.reason === 'string' ? p.reason : '', expiresAt: new Date(Date.now() + 55000).toISOString(), resolve, timer });
      });
    }
    this.event(id, { method: 'agentmeter/approval', status: 'unsupported', requestMethod: request.method });
    return request.method === 'item/fileChange/requestApproval' ? { result: { decision: 'decline' } }
      : { error: { code: -32601, message: 'This interaction is not supported by AgentMeter yet.' } };
  }
  approve(id: string, decision: 'accept' | 'decline', status = 'answered'): boolean {
    const pending = this.#approvals.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer); this.#approvals.delete(id);
    this.event(pending.runId, { method: 'agentmeter/approval', status, decision, approvalId: id });
    pending.resolve({ result: { decision } }); return true;
  }
  async #stopAll(id: string, reason: string): Promise<void> {
    const context = this.#live.get(id);
    if (!context || context.finishing) return;
    this.event(id, { method: 'agentmeter/issue', status: reason });
    await Promise.all([...context.threads.values()].filter(t => !t.terminal && t.turnAlias).map(t =>
      this.control(id, t.alias, t.turnAlias!, 'interrupt', '', randomUUID()).catch(() => undefined)));
    if (!context.finishing) {
      if (context.deadline) clearTimeout(context.deadline);
      context.deadline = setTimeout(() => { void this.#finish(id, 'disconnected'); }, 15000);
    }
  }
  async #finish(id: string, status: 'completed' | 'interrupted' | 'failed' | 'disconnected'): Promise<void> {
    const context = this.#live.get(id);
    if (!context || context.finishing) return;
    context.finishing = true;
    if (context.deadline) clearTimeout(context.deadline);
    for (const approval of this.#approvals.values()) if (approval.runId === id) this.approve(approval.id, 'decline', 'closed');
    this.event(id, { method: 'agentmeter/run-status', status });
    await context.client.close(); this.#live.delete(id);
  }
  async close(): Promise<void> {
    for (const id of this.#live.keys()) await this.#stopAll(id, 'service-shutdown');
    await Promise.all([...this.#live.keys()].map(id => this.#finish(id, 'disconnected')));
  }
}
