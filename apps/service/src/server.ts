import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomInt, randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, relative, extname, isAbsolute } from 'node:path';
import type { Store } from '../../../packages/storage/src/store.ts';
import type { Row, WorkspaceOption, TaskCategory, UsagePeriod } from '../../../packages/contracts/src/index.ts';
import { importRecording, recordings } from '../../../packages/storage/src/recordings.ts';
import { ingestSpool } from '../../../packages/storage/src/spool.ts';
import type { RuntimeManager } from './runtime-manager.ts';
import type { DesktopObserver } from './desktop-observer.ts';
import { ControlError } from './desktop-control.ts';
import type { DesktopControl } from './desktop-control.ts';
import { taskTrace } from '../../../packages/core/src/task-trace.ts';
import { fingerprint } from '../../../packages/codex-adapter/src/rollout.ts';
import { categories,prepareUsage,usageReport } from '../../../packages/core/src/usage-insights.ts';
export interface ServiceOptions { demoTime?:Date; store: Store; manager: RuntimeManager; root: string; workspaces: WorkspaceOption[]; port?: number; observer?: DesktopObserver; desktopControl?: DesktopControl; allowLegacyExecution?: boolean }
class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
async function body(request: IncomingMessage): Promise<Row> {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'JSON 요청만 지원합니다.');
  let length = 0; const chunks: Buffer[] = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 32768) throw new HttpError(413, '요청이 너무 큽니다.');
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Row;
  } catch { throw new HttpError(400, '올바른 JSON 객체가 필요합니다.'); }
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function idempotency(request: IncomingMessage): string {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/u.test(key)) throw new HttpError(400, '유효한 요청 식별자가 필요합니다.');
  return key;
}
const send = (response: ServerResponse, status: number, value: unknown) => {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value));
};
export async function startService(options: ServiceOptions) {
  const { store, manager, root, workspaces } = options;
  const sessions = new Map<string, number>();
  const streams = new Set<ServerResponse>();
  const seen = new Set<string>();
  const interrupting = new Set<string>();
  let origin = ''; let stopping = false; let polling = false; let pollTask: Promise<void> = Promise.resolve();
  const server = createServer((request, response) => { void route(request, response).catch(error => {
    if (response.headersSent) { response.end(); return; }
    send(response, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : '요청 처리에 실패했습니다. 저장된 실행 상태를 확인하세요.' });
  }); });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  async function route(request: IncomingMessage, response: ServerResponse) {
    const expectedHost = new URL(origin).host;
    if (request.headers.host !== expectedHost) throw new HttpError(403, '로컬 호스트가 일치하지 않습니다.');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const url = new URL(request.url ?? '/', origin);
    // Cookies do not isolate ports. Separate local instances must not overwrite each other's session.
    const cookieName = `agentmeter_session_${new URL(origin).port}`;
    const cookieToken = new RegExp(`(?:^|;\\s*)${cookieName}=([a-f0-9]{64})(?:;|$)`, 'u').exec(request.headers.cookie ?? '')?.[1];
    const method = request.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      if (request.headers.origin !== origin || request.headers['x-agentmeter-client'] !== '1') throw new HttpError(403, '동일 출처의 AgentMeter 화면에서 요청하세요.');
    } else if (request.headers.origin && request.headers.origin !== origin) throw new HttpError(403, '다른 출처의 접근을 허용하지 않습니다.');
    if (request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '교차 사이트 접근을 허용하지 않습니다.');
    if (url.pathname === '/api/session' && method === 'POST') {
      await body(request);
      for (const [key, expires] of sessions) if (expires < Date.now()) sessions.delete(key);
      const token = cookieToken && sessions.has(cookieToken) ? cookieToken : randomBytes(32).toString('hex');
      if (!sessions.has(token) && sessions.size >= 100) throw new HttpError(429, '열린 세션이 너무 많습니다.');
      sessions.set(token, Date.now() + 12 * 60 * 60 * 1000);
      response.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=43200`);
      send(response, 200, { ok: true }); return;
    }
    if (url.pathname.startsWith('/api/')) {
      const token = cookieToken;
      if (!token || (sessions.get(token) ?? 0) < Date.now()) throw new HttpError(401, '로컬 세션을 새로 연결하세요.');
      if(options.demoTime&&url.pathname.startsWith('/api/projects')&&method!=='GET')throw new HttpError(403,'예시 화면에서는 프로젝트를 등록할 수 없습니다.');
      const registered=(id:string)=>!options.observer||store.projects().some(p=>p.id===id);
      if(url.pathname==='/api/usage'&&method==='GET'){
        const period=url.searchParams.get('period')??'7d',runId=url.searchParams.get('run'),taskId=url.searchParams.get('task'),reviews=url.searchParams.get('reviews')??'0';
        if(!['today','7d','30d'].includes(period)||!['0','1'].includes(reviews)||taskId!==null&&!/^[a-f0-9]{64}$/u.test(taskId)||taskId&&!runId)throw new HttpError(400,'잘못된 사용량 조회 조건입니다.');
        const runs=store.list().filter(r=>r.mode==='observed'&&registered(r.workspaceId));
        if(runId&&!runs.some(r=>r.id===runId))throw new HttpError(404,'세션을 찾을 수 없습니다.');
        // Explicit archive request only; do not retain raw histories in the live service cache.
        const sources=runs.map(run=>({run,data:prepareUsage(store.events(run.id)),categories:store.taskCategories(run.id)}));
        try{send(response,200,usageReport(sources,new Map(store.projects().map(p=>[p.id,p.name])),{period:period as UsagePeriod,includeReviews:reviews==='1',...(runId?{runId}:{}),...(taskId?{taskId}: {})}));}
        catch{throw new HttpError(404,'요청을 찾을 수 없습니다.');}return;
      }
      const categoryRoute=/^\/api\/runs\/([^/]+)\/tasks\/([a-f0-9]{64})\/category$/u.exec(url.pathname);
      const workRoute=/^\/api\/runs\/([^/]+)\/work$/u.exec(url.pathname);
      if(workRoute&&method==='GET'){
        const run=store.get(workRoute[1]!);if(!run||run.mode!=='observed'||!registered(run.workspaceId))throw new HttpError(404,'세션을 찾을 수 없습니다.');
        const taskId=url.searchParams.get('task');if(taskId&&!/^[a-f0-9]{64}$/u.test(taskId))throw new HttpError(400,'잘못된 요청입니다.');
        const until=url.searchParams.get('until');
        if(until&&(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(until)||!Number.isFinite(Date.parse(until))||Date.parse(until)<600000))throw new HttpError(400,'잘못된 조회 시각입니다.');
        const report=store.work(run.id,taskId??undefined,until?new Date(until):options.demoTime);
        if(!report)throw new HttpError(404,'요청 기록을 찾을 수 없습니다.');
        send(response,200,report);return;
      }
      const budgetRoute=/^\/api\/runs\/([^/]+)\/tasks\/([a-f0-9]{64})\/budget$/u.exec(url.pathname);
      if(budgetRoute&&method==='PATCH'){
        const run=store.get(budgetRoute[1]!);if(!run||run.mode!=='observed'||!registered(run.workspaceId))throw new HttpError(404,'세션을 찾을 수 없습니다.');
        const data=await body(request);
        if(Object.keys(data).length!==1||!('tokens' in data)||data.tokens!==null&&(typeof data.tokens!=='number'||!Number.isSafeInteger(data.tokens)||data.tokens<1000||data.tokens>1000000000))throw new HttpError(400,'예산은 1,000~1,000,000,000 정수 토큰 또는 미설정(null)이어야 합니다.');
        if(!store.task(run.id,budgetRoute[2]!))throw new HttpError(404,'요청 기록을 찾을 수 없습니다.');
        store.saveBudget(run.id,budgetRoute[2]!,data.tokens as number|null);send(response,200,{ok:true});return;
      }
      if(categoryRoute&&method==='PATCH'){
        const run=store.get(categoryRoute[1]!);if(!run||run.mode!=='observed'||!registered(run.workspaceId))throw new HttpError(404,'세션을 찾을 수 없습니다.');
        const data=await body(request);if(Object.keys(data).length!==1||typeof data.category!=='string'||!['auto',...categories].includes(data.category))throw new HttpError(400,'올바른 작업 유형을 선택하세요.');
        if(!store.task(run.id,categoryRoute[2]!))throw new HttpError(404,'요청을 찾을 수 없습니다.');
        store.saveTaskCategory(run.id,categoryRoute[2]!,data.category as TaskCategory|'auto');send(response,200,{ok:true});return;
      }
      if(url.pathname==='/api/projects'&&method==='POST') {
        if(!options.observer)throw new HttpError(409,'자동 관측 모드에서 프로젝트를 등록하세요.');
        const data=await body(request);
        if(typeof data.path!=='string'||!data.path.trim()||data.path.length>2048||!isAbsolute(data.path.trim())||typeof data.name!=='string'||!data.name.trim()||data.name.length>100)throw new HttpError(400,'프로젝트 이름(100자 이내)과 폴더의 절대 경로를 입력하세요.');
        let path:string;
        try { path=await realpath(data.path.trim());if(!(await stat(path)).isDirectory())throw new Error(); }
        catch { throw new HttpError(400,'접근 가능한 프로젝트 폴더를 입력하세요.'); }
        const canonical=process.platform==='win32'?path.toLowerCase():path;
        const id=`project-${fingerprint(canonical)}`;
        if(store.projects().some(p=>p.id===id))throw new HttpError(409,'이미 등록된 프로젝트 폴더입니다.');
        const project={id,name:data.name.trim(),path,enabled:true,createdAt:new Date().toISOString()};
        await options.observer.configure(project);
        send(response,201,{project});return;
      }
      const projectRoute=/^\/api\/projects\/([^/]+)$/u.exec(url.pathname);
      if(projectRoute&&method==='PATCH') {
        if(!options.observer)throw new HttpError(409,'자동 관측 모드가 아닙니다.');
        const project=store.projects().find(p=>p.id===projectRoute[1]);if(!project)throw new HttpError(404,'프로젝트를 찾을 수 없습니다.');
        const data=await body(request);
        if(!Object.keys(data).length||Object.keys(data).some(k=>!['name','enabled'].includes(k))||data.name!==undefined&&(typeof data.name!=='string'||!data.name.trim()||data.name.length>100)||data.enabled!==undefined&&typeof data.enabled!=='boolean')throw new HttpError(400,'프로젝트 이름 또는 수집 여부를 확인하세요.');
        const updated={...project,...(typeof data.name==='string'?{name:data.name.trim()}:{}),...(typeof data.enabled==='boolean'?{enabled:data.enabled}:{})};
        await options.observer.configure(updated);send(response,200,{project:updated});return;
      }
      const sessionRoute=/^\/api\/runs\/([^/]+)\/preferences$/u.exec(url.pathname);
      if(sessionRoute&&method==='PATCH') {
        const run=store.get(sessionRoute[1]!);if(!run||run.mode!=='observed'||!registered(run.workspaceId))throw new HttpError(404,'세션을 찾을 수 없습니다.');
        const data=await body(request);
        if(!Object.keys(data).length||Object.keys(data).some(k=>!['displayTitle','pinned','archived'].includes(k))||data.displayTitle!==undefined&&(typeof data.displayTitle!=='string'||data.displayTitle.length>160)||['pinned','archived'].some(k=>data[k]!==undefined&&typeof data[k]!=='boolean'))throw new HttpError(400,'세션 이름(160자 이내), 고정 또는 보관 여부를 확인하세요.');
        const prefs={...store.preferences(run.id),...data};if(typeof data.displayTitle==='string')prefs.displayTitle=data.displayTitle.trim();
        store.savePreferences(run.id,prefs);send(response,200,{ok:true});return;
      }
      if (url.pathname === '/api/state' && method === 'GET') {
        const allRuns=store.list(),visible=allRuns.filter(run => run.mode !== 'observed' || registered(run.workspaceId));
        const progress=Object.fromEntries(visible.filter(r=>r.mode==='observed').map(r=>[r.id,store.progress(r.id)]));
        send(response, 200, { runs: visible, progress, cursor: store.cursor(), workspaces: options.observer?store.projects().map(p=>({id:p.id,name:p.name,path:p.path})):workspaces, projects:options.observer?.projects()??[], recordings,
          monitor: options.observer?.status() ?? null,
          approvals: manager.approvals(), results: manager.results(), activeRunIds: allRuns.filter(run => manager.isLive(run.id)).map(run => run.id),
          limits: { seconds: 180, usageReports: 10, children: 1 } }); return;
      }
      const trace = /^\/api\/runs\/([^/]+)\/trace$/u.exec(url.pathname);
      if (trace && method === 'GET') {
        const run=store.get(trace[1]!);
        if (!run || run.mode!=='observed' || !registered(run.workspaceId)) throw new HttpError(404,'관측 작업을 찾을 수 없습니다.');
        const task=url.searchParams.get('task'), agent=url.searchParams.get('agent'), before=url.searchParams.get('before');
        if ([task,agent].some(v=>v!==null&&!/^[a-f0-9]{64}$/u.test(v)) || before!==null&&!/^[1-9]\d{0,14}$/u.test(before)) throw new HttpError(400,'잘못된 기록 조회 조건입니다.');
        try { send(response,200,taskTrace(store.events(run.id),{...(task?{taskId:task}:{}),...(agent?{agentId:agent}:{}),...(before?{before:Number(before)}:{}),reviews:url.searchParams.get('reviews')==='1'})); }
        catch { throw new HttpError(404,'요청 또는 이전 기록 위치를 찾을 수 없습니다.'); }
        return;
      }
      if (url.pathname === '/api/events' && method === 'GET') {
        const raw = String(request.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0');
        if (!/^\d{1,15}$/u.test(raw)) throw new HttpError(400, '잘못된 이벤트 커서입니다.');
        let cursor = Number(raw);
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        streams.add(response);
        response.write('retry: 1500\n\n');
        if (cursor > store.cursor()) { cursor = store.cursor(); response.write(`id: ${cursor}\nevent: reset\ndata: {}\n\n`); }
        const flush = () => {
          if (response.destroyed || response.writableLength > 256000) { response.end(); return; }
          const changes = store.changes(cursor, 201);
          // SSE invalidates snapshots; it is not the event archive. Old clients should
          // reload current state instead of spending minutes replaying historical invalidations.
          if (changes.length > 200) {
            cursor = store.cursor();
            response.write(`id: ${cursor}\nevent: reset\ndata: {}\n\n`);
            return;
          }
          for (const change of changes) {
            cursor = change.cursor;
            if (!response.write(`id: ${cursor}\nevent: change\ndata: ${JSON.stringify(change)}\n\n`)) break;
          }
        };
        flush();
        const timer = setInterval(flush, 300);
        const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 15000);
        response.on('close', () => { clearInterval(timer); clearInterval(heartbeat); streams.delete(response); });
        return;
      }
      if (url.pathname === '/api/recordings' && method === 'POST') {
        const data = await body(request);
        if (!recordings.some(r => r.id === data.id)) throw new HttpError(400, '기록을 선택하세요.');
        const id = await importRecording(store, root, String(data.id)); send(response, 200, { runId: id }); return;
      }
      if (url.pathname === '/api/runs' && method === 'POST') {
        if (!options.allowLegacyExecution) throw new HttpError(409, '관측 전용입니다. 작업은 Codex 앱에서 시작하세요.');
        const data = await body(request), key = idempotency(request);
        const workspace = workspaces.find(w => w.id === data.workspaceId);
        if (!workspace || typeof data.prompt !== 'string' || !data.prompt.trim() || data.prompt.length > 16000
          || !['read-only', 'workspace-write'].includes(String(data.sandbox))) throw new HttpError(400, '작업 폴더, 권한, 요청 내용을 확인하세요.');
        const threshold = typeof data.threshold === 'number' && Number.isSafeInteger(data.threshold) && data.threshold >= 1000 && data.threshold <= 1000000000 ? data.threshold : 200000;
        const hash = digest(['start', workspace.id, data.sandbox, data.prompt, threshold]);
        let previous: Row | null;
        try { previous = store.command(key, hash); } catch { throw new HttpError(409, '같은 요청 식별자에 다른 내용이 전달됐습니다.'); }
        if (previous) { send(response, 200, previous); return; }
        if (store.list().some(run => manager.isLive(run.id))) throw new HttpError(409, '현재 실행이 끝난 뒤 새 실행을 시작하세요.');
        const id = randomUUID();
        store.transaction(() => {
          store.create({ id, title: `새 실행 · ${new Date().toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour12: false })}`,
            mode: 'live', workspaceId: workspace.id, createdAt: new Date().toISOString(), threshold });
          store.reserve(key, 'start', hash, id); store.finishCommand(key, { runId: id, outcome: 'accepted' });
        });
        void manager.start(id, workspace, data.prompt, data.sandbox as 'read-only' | 'workspace-write').catch(() => undefined);
        send(response, 202, { runId: id, outcome: 'accepted' }); return;
      }
      const desktopInterrupt = /^\/api\/runs\/([^/]+)\/tasks\/([a-f0-9]{64})\/interrupt$/u.exec(url.pathname);
      if (desktopInterrupt && ['GET', 'POST'].includes(method)) {
        if (!options.desktopControl) throw new HttpError(409, '실행 서버 연결 기능이 없습니다.');
        const [, id, taskId] = desktopInterrupt;
        if (method === 'GET') {
          try { send(response, 200, await options.desktopControl.state(id!, taskId!)); }
          catch (error) { if (error instanceof ControlError) throw new HttpError(409, error.message); throw error; }
          return;
        }
        const data = await body(request), key = idempotency(request);
        if (Object.keys(data).some(k => !['agentId', 'turnId'].includes(k)) || ![data.agentId, data.turnId].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v))) throw new HttpError(400, '중단 대상을 확인하세요.');
        const hash = digest(['desktop-interrupt', id, taskId, data.agentId, data.turnId]);
        let previous: Row | null;
        try { previous = store.command(key, hash); } catch { throw new HttpError(409, '요청 식별자가 재사용됐습니다.'); }
        if (previous) { send(response, 200, previous); return; }
        if (!store.get(id!) || !registered(store.get(id!)!.workspaceId)) throw new HttpError(404, '세션을 찾을 수 없습니다.');
        if (interrupting.has(id!)) throw new HttpError(409, '이 세션의 중단 결과를 확인 중입니다.');
        interrupting.add(id!);
        store.reserve(key, 'desktop-interrupt', hash, id!);
        try {
          const result = await options.desktopControl.interrupt(id!, taskId!, String(data.agentId), String(data.turnId), key);
          store.finishCommand(key, result); send(response, 200, result);
        } catch (error) {
          const result = { outcome: 'rejected', message: error instanceof ControlError ? error.message : '중단 대상을 확인할 수 없습니다.' };
          store.finishCommand(key, result); send(response, 409, result);
        } finally { interrupting.delete(id!); }
        return;
      }
      const control = /^\/api\/runs\/([^/]+)\/control$/u.exec(url.pathname);
      if (control && method === 'POST') {
        if (!options.allowLegacyExecution) throw new HttpError(409, '관측 전용입니다. 실행 제어는 Codex 앱에서 하세요.');
        const id = control[1]!, data = await body(request), key = idempotency(request);
        const run = store.get(id);
        if (!run) throw new HttpError(404, '실행을 찾을 수 없습니다.');
        if (run.mode !== 'live') throw new HttpError(409, '저장 기록에서는 실행 제어를 사용할 수 없습니다.');
        if (!['interrupt', 'steer'].includes(String(data.operation)) || typeof data.agentId !== 'string' || typeof data.turnId !== 'string'
          || (data.operation === 'steer' && (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 16000))) throw new HttpError(400, '대상과 지시 내용을 확인하세요.');
        const hash = digest([id, data.agentId, data.turnId, data.operation, data.text ?? '']);
        let previous: Row | null;
        try { previous = store.command(key, hash); } catch { throw new HttpError(409, '요청 식별자가 재사용됐습니다.'); }
        if (previous) { send(response, 200, previous); return; }
        store.reserve(key, String(data.operation), hash, id);
        try {
          const result = await manager.control(id, data.agentId, data.turnId, data.operation as 'interrupt' | 'steer', String(data.text ?? ''), key);
          store.finishCommand(key, result); send(response, 200, result);
        } catch {
          const result = { runId: id, outcome: 'rejected', message: '활성 턴 또는 제어 지원 상태를 확인하세요.' };
          store.finishCommand(key, result); send(response, 409, result);
        }
        return;
      }
      const approval = /^\/api\/approvals\/([^/]+)$/u.exec(url.pathname);
      if (approval && method === 'POST') {
        if (!options.allowLegacyExecution) throw new HttpError(409, '승인은 Codex 앱에서 처리하세요.');
        const data = await body(request);
        if (!['accept', 'decline'].includes(String(data.decision))) throw new HttpError(400, '승인 또는 거절을 선택하세요.');
        if (!manager.approve(approval[1]!, data.decision as 'accept' | 'decline')) throw new HttpError(409, '이미 응답했거나 만료된 승인입니다.');
        send(response, 200, { ok: true }); return;
      }
      throw new HttpError(404, 'API 경로를 찾을 수 없습니다.');
    }
    if (!['GET', 'HEAD'].includes(method)) throw new HttpError(405, '지원하지 않는 요청 방식입니다.');
    const base = resolve(root, 'apps/web/dist');
    let pathname: string;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, '잘못된 경로입니다.'); }
    const file = resolve(base, pathname === '/' ? 'index.html' : '.' + pathname);
    const path = relative(base, file);
    if (path.startsWith('..') || isAbsolute(path)) throw new HttpError(403, '허용되지 않은 파일입니다.');
    const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
    if (!mime[extname(file)]) throw new HttpError(404, '파일을 찾을 수 없습니다.');
    try { const content = await readFile(file); response.writeHead(200, { 'Content-Type': mime[extname(file)]!, 'Cache-Control': 'no-cache' }); response.end(method === 'HEAD' ? undefined : content); }
    catch { throw new HttpError(404, '화면 빌드가 없습니다. npm run build를 먼저 실행하세요.'); }
  }
  store.recover();
  // On some Windows hosts the OS assigns port 0 a low port rejected by fetch.
  // Bind directly in the dynamic range so another process cannot race a probe.
  const requested=options.port??4317;
  for(let attempt=0;;attempt++){
    const port=requested===0?randomInt(49152,65536):requested;
    try{
      await new Promise<void>((resolveListen,reject)=>{
        const ready=()=>{server.off('error',failed);resolveListen();};
        const failed=(error:Error)=>{server.off('listening',ready);reject(error);};
        server.once('error',failed);
        server.once('listening',ready);
        server.listen(port,'127.0.0.1');
      });
      break;
    }catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(requested!==0||attempt>=31||(code!=='EADDRINUSE'&&code!=='EACCES'))throw error;
    }
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address.');
  origin = `http://127.0.0.1:${address.port}`;
  options.observer?.start();
  const poll = () => {
    if (stopping || polling || !options.allowLegacyExecution) return;
    polling = true;
    pollTask = ingestSpool(store, resolve(root, 'data/hook-spool'), seen).then(() => undefined).catch(() => {
      // Keep the service available; surface collection failure without exposing raw content.
      for (const run of store.list().filter(r => manager.isLive(r.id))) manager.event(run.id, { method: 'agentmeter/issue', status: 'spool-unavailable' });
    }).finally(() => { polling = false; });
  };
  poll(); const timer = setInterval(poll, 1000);
  return { origin, server, close: async () => {
    stopping = true; clearInterval(timer); await pollTask; await options.observer?.close(); await manager.close();
    if(options.allowLegacyExecution) await ingestSpool(store, resolve(root, 'data/hook-spool'), seen).catch(() => undefined);
    for (const response of streams) response.end();
    const closing = new Promise<void>((resolvePromise, reject) => server.close(error => error ? reject(error) : resolvePromise()));
    server.closeIdleConnections(); await closing;
  } };
}
