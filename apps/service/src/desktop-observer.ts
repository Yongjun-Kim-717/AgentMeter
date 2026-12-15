import { open, readdir, stat as fileStat } from 'node:fs/promises';
import { protectContext } from '../../../packages/codex-adapter/src/privacy.ts';
import { join, basename, resolve } from 'node:path';
import type { Store } from '../../../packages/storage/src/store.ts';
import type { EventInput, MonitorStatus, ObservedProject, ProjectView, Row, RunInfo } from '../../../packages/contracts/src/index.ts';
import { belongsToWorkspace, fingerprint, initialRolloutState, metadata, metaEvent, projectRolloutRow } from '../../../packages/codex-adapter/src/rollout.ts';
import type { RolloutMeta, RolloutState } from '../../../packages/codex-adapter/src/rollout.ts';
import { compressedWindow, openCompressedRollout } from './compressed-rollout.ts';
import type { RolloutReader } from './compressed-rollout.ts';
const CHUNK = 1024 * 1024, MAX_LINE = 16 * CHUNK, BUDGET = 32 * CHUNK;
interface Source { path: string; key: string; meta: RolloutMeta }
interface Checkpoint extends Row { offset: number; anchor: string; state: RolloutState; skipping?: boolean; incomplete?: boolean; damaged?: boolean; lastEventAt?: string }
async function anchor(handle: RolloutReader, offset: number): Promise<string> {
  const buffer = Buffer.alloc(Math.min(128, offset));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset - buffer.length);
  return fingerprint(buffer.subarray(0, bytesRead).toString('base64'));
}
async function inventory(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await inventory(path));
    else if (entry.isFile() && entry.name.startsWith('rollout-') && /\.jsonl(?:\.zst)?$/u.test(entry.name)) files.push(path);
  }
  return files;
}
/** Never spawns Codex, sends commands, registers hooks or writes to the Codex directory. */
export class DesktopObserver {
  #mode:'metadata'|'masked';
  #store: Store; #directory: string; #workspace: string;
  #sources = new Map<string, Source>(); #ignored = new Set<string>();
  #lastInventory = 0; #polling: Promise<void> | undefined; #timer: NodeJS.Timeout | undefined;
  #status: MonitorStatus;
  #projectStatus = new Map<string, MonitorStatus>();
  constructor(store: Store, directory: string, workspace: string, mode:'metadata'|'masked'='masked') {
    this.#mode=mode;
    this.#store = store; this.#directory = directory; this.#workspace = workspace;
    this.#status = { contentMode:mode, state: 'scanning', workspace, sessions: 0, lastScanAt: null, lastEventAt: null, issues: [], intervalMs: 1000 };
    if (!store.projects().some(p=>p.id===this.workspaceId())) store.saveProject({id:this.workspaceId(),name:basename(workspace)||workspace,path:resolve(workspace),enabled:true,createdAt:new Date().toISOString()});
  }
  projects(): ProjectView[] { return this.#store.projects().map(p=>({...p,monitor:structuredClone(this.#projectStatus.get(p.id)??{...this.#status,workspace:p.path,sessions:0,lastEventAt:null,state:p.enabled?'scanning':'paused'})})); }
  async configure(project: ObservedProject): Promise<void> {
    await this.#polling;
    this.#store.saveProject(project); this.#lastInventory=0;
    await this.poll();
  }
  status(): MonitorStatus { return structuredClone(this.#status); }
  workspaceId(): string { return `project-${fingerprint(process.platform === 'win32' ? this.#workspace.toLowerCase() : this.#workspace)}`; }
  start(): void { this.#timer = setInterval(() => { void this.poll(); }, 1000); void this.poll(); }
  async close(): Promise<void> { clearInterval(this.#timer); await this.#polling; }
  poll(): Promise<void> { this.#polling ??= this.#scan().finally(() => { this.#polling = undefined; }); return this.#polling; }
  async #scan(): Promise<void> {
    const issues = new Set<string>();
    const projects=this.#store.projects().sort((a,b)=>b.path.length-a.path.length);
    const owner=(cwd:string)=>projects.find(p=>belongsToWorkspace(cwd,p.path));
    const statuses=new Map(projects.map(p=>[p.id,{state:p.enabled?'watching':'paused',workspace:p.path,sessions:0,lastScanAt:p.enabled?new Date().toISOString():this.#projectStatus.get(p.id)?.lastScanAt??null,lastEventAt:this.#projectStatus.get(p.id)?.lastEventAt??null,issues:[],intervalMs:1000} as MonitorStatus]));
    try {
      if (Date.now() - this.#lastInventory > 5000) {
        const discovered = await inventory(this.#directory),plain=new Set(discovered);
        const paths=discovered.filter(path=>!path.endsWith('.zst')||!plain.has(path.slice(0,-4)));
        for (const path of paths) {
          if (this.#sources.has(path) || this.#ignored.has(path)) continue;
          if(path.endsWith('.zst')) {
            try {
              const {data}=await compressedWindow(path,0,CHUNK,true),end=data.indexOf(10);
              if(end<0){issues.add('압축 세션 메타데이터 기록을 기다리는 중입니다.');continue;}
              const meta=metadata(JSON.parse(data.subarray(0,end).toString('utf8')));
              if(meta)this.#sources.set(path,{path,meta,key:fingerprint(path.slice(0,-4))});else this.#ignored.add(path);
            }catch{issues.add('일부 압축 세션 메타데이터를 해석하지 못했습니다.');}
            continue;
          }
          const handle = await open(path, 'r');
          try {
            let buffer = Buffer.alloc(0), end = -1;
            while (buffer.length < CHUNK && end < 0) {
              const part = Buffer.alloc(16384); const { bytesRead } = await handle.read(part);
              if (!bytesRead) break;
              buffer = Buffer.concat([buffer, part.subarray(0, bytesRead)]); end = buffer.indexOf(10);
            }
            if (end < 0) { issues.add('세션 메타데이터 기록을 기다리는 중입니다.'); continue; }
            const meta = metadata(JSON.parse(buffer.subarray(0, end).toString('utf8')));
            if (meta) this.#sources.set(path, { path, meta, key: fingerprint(path) });
            else this.#ignored.add(path);
          } catch { issues.add('일부 세션 메타데이터를 해석하지 못했습니다.'); }
          finally { await handle.close(); }
        }
        const available = new Set(paths);
        for (const path of this.#sources.keys()) if (!available.has(path)) this.#sources.delete(path);
        this.#lastInventory = Date.now();
      }
      const byId = new Map([...this.#sources.values()].map(source => [source.meta.id, source]));
      const selected: { source: Source; root: Source; project: ObservedProject }[] = [];
      for (const source of this.#sources.values()) {
        let root = source; const visited = new Set<string>();
        while (root.meta.parent && byId.has(root.meta.parent) && !visited.has(root.meta.id)) {
          visited.add(root.meta.id); root = byId.get(root.meta.parent)!;
        }
        if (root.meta.parent) {
          const project=owner(root.meta.cwd);
          if (project?.enabled) statuses.get(project.id)!.issues.push('부모 기록을 찾지 못한 에이전트는 작업 합계에서 제외했습니다.');
          continue;
        }
        const project=owner(root.meta.cwd); if(!project)continue;
        this.#store.assignProject(`desktop-${fingerprint(root.meta.id)}`,project.id);
        if(!project.enabled)continue;
        selected.push({ source, root, project });
        statuses.get(project.id)!.sessions++;
      }
      this.#status.sessions = selected.length;
      for (const { source, root, project } of selected) {
        const info: RunInfo = { id: `desktop-${fingerprint(root.meta.id)}`, title: `Codex 작업 · ${root.meta.at.slice(0,10)} · ${fingerprint(root.meta.id).slice(0,6)}`,
          mode: 'observed', workspaceId: project.id, createdAt: root.meta.at, threshold: 0 };
        const status=statuses.get(project.id)!,localIssues=new Set<string>();
        try { await this.#tail(source, info, localIssues); }
        catch { localIssues.add('일부 기록을 읽거나 저장하지 못했습니다. 기존 수치는 보존되며 다음 주기에 재시도합니다.'); }
        status.issues.push(...localIssues);
        const last=this.#store.get(info.id)?.lastSeenAt;
        if(last&&(!status.lastEventAt||last>status.lastEventAt))status.lastEventAt=last;
      }
      this.#status.state = issues.size ? 'degraded' : 'watching';
      this.#status.lastScanAt = new Date().toISOString();
    } catch { this.#status.state = 'unavailable'; issues.add('Codex 세션 폴더에 접근할 수 없습니다. 경로와 읽기 권한을 확인하세요.'); }
    for(const status of statuses.values()) if(status.state!=='paused') {
      status.issues=[...new Set([...status.issues,...issues])];
      status.state=this.#status.state==='unavailable'?'unavailable':status.issues.length?'degraded':'watching';
    }
    this.#projectStatus=statuses;
    this.#status.issues = [...new Set([...issues,...[...statuses.values()].flatMap(s=>s.issues)])];
    if(this.#status.state!=='unavailable')this.#status.state=projects.every(p=>!p.enabled)?'paused':this.#status.issues.length?'degraded':'watching';
  }
  async #tail(source: Source, info: RunInfo, issues: Set<string>): Promise<void> {
    const compressed=source.path.endsWith('.zst');
    let cp = this.#store.checkpoint(source.key) as Checkpoint | null;
    if(cp?.contextVersion!==1)cp=null;
    const physical=compressed?await fileStat(source.path):null;
    const stamp=physical?`${physical.size}:${physical.mtimeMs}`:null;
    if(compressed&&cp?.compressedComplete===true&&cp.compressedStamp===stamp){
      if(cp.damaged)issues.add('해석할 수 없거나 큰 기록 행이 있어 일부 정보가 누락될 수 있습니다.');
      return;
    }
    let handle:RolloutReader=compressed?await openCompressedRollout(source.path,cp?.offset??0,BUDGET):await open(source.path, 'r');
    try {
      let stat = await handle.stat();
      // Re-read once on upgrade; old ledger keys deduplicate, companion context is backfilled.
      if (cp?.contextVersion !== 1) cp = null;
      if (cp && (stat.size < cp.offset || await anchor(handle, cp.offset) !== cp.anchor)) {
        // Re-read with stable ordinal identities. Changed historical events fail closed in Store.
        cp = null;
        if(compressed){await handle.close();handle=await openCompressedRollout(source.path,0,BUDGET);stat=await handle.stat();}
      }
      let offset = cp?.offset ?? 0;
      if (cp?.damaged) issues.add('해석할 수 없거나 큰 기록 행이 있어 일부 정보가 누락될 수 있습니다.');
      if (cp?.lastEventAt && (!this.#status.lastEventAt || cp.lastEventAt > this.#status.lastEventAt)) this.#status.lastEventAt = cp.lastEventAt;
      if (offset === stat.size && cp && !compressed) return;
      const state = structuredClone(cp?.state ?? initialRolloutState());
      const events: EventInput[] = cp ? [] : [metaEvent(source.meta, source.key)];
      let pending = Buffer.alloc(0), position = offset, lineStart = offset, skip = cp?.skipping ?? false, damaged = cp?.damaged ?? false;
      while (position < stat.size && position - (cp?.offset ?? 0) < BUDGET) {
        const buffer = Buffer.alloc(Math.min(CHUNK, stat.size - position));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)]);
        let end: number;
        while ((end = pending.indexOf(10)) >= 0) {
          const next = lineStart + end + 1;
          if (!skip && end <= MAX_LINE) {
            try { for(const e of projectRolloutRow(JSON.parse(pending.subarray(0, end).toString('utf8')), source.meta, state, source.key, lineStart))events.push(protectContext(e,this.#mode)); }
            catch { damaged = true; issues.add('해석할 수 없는 기록 행을 건너뛰었습니다. 일부 정보가 누락될 수 있습니다.'); }
          }
          if (end > MAX_LINE) damaged = true;
          skip = false; pending = pending.subarray(end + 1); lineStart = next; offset = next;
        }
        if (pending.length > MAX_LINE) {
          issues.add('크기가 큰 기록 행을 건너뛰었습니다. 일부 정보가 누락될 수 있습니다.');
          damaged = true; skip = true; lineStart += pending.length; pending = Buffer.alloc(0); offset = position;
        }
      }
      // Incomplete UTF-8 / JSON lines are deliberately re-read on the next poll.
      if (skip) offset = position;
      if (offset > (cp?.offset ?? 0) || !cp || compressed) this.#store.ingestSource(info, source.key,
        { offset, anchor: await anchor(handle, offset), state, skipping: skip, damaged, contextVersion: 1, compressedStamp:stamp,compressedComplete:compressed&&offset===stat.size,lastEventAt: events.at(-1)?.at ?? cp?.lastEventAt ?? source.meta.at }, events);
      if (events.length) {
        const last = events.at(-1)!.at;
        if (!this.#status.lastEventAt || last > this.#status.lastEventAt) this.#status.lastEventAt = last;
      }
      if (position < stat.size) issues.add('기존 기록을 순서대로 읽고 있습니다.');
    } finally { await handle.close(); }
  }
}
