type Row = Record<string, unknown>;
const fields = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'] as const;
type Counts = Record<typeof fields[number], number | null>;
function counters(value: unknown): Counts {
  const row = value && typeof value === 'object' ? value as Row : {};
  return Object.fromEntries(fields.map(key => [key,
    typeof row[key] === 'number' && Number.isSafeInteger(row[key]) && row[key] >= 0 ? row[key] : null])) as Counts;
}
type Request = { session: string; agent: string | null; turn: string; request: string; preSeen: boolean; postSeen: boolean;
  status: string | null; usage: Counts; conflict: boolean; signature: string | null; duplicatePosts: number };

/** Pure offline projection. Only explicit hook IDs identify requests; counts and timestamps never do. */
export function buildRequestLedger(events: Row[]) {
  const requests = new Map<string, Request>();
  let unkeyedEvents = 0;
  for (const event of events) {
    if (!['PreModelRequest', 'PostModelRequest'].includes(String(event.hookEventName))) continue;
    if (![event.session_id, event.turn_id, event.request_id].every(id => typeof id === 'string' && id.length > 0)) {
      unkeyedEvents++; continue;
    }
    const session = event.session_id as string, turn = event.turn_id as string, request = event.request_id as string;
    const agent = typeof event.agent_id === 'string' && event.agent_id.length > 0 ? event.agent_id : null;
    const key = JSON.stringify([session, agent, turn, request]);
    let entry = requests.get(key);
    if (!entry) {
      entry = { session, agent, turn, request, preSeen: false, postSeen: false, status: null,
        usage: counters(null), conflict: false, signature: null, duplicatePosts: 0 };
      requests.set(key, entry);
    }
    if (event.hookEventName === 'PreModelRequest') { entry.preSeen = true; continue; }
    const usage = counters(event.tokenUsage);
    const status = ['completed', 'failed', 'cancelled'].includes(String(event.status)) ? String(event.status) : null;
    const signature = JSON.stringify([status, event.errorPresent === true, usage]);
    if (entry.postSeen) {
      if (entry.signature === signature) entry.duplicatePosts++;
      else entry.conflict = true;
    } else {
      entry.postSeen = true; entry.status = status; entry.usage = usage; entry.signature = signature;
    }
  }
  type Summary = { requests: number; knownRequests: number; unknownRequests: number;
    conflicts: number; knownTotals: Record<typeof fields[number], number>; missingCounters: Record<typeof fields[number], number> };
  const sessions = new Map<string, Summary>();
  const actors = new Map<string, Summary>();
  function add(map: Map<string, Summary>, key: string, entry: Request) {
    let session = map.get(key);
    if (!session) {
      session = { requests: 0, knownRequests: 0, unknownRequests: 0, conflicts: 0,
        knownTotals: Object.fromEntries(fields.map(key => [key, 0])) as Record<typeof fields[number], number>,
        missingCounters: Object.fromEntries(fields.map(key => [key, 0])) as Record<typeof fields[number], number> };
      map.set(key, session);
    }
    session.requests++;
    if (entry.conflict) session.conflicts++;
    if (entry.conflict || entry.usage.total_tokens === null) session.unknownRequests++;
    else session.knownRequests++;
    for (const field of fields) {
      const count = entry.usage[field];
      if (entry.conflict || count === null) session.missingCounters[field]++;
      else session.knownTotals[field] += count;
    }
  }
  for (const entry of requests.values()) {
    add(sessions, entry.session, entry);
    add(actors, entry.agent ?? entry.session, entry);
  }
  return { schemaVersion: 1, scope: 'reported-hook-requests', unkeyedEvents,
    sessions: Object.fromEntries(sessions),
    actors: Object.fromEntries(actors),
    requests: [...requests.values()].map(({ signature: _signature, ...entry }) => ({ ...entry, usage: entry.conflict ? counters(null) : entry.usage })),
    limitations: ['Known totals exclude unknown/conflicting values; missing is not zero.',
      'Cache is a subset of input, reasoning is a subset of output.',
      'Request ID distinguishes observed requests; retry attempt identity is not established.'] };
}
