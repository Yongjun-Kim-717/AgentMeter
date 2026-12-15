type Row = Record<string, unknown>;
/** ACK and terminal notification are separate evidence. Unsupported child input cannot pass as accepted. */
export function assessControls(threads: Row[], timeline: Row[]) {
  const actors = threads.map(thread => {
    const allRows = timeline.filter(row => row.threadId === thread.threadId);
    const target = allRows.findLast(r => r.operation === 'interrupt' && typeof r.turnId === 'string');
    const rows = target ? allRows.filter(row => row.turnId === target.turnId) : [];
    const interruptAcknowledged = target?.acknowledged === true;
    const interruptedObserved = rows.some(r => r.operation === 'terminal-observation' && r.status === 'interrupted');
    const staleRejected = rows.some(r => r.operation === 'steer' && r.staleTurn === true && r.acknowledged === false && typeof r.errorCode === 'number');
    const currentAccepted = rows.some(r => r.operation === 'steer' && r.staleTurn === false && r.acknowledged === true);
    const currentRejected = rows.some(r => r.operation === 'steer' && r.staleTurn === false && r.acknowledged === false && typeof r.errorCode === 'number');
    return { threadId: thread.threadId, role: thread.parentThreadId === null ? 'root' : typeof thread.parentThreadId === 'string' ? 'child' : 'unknown',
      interruptAcknowledged, interruptedObserved, staleRejected, currentAccepted,
      directSteerUnsupported: thread.canAcceptDirectInput === false && currentRejected };
  });
  const root = actors.find(a => a.role === 'root');
  const children = actors.filter(a => a.role === 'child');
  const mainPassed = !!root && root.interruptAcknowledged && root.interruptedObserved && root.staleRejected && root.currentAccepted;
  const childrenPassed = children.length > 0 && children.every(a => a.interruptAcknowledged && a.interruptedObserved
    && ((a.currentAccepted && a.staleRejected) || a.directSteerUnsupported));
  return { mainPassed, childrenPassed, actors,
    result: mainPassed && childrenPassed ? 'passed-with-capability-limits' : 'not-passed',
    limitations: ['Does not establish parent-stop propagation, process exit, applied steering intent, reconnect or approval-wait races.'] };
}
