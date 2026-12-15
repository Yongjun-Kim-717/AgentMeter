import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerClient, RpcError } from '../../../packages/codex-adapter/src/client.ts';
import { findCodex } from '../../../packages/codex-adapter/src/discovery.ts';
import { fingerprint } from '../../../packages/codex-adapter/src/rollout.ts';
import { buildTasks } from '../../../packages/core/src/task-trace.ts';
import type { Store } from '../../../packages/storage/src/store.ts';
import type { InterruptState, InterruptTarget, Row } from '../../../packages/contracts/src/index.ts';

export interface ControlConnection {
  start(): Promise<unknown>;
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  close(): Promise<void>;
}
type Thread = { id: string; turns: { id: string; status: string }[] };
const unavailable = '실행 서버에 연결할 수 없습니다. Codex가 같은 로컬 제어 소켓을 제공해야 합니다. 현재 기록 관측은 계속됩니다.';
export class ControlError extends Error {}

/** Attach only. Never starts/resumes a thread, starts a daemon, or changes Codex settings. */
export class DesktopControl {
  #store: Store; #connect: () => ControlConnection; #confirmMs: number;
  constructor(store: Store, options: { connect?: () => ControlConnection; socket?: string; confirmMs?: number } = {}) {
    this.#store = store; this.#confirmMs = options.confirmMs ?? 4000;
    if (options.socket && !isAbsolute(options.socket)) throw new Error('AGENTMETER_CONTROL_SOCKET must be an absolute local socket path.');
    this.#connect = options.connect ?? (() => new AppServerClient({ command: findCodex(),
      args: ['app-server', 'proxy', ...(options.socket ? ['--sock', options.socket] : [])], requestTimeoutMs: 3000 }));
  }
  #task(runId: string, taskId: string) {
    const run = this.#store.get(runId);
    if (!run || run.mode !== 'observed' || !this.#store.projects().some(p => p.id === run.workspaceId && p.enabled)) throw new ControlError('수집 중인 프로젝트의 관측 세션만 제어할 수 있습니다.');
    const task = buildTasks(this.#store.events(runId)).tasks.find(t => t.summary.id === taskId);
    if (!task) throw new ControlError('요청 기록을 찾을 수 없습니다.');
    return task;
  }
  #history(runId: string, taskId: string) {
    return this.#store.events(runId).filter(e => e.payload.method === 'agentmeter/desktop-interrupt' && e.payload.taskId === taskId)
      .slice(-30).map(e => ({ ...e.payload, at: e.at }));
  }
  async #targets(client: ControlConnection, runId: string, taskId: string) {
    const task = this.#task(runId, taskId);
    const loaded = await client.request<{ data: string[] }>('thread/loaded/list', {});
    if (!Array.isArray(loaded.data) || loaded.data.length > 10000) throw new Error('Unsupported loaded-thread response.');
    const targets: (InterruptTarget & { threadId: string; rawTurnId: string })[] = [];
    for (const id of loaded.data) {
      if (typeof id !== 'string') continue;
      const agentId = fingerprint(id), agent = task.agents.get(agentId);
      if (!agent || agent.kind === 'review') continue;
      const { thread } = await client.request<{ thread: Thread }>('thread/read', { threadId: id, includeTurns: true });
      if (thread.id !== id || !Array.isArray(thread.turns)) throw new Error('Unsupported thread response.');
      for (const turn of thread.turns) {
        const turnId = fingerprint(turn.id);
        // Both the selected request and currently loaded server must identify this exact turn.
        if (turn.status !== 'inProgress' || task.activeTurns.get(agentId)?.get(turnId) !== 'running') continue;
        targets.push({ agentId, turnId, kind: agent.kind, threadId: id, rawTurnId: turn.id });
      }
    }
    return targets;
  }
  async state(runId: string, taskId: string): Promise<InterruptState> {
    this.#task(runId, taskId);
    let client: ControlConnection | undefined;
    try {
      client = this.#connect(); await client.start();
      const targets = await this.#targets(client, runId, taskId);
      return { available: true, message: targets.length ? '동일 실행 서버에서 활성 턴을 확인했습니다. 선택한 에이전트의 현재 턴만 중단합니다.' : '이 요청의 활성 턴이 연결된 서버에서 확인되지 않습니다. 과거 기록이나 다른 서버의 작업은 중단하지 않습니다.',
        targets: targets.map(({ agentId, turnId, kind }) => ({ agentId, turnId, kind })), history: this.#history(runId, taskId) };
    } catch (error) {
      if (error instanceof ControlError) throw error;
      return { available: false, message: unavailable, targets: [], history: this.#history(runId, taskId) };
    } finally { await client?.close(); }
  }
  async interrupt(runId: string, taskId: string, agentId: string, turnId: string, commandId: string): Promise<Row> {
    this.#task(runId, taskId);
    const emit = (status: string) => this.#store.append(runId, [{ key: `desktop-interrupt:${commandId}:${status}`, source: 'service', at: new Date().toISOString(),
      payload: { method: 'agentmeter/desktop-interrupt', operation: 'interrupt', taskId, threadId: agentId, turnId, commandId, status } }]);
    let client: ControlConnection | undefined, sent = false, acknowledged = false;
    try {
      client = this.#connect(); await client.start();
      const target = (await this.#targets(client, runId, taskId)).find(t => t.agentId === agentId && t.turnId === turnId);
      if (!target) throw new ControlError('대상 턴이 이미 종료되었거나 변경됐습니다. 연결 상태를 다시 확인하세요.');
      emit('requested'); sent = true;
      await client.request('turn/interrupt', { threadId: target.threadId, turnId: target.rawTurnId });
      acknowledged = true; emit('acknowledged');
      const deadline = Date.now() + this.#confirmMs;
      do {
        const { thread } = await client.request<{ thread: Thread }>('thread/read', { threadId: target.threadId, includeTurns: true });
        if (thread.id !== target.threadId) throw new Error('Thread identity changed.');
        const actual = thread.turns?.find(t => t.id === target.rawTurnId);
        if (actual?.status === 'interrupted') { emit('interrupted'); return { outcome: 'interrupted', message: 'Codex 실행 서버에서 이 턴의 실제 중단을 확인했습니다.' }; }
        if (actual && ['completed', 'failed'].includes(actual.status)) { emit('finished-before-confirmation'); return { outcome: 'finished-before-confirmation', message: '턴이 종료됐지만 중단 상태는 확인되지 않았습니다.' }; }
        await delay(200);
      } while (Date.now() < deadline);
      emit('unconfirmed'); return { outcome: 'unconfirmed', message: '중단 요청은 접수됐으나 실제 중단은 아직 확인되지 않았습니다. 재전송하지 말고 기록을 확인하세요.' };
    } catch (error) {
      const status = sent && (acknowledged || !(error instanceof RpcError)) ? 'unknown' : 'rejected';
      emit(status);
      return { outcome: status, message: status === 'unknown' ? '연결이 끊겨 중단 결과를 알 수 없습니다. 자동 재전송하지 않습니다.' : error instanceof ControlError ? error.message : error instanceof RpcError ? '실행 서버가 중단 요청을 거절했습니다. 활성 턴을 다시 확인하세요.' : unavailable };
    } finally { await client?.close(); }
  }
}
