import { nextTurnWaits } from './delegation/hold'
import { CARRIES_ON_SOURCES } from './delegation/sources'
import type { RunEngine } from './RunEngine'
import type { RunRecord } from './types'
import { inboxCauses } from './webhookProvenance'

/** Turns that may carry on or deliver something of earlier work. A `steer-late` counts only by the notices it delivers. */
const SOURCES: readonly string[] = [...CARRIES_ON_SOURCES, 'steer-late']
/** Of those, the ones that carry on the very run before them: a wait follows them as that run (`runWait`). */
const SAME_RUN_SOURCES: ReadonlySet<string> = new Set(['resume', 'resume_now', 'restart'])

/** Whether `run` is a turn its thread went on with by itself, answering its own subagents or background work. */
export const goesOnByItself = (run: Pick<RunRecord, 'source'>): boolean => SOURCES.includes(run.source) && !SAME_RUN_SOURCES.has(run.source)

/** The runs `run` comes from: the one it carries on, and those behind the notices it was started with or read as it ran. */
function causesOf(engine: RunEngine, run: RunRecord): string[] {
  if (!SOURCES.includes(run.source)) return []
  const rows = engine.outbox.listForRun(run.runId)
    .filter((effect) => effect.kind === 'turn.start' || (effect.kind === 'turn.steer' && effect.status === 'succeeded'))
    .flatMap((effect) => (effect.payload as { inboxIds?: unknown } | null)?.inboxIds ?? [])
    .filter((id): id is string => typeof id === 'string')
  return [...(run.outcome?.continuationOf ? [run.outcome.continuationOf] : []), ...(run.outcome?.noticeRuns ?? []), ...inboxCauses(engine, rows)]
}

/**
 * What still comes of the work `runs` did in their thread (a run, and the one that carried it on), by recorded causes
 * alone: another person's or agent's turns there, with their subagents and background work, are none of it. `later`: the
 * turns it went on with so far, oldest first. `more`: another is to come, as a subagent of the work still works or its
 * result waits to start a turn. The work is everything from its first turn on. One turn may answer the subagents of two
 * people's work at once, and read from that turn both are its work: whoever follows one asks from the run it began with.
 */
export function workAfter(engine: RunEngine, runs: readonly RunRecord[]): { later: RunRecord[]; more: boolean } {
  const threadId = runs[0]!.threadId
  const work = new Map(runs.map((run) => [run.runId, run]))
  for (const run of work.values()) {
    for (const cause of causesOf(engine, run)) {
      const earlier = work.has(cause) ? null : engine.getRun(cause)
      if (earlier?.threadId === threadId) work.set(cause, earlier)
    }
  }
  // Only turns that carry something on are read, from the work's first run on: a thread may hold thousands of others.
  const later = engine.store.runsAfter(threadId, Math.min(...[...work.values()].map((run) => run.ordinal)), SOURCES)
  for (const run of later) if (!work.has(run.runId) && causesOf(engine, run).some((cause) => work.has(cause))) work.set(run.runId, run)
  const from = Math.min(...runs.map((run) => run.ordinal))
  const waits = nextTurnWaits(engine.store, threadId)
  return { later: later.filter((run) => run.ordinal > from && work.has(run.runId) && !runs.some((done) => done.runId === run.runId)), more: [...waits.parentRunIds, ...inboxCauses(engine, waits.inboxIds)].some((cause) => work.has(cause)) }
}
