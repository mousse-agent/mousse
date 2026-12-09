/**
 * The engine run a thread's turn is now, running or paused, as a snapshot's `activeTurn.runId`: a device names it in its
 * Stop so the Stop ends that run alone. Empty while the thread has none (an idle thread, a turn still being set up).
 */
export function turnRunOf(engine: { getActiveRun(threadId: string): { runId: string } | null; store: { getPausedRun(threadId: string): { runId: string } | null | undefined } } | undefined, threadId: string): { runId?: string } {
  const runId = engine?.getActiveRun(threadId)?.runId ?? engine?.store.getPausedRun(threadId)?.runId
  return runId ? { runId } : {}
}
