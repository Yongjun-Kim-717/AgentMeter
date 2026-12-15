import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';

export type RequestId = string | number;
export type RpcRequest = { id: RequestId; method: string; params?: unknown };
export type RpcNotification = { method: string; params?: unknown };
export type ServerReply = { result: unknown } | { error: { code: number; message: string } };
export type ClientState = 'new' | 'initializing' | 'ready' | 'closing' | 'closed';
export interface ClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  serverRequestTimeoutMs?: number;
  closeTimeoutMs?: number;
  maxFrameBytes?: number;
  handleServerRequest?: (request: RpcRequest) => Promise<ServerReply>;
}

export class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

/** Newline-delimited JSON-RPC client. No model calls, retries or policy overrides are implicit. */
export class AppServerClient extends EventEmitter {
  #options: ClientOptions;
  #child: ChildProcessWithoutNullStreams | undefined;
  #state: ClientState = 'new';
  #buffer = '';
  #nextId = 0;
  #pending = new Map<RequestId, Pending>();
  #serverPending = new Set<RequestId>();
  #serverTimers = new Set<NodeJS.Timeout>();
  #closePromise: Promise<void> | undefined;
  #processClosed: Promise<void> = Promise.resolve();

  constructor(options: ClientOptions) {
    super();
    this.#options = options;
  }
  get state(): ClientState { return this.#state; }
  get pendingCount(): number { return this.#pending.size; }
  get pid(): number | undefined { return this.#child?.pid; }

  async start(): Promise<unknown> {
    if (this.#state !== 'new') throw new Error('Client can only be started once.');
    this.#state = 'initializing';
    try {
      const child = spawn(this.#options.command, this.#options.args ?? ['app-server', '--listen', 'stdio://'], {
        cwd: this.#options.cwd, env: this.#options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
      });
      this.#child = child;
      this.#processClosed = new Promise(resolve => child.once('close', () => resolve()));
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => this.#receive(chunk));
      // Diagnostics are never protocol input and are not persisted by this transport.
      child.stderr.on('data', (chunk: string) => this.emit('diagnostic', chunk));
      child.stdin.on('error', error => this.#fail(error));
      child.stdout.on('error', error => this.#fail(error));
      child.stderr.on('error', error => this.#fail(error));
      child.on('error', error => this.#fail(error));
      child.once('close', (code, signal) => {
        const expected = this.#state === 'closing' || this.#state === 'closed';
        const truncated = this.#buffer.trim().length > 0;
        this.#state = 'closed';
        this.#rejectAll(new Error(truncated ? 'App Server closed with an incomplete frame.' : 'App Server disconnected.'));
        this.#clearServerRequests();
        this.emit('closed', { code, signal, expected, truncated });
      });
      const response = await this.#sendRequest('initialize', {
        clientInfo: { name: 'agentmeter', title: 'AgentMeter', version: '0.2.0' },
        capabilities: { experimentalApi: true },
      });
      this.#write({ method: 'initialized' });
      this.#state = 'ready';
      return response;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.#state !== 'ready') return Promise.reject(new Error(`Client is not ready (${this.#state}).`));
    return this.#sendRequest(method, params, timeoutMs) as Promise<T>;
  }

  notify(method: string, params?: unknown): void {
    if (this.#state !== 'ready') throw new Error(`Client is not ready (${this.#state}).`);
    this.#write({ method, ...(params === undefined ? {} : { params }) });
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#shutdown();
    return this.#closePromise;
  }

  async #shutdown(): Promise<void> {
    if (this.#state === 'closed' || !this.#child) {
      this.#state = 'closed';
      return;
    }
    this.#state = 'closing';
    this.#rejectAll(new Error('Client is closing.'));
    this.#clearServerRequests();
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child?.kill(), this.#options.closeTimeoutMs ?? 1500);
    try { await this.#processClosed; } finally { clearTimeout(timer); }
  }

  #sendRequest(method: string, params?: unknown, timeoutMs = this.#options.requestTimeoutMs ?? 15_000): Promise<unknown> {
    if (this.#pending.size >= 128) return Promise.reject(new Error('Too many pending requests.'));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Request timed out: ${method}. Outcome is unknown; do not blindly retry.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try { this.#write({ id, method, ...(params === undefined ? {} : { params }) }); }
      catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #write(message: unknown): void {
    if (!this.#child || this.#child.stdin.destroyed || this.#child.stdin.writableEnded) {
      throw new Error('App Server input is closed.');
    }
    const frame = JSON.stringify(message) + '\n';
    const limit = this.#options.maxFrameBytes ?? 4 * 1024 * 1024;
    if (Buffer.byteLength(frame) > limit) throw new Error('Outgoing frame exceeds limit.');
    if (this.#child.stdin.writableLength > limit) throw new Error('App Server input backlog exceeds limit.');
    this.#child.stdin.write(frame);
  }

  #receive(chunk: string): void {
    if (this.#state === 'closed' || this.#state === 'closing') return;
    this.#buffer += chunk;
    const limit = this.#options.maxFrameBytes ?? 4 * 1024 * 1024;
    let newline: number;
    while ((newline = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > limit) { this.#fail(new Error('Incoming frame exceeds limit.')); return; }
      try { this.#dispatch(JSON.parse(line)); }
      catch { this.#fail(new Error('Invalid App Server protocol frame.')); return; }
      if (this.state === 'closing' || this.state === 'closed') return;
    }
    if (Buffer.byteLength(this.#buffer) > limit) this.#fail(new Error('Incomplete frame exceeds limit.'));
  }

  #dispatch(frame: unknown): void {
    if (!isRecord(frame)) throw new Error('Frame must be an object.');
    if (typeof frame.method === 'string') {
      if ('result' in frame || 'error' in frame) throw new Error('Invalid request.');
      if ('id' in frame) {
        if (!isId(frame.id)) throw new Error('Invalid request id.');
        void this.#serverRequest({ id: frame.id, method: frame.method, params: frame.params });
      } else this.emit('notification', { method: frame.method, params: frame.params });
      return;
    }
    if (!isId(frame.id) || (('result' in frame) === ('error' in frame))) throw new Error('Invalid response.');
    if ('error' in frame && (!isRecord(frame.error) || typeof frame.error.code !== 'number' || typeof frame.error.message !== 'string')) {
      throw new Error('Invalid error response.');
    }
    const pending = this.#pending.get(frame.id);
    if (!pending) { this.emit('orphanResponse', { id: frame.id }); return; }
    this.#pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (isRecord(frame.error)) pending.reject(new RpcError(frame.error.code as number, frame.error.message as string));
    else pending.resolve(frame.result);
  }

  async #serverRequest(request: RpcRequest): Promise<void> {
    if (this.#serverPending.has(request.id) || this.#serverPending.size >= 32) {
      this.#fail(new Error('Duplicate or excessive server requests.'));
      return;
    }
    this.#serverPending.add(request.id);
    this.emit('serverRequest', request);
    let timer: NodeJS.Timeout | undefined;
    try {
      const handler = this.#options.handleServerRequest;
      const fallback: ServerReply = { error: { code: -32601, message: 'This client does not support this server request.' } };
      const reply = handler ? await Promise.race([
        Promise.resolve().then(() => handler(request)),
        new Promise<ServerReply>(resolve => {
          timer = setTimeout(() => resolve({ error: { code: -32000, message: 'Client interaction timed out.' } }),
            this.#options.serverRequestTimeoutMs ?? 60_000);
          this.#serverTimers.add(timer);
        }),
      ]) : fallback;
      if (this.#state === 'ready' || this.#state === 'initializing') this.#write({ id: request.id, ...reply });
    } catch {
      if (this.#state === 'ready' || this.#state === 'initializing') {
        try { this.#write({ id: request.id, error: { code: -32603, message: 'Client interaction failed.' } }); }
        catch (error) { this.#fail(error instanceof Error ? error : new Error('Write failed.')); }
      }
    } finally {
      if (timer) { clearTimeout(timer); this.#serverTimers.delete(timer); }
      this.#serverPending.delete(request.id);
    }
  }

  #rejectAll(error: Error): void {
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.#pending.clear();
  }
  #clearServerRequests(): void {
    for (const timer of this.#serverTimers) clearTimeout(timer);
    this.#serverTimers.clear();
    this.#serverPending.clear();
  }
  #fail(error: Error): void {
    if (this.#state === 'closing' || this.#state === 'closed') return;
    this.emit('transportError', error);
    this.#rejectAll(error);
    void this.close();
  }
}
