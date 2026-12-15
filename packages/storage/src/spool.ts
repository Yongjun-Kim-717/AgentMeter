import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Row } from '../../contracts/src/index.ts';
import type { Store } from './store.ts';
const ids = ['session_id', 'agent_id', 'turn_id', 'request_id', 'attempt_id', 'model_request_id'] as const;
export function sanitizeHookRecord(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid hook record.');
  const p = value as Row;
  if (!['PreModelRequest', 'PostModelRequest', 'SubagentStart', 'SubagentStop'].includes(String(p.hookEventName))
    || typeof p.eventId !== 'string' || !/^[a-f0-9-]{36}$/u.test(p.eventId)
    || typeof p.receivedAt !== 'string' || !Number.isFinite(Date.parse(p.receivedAt))) throw new Error('Invalid hook record.');
  const row: Row = { schemaVersion: 1, eventId: p.eventId, receivedAt: p.receivedAt, hookEventName: p.hookEventName, errorPresent: p.errorPresent === true };
  for (const id of ids) row[id] = typeof p[id] === 'string' && /^[a-f0-9]{64}$/u.test(p[id]) ? p[id] : null;
  row.status = ['completed', 'failed', 'cancelled'].includes(String(p.status)) ? p.status : null;
  const usage = p.tokenUsage as Row | null;
  row.tokenUsage = usage && typeof usage === 'object' && !Array.isArray(usage) ? Object.fromEntries(
    ['input_tokens', 'output_tokens', 'cached_input_tokens', 'reasoning_output_tokens', 'total_tokens'].map(key => [key,
      typeof usage[key] === 'number' && Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : null])) : null;
  return row;
}
export async function ingestSpool(store: Store, directory: string, seen: Set<string>): Promise<number> {
  let names: string[];
  try { names = await readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
  const runs = store.list().filter(run => run.mode === 'live');
  let added = 0;
  for (const name of names.filter(name => /^[a-f0-9-]{36}\.json$/u.test(name) && !seen.has(name))) {
    const path = resolve(directory, name);
    if ((await stat(path)).size > 65536) { seen.add(name); continue; }
    let record: Row;
    try { record = sanitizeHookRecord(JSON.parse(await readFile(path, 'utf8'))); } catch { seen.add(name); continue; }
    const run = runs.find(run => run.agents.some(a => a.parentId === null && a.fingerprint === record.session_id)
      && String(record.receivedAt) >= run.createdAt);
    if (!run) continue; // A root mapping may arrive after its first hook.
    store.append(run.id, [{ key: `hook-${record.eventId}`, source: 'hook', at: String(record.receivedAt), payload: record }]);
    seen.add(name); added++;
  }
  return added;
}
