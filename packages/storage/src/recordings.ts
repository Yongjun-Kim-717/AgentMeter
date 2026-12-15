import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { EventInput, Row } from '../../contracts/src/index.ts';
import type { Store } from './store.ts';
const keys = ['children', 'control'] as const;
export const recordings = [{ id: 'children', name: '부모·자식 사용량 검증', description: '170,970토큰 · 실제 검증 기록' },
  { id: 'control', name: '중단과 사용량 누락 검증', description: '개입 이력 · 미확인 사용량' }];
export async function importRecording(store: Store, root: string, key: string): Promise<string> {
  if (!keys.includes(key as typeof keys[number])) throw new Error('Unknown recording.');
  const id = `recording-${key}`;
  if (store.get(id)) return id;
  const folder = resolve(root, 'docs/evidence/integration');
  const report = JSON.parse(await readFile(resolve(folder, `${key}-mxc-check.json`), 'utf8'));
  const readLines = async (name: string): Promise<Row[]> => (await readFile(resolve(folder, name), 'utf8')).split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Row);
  const observations = await readLines(`${key}-mxc-events.jsonl`);
  const hooks = await readLines(`${key}-mxc-hooks.jsonl`);
  // These bundled recordings were projected by the allowlist recorder, not user-supplied uploads.
  const events: EventInput[] = report.threads.map((thread: Row, i: number) => ({ key: `metadata-${i}`, source: 'service', at: report.checkedAt,
    payload: { method: 'agentmeter/thread', threadId: thread.threadId, fingerprint: thread.fingerprint,
      parentThreadId: thread.parentThreadId, canAcceptDirectInput: thread.canAcceptDirectInput } }));
  events.push({ key: 'coverage', source: 'service', at: report.checkedAt, payload: { method: 'agentmeter/hook-coverage', available: true } });
  for (const event of observations) events.push({ key: `app-${event.sequence}`, source: 'app-server', at: String(event.receivedAt), payload: event });
  for (const event of hooks) events.push({ key: `hook-${event.eventId}`, source: 'hook', at: String(event.receivedAt), payload: event });
  for (const [i, control] of (report.controls as Row[]).entries()) {
    if (control.operation === 'terminal-observation') continue;
    events.push({ key: `control-${i}`, source: 'service', at: String(control.sentAt), payload: { method: 'agentmeter/control',
      threadId: control.threadId, turnId: control.turnId, operation: control.operation,
      status: control.acknowledged === true ? 'acknowledged' : 'rejected', staleTurn: control.staleTurn ?? false } });
  }
  events.push({ key: 'final', source: 'service', at: observations.at(-1)?.receivedAt as string ?? report.checkedAt,
    payload: { method: 'agentmeter/run-status', status: key === 'control' ? 'interrupted' : 'completed' } });
  // Serialize first; create+append are synchronous so concurrent HTTP imports cannot interleave here.
  if (store.get(id)) return id;
  store.createWithEvents({ id, title: recordings.find(r => r.id === key)!.name, mode: 'recording', workspaceId: 'fixture', createdAt: report.checkedAt, threshold: 200000 }, events);
  return id;
}
