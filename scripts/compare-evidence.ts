import { readFile, writeFile } from 'node:fs/promises';
import { buildRequestLedger } from '../packages/codex-adapter/src/request-ledger.ts';
type Row = Record<string, unknown>;
const stem = process.argv[2] ?? 'children';
if (!['usage', 'children', 'control'].includes(stem)) throw new Error('Choose usage, children, or control.');
const jsonl = async (path: string): Promise<Row[]> => (await readFile(path, 'utf8')).split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Row);
const report = JSON.parse(await readFile(`data/${stem}-check.json`, 'utf8')) as Row;
const events = await jsonl(`data/${stem}-events.jsonl`);
const hooks = await jsonl(`data/${stem}-hooks.jsonl`);
const ledger = buildRequestLedger(hooks);
const threads = (report.threads as Row[] | undefined) ?? [{ threadId: report.threadId, fingerprint: report.threadFingerprint }];
const knownIds = new Set(threads.map(t => t.fingerprint));
const comparisons = threads.map(thread => {
  const reports = events.filter(e => e.threadId === thread.threadId && e.method === 'thread/tokenUsage/updated');
  type Usage = { total: { totalTokens: number }; last: { totalTokens: number } };
  const first = reports[0]?.tokenUsage as Usage | undefined;
  const last = reports.at(-1)?.tokenUsage as Usage | undefined;
  const baseline = first ? first.total.totalTokens - first.last.totalTokens : null;
  const actor = ledger.actors[String(thread.fingerprint)];
  const hookTotal = actor && actor.knownRequests > 0 ? actor.knownTotals.total_tokens : null;
  const cumulative = last?.total.totalTokens ?? null;
  const delta = cumulative !== null && baseline !== null ? cumulative - baseline : null;
  const terminal = events.find(e => e.method === 'turn/completed' && e.threadId === thread.threadId);
  return { ...thread, reports: reports.length, reportsBeforeCompletion: reports.filter(e => terminal && Number(e.sequence) < Number(terminal.sequence)).length,
    firstObservedBaseline: baseline, lastCumulative: cumulative, cumulativeDelta: delta,
    reportedHookTotal: hookTotal, unknownHookRequests: actor?.unknownRequests ?? null,
    matchesWithoutBaseline: hookTotal !== null && cumulative === hookTotal,
    matchesAfterBaseline: hookTotal !== null && delta === hookTotal,
    note: 'First observed baseline may include missed earlier requests; this is evidence, not an inferred production baseline.' };
});
const output = { schemaVersion: 1, source: stem, comparisons,
  unmatchedActors: Object.keys(ledger.actors).filter(key => !knownIds.has(key)), ledger };
await writeFile(`data/${stem}-comparison.json`, JSON.stringify(output, null, 2) + '\n');
console.log(JSON.stringify({ comparisons, unmatchedActors: output.unmatchedActors, sessions: ledger.sessions }, null, 2));
