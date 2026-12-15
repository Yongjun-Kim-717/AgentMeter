import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { EventInput, ObservedProject, SessionPreferences, TaskCategory, Row, RunInfo, RunView, StoredEvent } from '../../contracts/src/index.ts';
import { projectRun } from '../../core/src/project.ts';
import { LiveProjection } from './live-projection.ts';

export class Store {
  #db: DatabaseSync;
  #live: LiveProjection;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;');
    const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version);
    if (version > 6) { this.#db.close(); throw new Error('Unsupported database version.'); }
    this.#db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, info TEXT NOT NULL, snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id),
        event_key TEXT NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(run_id,event_key));
      CREATE INDEX IF NOT EXISTS events_by_run ON events(run_id,seq);
      CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, kind TEXT NOT NULL, request_hash TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_checkpoints(id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_preferences(run_id TEXT PRIMARY KEY REFERENCES runs(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_categories(run_id TEXT NOT NULL REFERENCES runs(id),task_id TEXT NOT NULL,category TEXT NOT NULL,PRIMARY KEY(run_id,task_id));
      CREATE TABLE IF NOT EXISTS task_budgets(run_id TEXT NOT NULL REFERENCES runs(id),task_id TEXT NOT NULL,tokens INTEGER NOT NULL,PRIMARY KEY(run_id,task_id));
      PRAGMA user_version=6; COMMIT;`);
    this.#live=new LiveProjection(this.#db);
  }
  close(): void { this.#db.close(); }
  projectionStats(){return {...this.#live.stats};}
  progress(id:string){return this.#live.progress(id);}
  task(id:string,taskId?:string){return this.#live.task(id,taskId);}
  work(id:string,taskId?:string,now?:Date){return this.#live.work(id,taskId,task=>this.budget(id,task),now);}
  budget(id:string,taskId:string):number|null {const row=this.#db.prepare('SELECT tokens FROM task_budgets WHERE run_id=? AND task_id=?').get(id,taskId);return row?Number(row.tokens):null;}
  saveBudget(id:string,taskId:string,tokens:number|null):void {
    if(tokens===null)this.#db.prepare('DELETE FROM task_budgets WHERE run_id=? AND task_id=?').run(id,taskId);
    else this.#db.prepare('INSERT INTO task_budgets VALUES(?,?,?) ON CONFLICT(run_id,task_id) DO UPDATE SET tokens=excluded.tokens').run(id,taskId,tokens);
  }
  transaction<T>(action: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const value = action(); this.#db.exec('COMMIT'); return value; }
    catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  create(info: RunInfo): void {
    this.#db.prepare('INSERT INTO runs(id,info,snapshot) VALUES(?,?,?)').run(info.id, JSON.stringify(info), JSON.stringify(projectRun(info, [])));
  }
  projects(): ObservedProject[] { return this.#db.prepare('SELECT data FROM projects ORDER BY rowid').all().map(row=>JSON.parse(String(row.data)) as ObservedProject); }
  saveProject(project: ObservedProject): void { this.#db.prepare('INSERT INTO projects VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(project.id,JSON.stringify(project)); }
  taskCategories(id:string):Record<string,TaskCategory> { return Object.fromEntries(this.#db.prepare('SELECT task_id,category FROM task_categories WHERE run_id=?').all(id).map(row=>[String(row.task_id),String(row.category) as TaskCategory])); }
  saveTaskCategory(id:string,taskId:string,category:TaskCategory|'auto'):void {
    if(category==='auto')this.#db.prepare('DELETE FROM task_categories WHERE run_id=? AND task_id=?').run(id,taskId);
    else this.#db.prepare('INSERT INTO task_categories VALUES(?,?,?) ON CONFLICT(run_id,task_id) DO UPDATE SET category=excluded.category').run(id,taskId,category);
  }
  preferences(id: string): SessionPreferences {
    const row=this.#db.prepare('SELECT data FROM session_preferences WHERE run_id=?').get(id);
    return row?JSON.parse(String(row.data)) as SessionPreferences:{displayTitle:'',pinned:false,archived:false};
  }
  savePreferences(id: string, prefs: SessionPreferences): void { this.#db.prepare('INSERT INTO session_preferences VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET data=excluded.data').run(id,JSON.stringify(prefs)); }
  assignProject(id: string, workspaceId: string): void {
    const row=this.#db.prepare('SELECT info,snapshot FROM runs WHERE id=?').get(id); if(!row)return;
    const info=JSON.parse(String(row.info)) as RunInfo; if(info.workspaceId===workspaceId)return;
    info.workspaceId=workspaceId;const snapshot=JSON.parse(String(row.snapshot)) as RunView;snapshot.workspaceId=workspaceId;
    this.#db.prepare('UPDATE runs SET info=?,snapshot=? WHERE id=?').run(JSON.stringify(info),JSON.stringify(snapshot),id);
  }
  list(): RunView[] { return this.#db.prepare("SELECT snapshot,session_preferences.data AS prefs FROM runs LEFT JOIN session_preferences ON runs.id=session_preferences.run_id ORDER BY COALESCE(json_extract(snapshot,'$.lastSeenAt'),json_extract(info,'$.createdAt')) DESC").all().map(row => ({...JSON.parse(String(row.snapshot)),...(row.prefs?JSON.parse(String(row.prefs)): {})}) as RunView); }
  get(id: string): RunView | null {
    const row = this.#db.prepare('SELECT snapshot FROM runs WHERE id=?').get(id);
    return row ? {...JSON.parse(String(row.snapshot)),...this.preferences(id)} as RunView : null;
  }
  events(id: string): StoredEvent[] {
    return this.#db.prepare('SELECT seq,event_key,source,at,payload FROM events WHERE run_id=? ORDER BY seq').all(id).map(row => ({
      seq: Number(row.seq), key: String(row.event_key), source: String(row.source), at: String(row.at), payload: JSON.parse(String(row.payload)) as Row,
    }));
  }
  append(id: string, events: EventInput[]): RunView {
    return this.transaction(() => this.#append(id, events));
  }
  createWithEvents(info: RunInfo, events: EventInput[]): RunView {
    return this.transaction(() => { this.create(info); return this.#append(info.id, events); });
  }
  checkpoint(id: string): Row | null {
    const row = this.#db.prepare('SELECT checkpoint FROM source_checkpoints WHERE id=?').get(id);
    return row ? JSON.parse(String(row.checkpoint)) as Row : null;
  }
  /** A crash can never advance the file offset without committing the corresponding events. */
  ingestSource(info: RunInfo, id: string, checkpoint: Row, events: EventInput[]): void {
    this.transaction(() => {
      if (!this.get(info.id)) this.create(info);
      if (events.length) this.#append(info.id, events);
      this.#db.prepare('INSERT INTO source_checkpoints VALUES(?,?) ON CONFLICT(id) DO UPDATE SET checkpoint=excluded.checkpoint')
        .run(id, JSON.stringify(checkpoint));
    });
  }
  #append(id: string, events: EventInput[]): RunView {
      const row = this.#db.prepare('SELECT info,snapshot FROM runs WHERE id=?').get(id);
      if (!row) throw new Error('Run not found.');
      const insert = this.#db.prepare('INSERT INTO events(run_id,event_key,source,at,payload) VALUES(?,?,?,?,?) ON CONFLICT(run_id,event_key) DO NOTHING');
      const added:StoredEvent[]=[];
      for (const event of events) {
        const payload = JSON.stringify(event.payload);
        if (payload.length > 65536) throw new Error('Event too large.');
        const existing = this.#db.prepare('SELECT source,payload FROM events WHERE run_id=? AND event_key=?').get(id, event.key);
        if (existing && (existing.payload !== payload || existing.source !== event.source)) throw new Error('Conflicting event identity.');
        if(existing)continue;
        const result=insert.run(id, event.key, event.source, event.at, payload);
        if(result.changes)added.push({...event,seq:Number(result.lastInsertRowid)});
      }
      const info=JSON.parse(String(row.info)) as RunInfo;
      if(!added.length)return JSON.parse(String(row.snapshot)) as RunView;
      let snapshot:RunView;
      if(info.mode==='observed')snapshot=this.#live.apply(info,JSON.parse(String(row.snapshot)),added,()=>this.events(id));
      else{const all=this.events(id);if(all.length>15000)throw new Error('Run event limit reached.');snapshot=projectRun(info,all);}
      this.#db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(snapshot), id);
      return snapshot;
  }
  changes(after: number, limit = 200): { cursor: number; runId: string }[] {
    return this.#db.prepare('SELECT seq,run_id FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(after, limit)
      .map(row => ({ cursor: Number(row.seq), runId: String(row.run_id) }));
  }
  cursor(): number { return Number(this.#db.prepare('SELECT COALESCE(MAX(seq),0) AS cursor FROM events').get()?.cursor ?? 0); }
  command(id: string, hash: string): Row | null {
    const row = this.#db.prepare('SELECT request_hash,result FROM commands WHERE id=?').get(id);
    if (!row) return null;
    if (row.request_hash !== hash) throw new Error('Idempotency key was reused with a different request.');
    return JSON.parse(String(row.result)) as Row;
  }
  reserve(id: string, kind: string, hash: string, runId: string): void {
    this.#db.prepare('INSERT INTO commands(id,kind,request_hash,run_id,result) VALUES(?,?,?,?,?)')
      .run(id, kind, hash, runId, JSON.stringify({ runId, outcome: 'unknown', message: '요청 처리 중 또는 재시작으로 결과 미확인' }));
  }
  finishCommand(id: string, result: Row): void { this.#db.prepare('UPDATE commands SET result=? WHERE id=?').run(JSON.stringify(result), id); }
  recover(): void {
    // Observed read models commit atomically with raw events; only missing/versioned views rebuild.
    this.transaction(() => {
      for (const row of this.#db.prepare('SELECT id,info FROM runs').all()) {
        const info=JSON.parse(String(row.info)) as RunInfo,id=String(row.id);
        if(info.mode==='observed'&&this.#live.current(id,Number(this.#db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM events WHERE run_id=?').get(id)!.n)))continue;
        const events=this.events(id),view=info.mode==='observed'?this.#live.rebuild(info,events):projectRun(info,events);
        this.#db.prepare('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify(view), String(row.id));
      }
    });
    this.#db.prepare("UPDATE commands SET result=json_set(result,'$.outcome','unknown') WHERE json_extract(result,'$.outcome')='pending'").run();
    for (const run of this.list()) {
      if (run.mode === 'live' && ['starting', 'running'].includes(run.status)) this.append(run.id, [{ key: randomUUID(), source: 'service', at: new Date().toISOString(), payload: { method: 'agentmeter/run-status', status: 'disconnected' } }]);
    }
  }
}
