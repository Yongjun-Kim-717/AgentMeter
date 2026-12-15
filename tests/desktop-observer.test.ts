import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { Store } from '../packages/storage/src/store.ts';
import { DesktopObserver } from '../apps/service/src/desktop-observer.ts';
import { fingerprint, metadata, metaEvent, initialRolloutState, projectRolloutRow } from '../packages/codex-adapter/src/rollout.ts';
import { taskTrace } from '../packages/core/src/task-trace.ts';
import { projectObserved } from '../packages/core/src/project-observed.ts';
import { startService } from '../apps/service/src/server.ts';
import type { RuntimeManager } from '../apps/service/src/runtime-manager.ts';
const at = '2026-11-22T10:00:00.000Z';
const row = (ordinal: number, payload: object, timestamp = at) => ({ ordinal, timestamp, type: 'event_msg', payload });
const meta = (id: string, cwd: string, extra: object = {}) => ({ ordinal: 0, timestamp: at, type: 'session_meta', payload: { id, cwd, timestamp: at, originator: 'Codex Desktop', ...extra } });
const usage = (value: number) => ({ type: 'token_count', info: { total_token_usage: { total_tokens: value, input_tokens: value - 10, output_tokens: 10, cached_input_tokens: 20, reasoning_output_tokens: 5 } } });
const jsonl = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
test('Desktop metadata accepts the verified older originator while excluding CLI and unknown clients',()=>{
  for(const originator of ['Codex Desktop','codex_work_desktop']) assert.ok(metadata(meta('desktop',resolve('.'),{originator})));
  for(const originator of ['codex_cli_rs','vscode','unknown',undefined]) assert.equal(metadata(meta('other',resolve('.'),{originator})),null);
});
async function cleanup(dir: string) {
  const absolute = resolve(dir);
  if (!absolute.startsWith(resolve(tmpdir()) + sep) || !basename(absolute).startsWith('agentmeter-')) throw new Error('Unsafe cleanup path');
  await rm(absolute, { recursive: true, force: true });
}
test('passive observer scopes Desktop sessions, joins children, subtracts inheritance, tails partial UTF-8 and resumes without recount', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentmeter-observer-'));
  const logs = join(dir, 'sessions'), workspace = join(dir, 'project'); await mkdir(logs);
  let store = new Store(join(dir, 'meter.sqlite')); let observer = new DesktopObserver(store, logs, workspace);
  const rootFile = join(logs, 'rollout-root.jsonl');
  const rootRows = [meta('root-private-id', workspace), row(1, { type: 'task_started', turn_id: 'turn' }), row(2, usage(100)), row(3, usage(100)), row(4, usage(160)),
    row(5, { type: 'item_completed', thread_id: 'root-private-id', item: { type: 'CommandExecution', status: 'failed', exit_code: 1, command: 'PRIVATE COMMAND', aggregated_output: 'SECRET OUTPUT' } }),
    row(6, { type: 'task_complete', turn_id: 'turn', last_agent_message: 'PRIVATE RESPONSE' })];
  try {
    await writeFile(rootFile, jsonl(rootRows));
    await writeFile(join(logs, 'rollout-child.jsonl'), jsonl([
      meta('child', join(dir, 'different-directory'), { parent_thread_id: 'root-private-id', source: { subagent: { other: 'guardian' } }, subagent_history_start_ordinal: 3 }),
      row(1, usage(1000)), row(2, { type: 'task_started', turn_id: 'inherited' }),
      row(3, { type: 'task_started', turn_id: 'own' }), row(4, usage(1050)), row(5, { type: 'task_complete', turn_id: 'inherited' })]));
    await writeFile(join(logs, 'rollout-other.jsonl'), jsonl([meta('unrelated', join(dir, 'project-other')), row(1, usage(99999))]));
    await writeFile(join(logs, 'rollout-cli.jsonl'), jsonl([meta('cli', workspace, { originator: 'codex_cli_rs' }), row(1, usage(99999))]));
    await observer.poll();
    let run = store.list()[0]!;
    assert.equal(store.list().length, 1); assert.equal(run.agents.length, 2);
    assert.equal(run.totalTokens, 210); assert.equal(run.status, 'completed');
    assert.equal(run.usageReports, 4); assert.equal(run.errors, 1);
    assert.equal(run.agents[1]?.kind, 'review'); assert.equal(run.agents[1]?.reportedTokens, 50);
    assert.doesNotMatch(JSON.stringify(store.events(run.id)), /PRIVATE|SECRET|root-private-id|inherited|aggregated_output/u);
    const cursor = store.cursor(); await observer.poll(); assert.equal(store.cursor(), cursor);
    // Split inside a Korean character: the unfinished row must not be decoded or committed.
    const partial = Buffer.from(JSON.stringify(row(7, { type: 'task_started', turn_id: 'next', ignored: '한글' })) + '\n');
    const split = partial.indexOf(Buffer.from('한')) + 1;
    await appendFile(rootFile, partial.subarray(0, split)); await observer.poll(); assert.equal(store.cursor(), cursor);
    await observer.close(); store.close(); store = new Store(join(dir, 'meter.sqlite')); store.recover();
    observer = new DesktopObserver(store, logs, workspace);
    await appendFile(rootFile, partial.subarray(split)); await observer.poll();
    run = store.list()[0]!; assert.equal(run.totalTokens, 210); assert.equal(run.agents[0]?.status, 'running');
    assert.equal(store.cursor(), cursor + 2); assert.equal(observer.status().sessions, 2);
    // Truncate and restore the same log: stable ordinals deduplicate persisted events.
    await writeFile(rootFile, jsonl(rootRows.slice(0, 2))); await observer.poll();
    await writeFile(rootFile, jsonl(rootRows) + partial.toString()); await observer.poll();
    assert.equal(store.cursor(), cursor + 2); assert.equal(store.list()[0]?.totalTokens, 210);
    assert.equal(observer.status().state, 'watching');
  } finally { await observer.close(); store.close(); await cleanup(dir); }
});
test('ambiguous inherited counters and missing usage stay unknown; snapshot regression is excluded', () => {
  const m = metadata(meta('fork', resolve('.'), { forked_from_id: 'parent', history_base: { thread_id: 'parent' } }))!;
  const result = projectRolloutRow(row(1, usage(700)), m, initialRolloutState(), 'file', 0);
  assert.equal((result[0]?.payload.usage as Record<string, unknown>).total_tokens, null);
  assert.equal(result[0]?.payload.uncertain, true);
  const regular = metadata(meta('regular', resolve('.')))!;
  const state = initialRolloutState();
  const inputs = [row(1, usage(900)), row(2, usage(20))].flatMap(r => projectRolloutRow(r, regular, state, 'regular', 0));
  const run = projectObserved({ id: 'test', mode: 'observed', title: 'test', workspaceId: 'test', createdAt: at, threshold: 0 }, inputs.map((event, i) => ({ ...event, seq: i + 1 })));
  assert.equal(run.totalTokens, null); assert.match(run.alerts.join(), /불명확/u);
});
test('source checkpoint and events roll back atomically on conflicting rewrites', () => {
  const store = new Store(':memory:');
  try {
    const info = { id: 'test', mode: 'observed' as const, title: 'test', workspaceId: 'test', createdAt: at, threshold: 0 };
    const event = { key: 'event', source: 'rollout' as const, at, payload: { method: 'turn/started', threadId: 'agent' } };
    store.ingestSource(info, 'file', { offset: 10 }, [event]);
    assert.throws(() => store.ingestSource(info, 'file', { offset: 90 }, [{ ...event, payload: { method: 'changed' } }]));
    assert.equal(store.checkpoint('file')?.offset, 10); assert.equal(store.events('test').length, 1);
  } finally { store.close(); }
});
test('default API rejects execution, control and approval without invoking Codex', async () => {
  const store = new Store(':memory:'); let starts = 0;
  const manager = { approvals: () => [], results: () => ({}), isLive: () => false, start: async () => { starts++; }, close: async () => {}, event: () => {} } as unknown as RuntimeManager;
  const service = await startService({ store, manager, root: resolve('.'), port: 0, workspaces: [] });
  try {
    const session = await fetch(service.origin + '/api/session', { method: 'POST', headers: { Origin: service.origin, 'Content-Type': 'application/json', 'X-AgentMeter-Client': '1' }, body: '{}' });
    const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
    const request = { method: 'POST', headers: { Cookie: cookie, Origin: service.origin, 'Content-Type': 'application/json', 'X-AgentMeter-Client': '1' }, body: '{}' };
    for (const path of ['/api/runs', '/api/runs/example/control', '/api/approvals/example']) assert.equal((await fetch(service.origin + path, request)).status, 409);
    assert.equal(starts, 0); assert.equal(store.list().length, 0);
  } finally { await service.close(); store.close(); }
});
test('missing source directory reports unavailable, without inventing running agents', async () => {
  const store = new Store(':memory:'); const observer = new DesktopObserver(store, join(tmpdir(), `missing-${fingerprint(String(Date.now()))}`), resolve('.'));
  try { await observer.poll(); assert.equal(observer.status().state, 'unavailable'); assert.deepEqual(store.list(), []); }
  finally { await observer.close(); store.close(); }
});
test('0.3 checkpoint upgrade backfills context once and preserves existing ledger values', async () => {
  const dir=await mkdtemp(join(tmpdir(),'agentmeter-upgrade-')),logs=join(dir,'sessions'),workspace=join(dir,'project');await mkdir(logs);
  const store=new Store(join(dir,'store.sqlite')),observer=new DesktopObserver(store,logs,workspace);
  try{
    const file=join(logs,'rollout-root.jsonl'),key=fingerprint(file),rawMeta=meta('root',workspace),m=metadata(rawMeta)!;
    const rows=[rawMeta,row(1,{type:'task_started',turn_id:'turn'}),row(2,{type:'item_completed',turn_id:'turn',item:{type:'UserMessage',content:[{type:'text',text:'이전 버전에서 숨겨졌던 요청'}]}}),row(3,usage(100))];
    const body=jsonl(rows);await writeFile(file,body);
    const state=initialRolloutState(),events=[metaEvent(m,key),...rows.slice(1).flatMap(r=>projectRolloutRow(r,m,state,key,0)).filter(e=>e.payload.method!=='agentmeter/context')];
    const info={id:`desktop-${fingerprint('root')}`,title:'existing',mode:'observed' as const,workspaceId:observer.workspaceId(),createdAt:at,threshold:0};
    store.ingestSource(info,key,{offset:Buffer.byteLength(body),anchor:'legacy',state},events);
    const before=store.get(info.id)!.totalTokens;await observer.poll();
    assert.equal(store.get(info.id)!.totalTokens,before);assert.equal(taskTrace(store.events(info.id)).prompts[0]?.text,'이전 버전에서 숨겨졌던 요청');
    const cursor=store.cursor();await observer.poll();assert.equal(store.cursor(),cursor);assert.equal(store.checkpoint(key)?.contextVersion,1);
  }finally{await observer.close();store.close();await cleanup(dir);}
});
