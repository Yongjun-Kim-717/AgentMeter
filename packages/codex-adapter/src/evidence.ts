type Event = Record<string, unknown>;
type Usage = { total?: { totalTokens?: unknown }; last?: { totalTokens?: unknown } };

/** Evidence inspection only: no cross-thread aggregation, request inference, or execution side effects. */
export function inspectUsageEvidence(events: Event[]): Record<string, unknown> {
  const threads = new Map<string, { reports: number; reportsBeforeCompletion: number; lastCumulative: number | null; sumReportedLast: number; unknownReports: number; decreases: number; completed: boolean }>();
  for (const event of events) {
    if (typeof event.threadId !== 'string') continue;
    let state = threads.get(event.threadId);
    if (!state) {
      state = { reports: 0, reportsBeforeCompletion: 0, lastCumulative: null, sumReportedLast: 0, unknownReports: 0, decreases: 0, completed: false };
      threads.set(event.threadId, state);
    }
    if (event.method === 'turn/completed') state.completed = true;
    if (event.method !== 'thread/tokenUsage/updated') continue;
    state.reports++;
    if (!state.completed) state.reportsBeforeCompletion++;
    const usage = event.tokenUsage as Usage | null | undefined;
    const total = usage?.total?.totalTokens;
    const last = usage?.last?.totalTokens;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0
      || typeof last !== 'number' || !Number.isSafeInteger(last) || last < 0) {
      state.unknownReports++;
      continue;
    }
    if (state.lastCumulative !== null && total < state.lastCumulative) state.decreases++;
    state.lastCumulative = total;
    state.sumReportedLast += last;
  }
  return {
    scope: 'single-run-observations-not-a-request-ledger',
    threads: Object.fromEntries([...threads].filter(([, state]) => state.reports > 0)),
    warning: 'Sum of last values is a diagnostic only. Duplicate delivery and inherited baselines require separate validation.',
  };
}
