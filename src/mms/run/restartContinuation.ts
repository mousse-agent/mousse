import type { RunStore } from './RunStore'
import type { RestartCause, RunRecord } from './types'

/**
 * Restarts carry on the work they cut off (SPEC §12.9). Boot decides, for each run it cuts off, whether a continuation
 * run (`source: 'restart'`) carries it on; this module holds that rule and what the continuation says.
 */

/** The source of the run a restart starts to carry on cut-off work. */
export const RESTART_SOURCE = 'restart'

/**
 * The most automatic continuations in a row. A continuation cut off by another restart is continued again only when
 * that restart was asked for (an update, a restart); a crash during one never is. Past this many in a row the thread
 * shows Continue instead.
 */
export const RESTART_CONTINUATION_CAP = 3

/**
 * How a terminal run handed its work on, if it did: to the continue turn of its usage-limit pause (`resume`), or to the
 * continuation a restart started for it (`restart`, a run with `source: 'restart'` and `continuationOf` = it). A wait,
 * a settle notice or a delegation reading the run follows it there.
 */
export function handOffOf(run: Pick<RunRecord, 'status' | 'outcome'>): 'resume' | 'restart' | undefined {
  const endedBy = run.outcome?.pause?.endedBy
  if (endedBy === 'resume' || endedBy === 'resume_now') return 'resume'
  if (run.status === 'interrupted' && run.outcome?.interruptedBy === 'daemon_restart') return 'restart'
  return undefined
}

/** Whether `next`, a run with `continuationOf` = a run handed on as `handOff` says, is the one carrying it on. */
export function carriesOn(handOff: 'resume' | 'restart', next: Pick<RunRecord, 'source'>): boolean {
  return handOff === 'resume' || next.source === RESTART_SOURCE
}

/** Why boot does not carry a cut-off run on: it shows Continue instead. */
export type NotContinuedReason =
  | 'quit'
  | 'setting_off'
  | 'uncertain'
  | 'stopped'
  | 'not_a_thread_turn'
  | 'waiting_for_person'
  | 'crash_in_continuation'
  | 'cap'

/** Whether a restart for `cause` carries on what it cut off at all (the setting is read by the caller). */
export function restartContinuesWork(cause: RestartCause): boolean {
  return cause !== 'quit'
}

/**
 * How many automatic continuations in a row end at `run`: 0 for a run something else started, 1 for the first
 * continuation, and so on along `outcome.continuationOf`.
 */
export function continuationDepth(store: RunStore, run: RunRecord): number {
  let depth = 0
  let current: RunRecord | null = run
  const seen = new Set<string>()
  while (current && current.source === RESTART_SOURCE && !seen.has(current.runId)) {
    seen.add(current.runId)
    depth += 1
    const before: string | undefined = current.outcome?.continuationOf
    current = before ? store.getRun(before) : null
  }
  return depth
}

/**
 * Whether a continuation of `run` (one the restart for `cause` cut off) may start another: never after a crash cut an
 * automatic continuation off (it may be what crashed), and never past `RESTART_CONTINUATION_CAP` in a row.
 */
export function chainAllowsContinuation(store: RunStore, run: RunRecord, cause: RestartCause): NotContinuedReason | null {
  const depth = continuationDepth(store, run)
  if (depth === 0) return null
  if (cause !== 'update' && cause !== 'requested') return 'crash_in_continuation'
  return depth >= RESTART_CONTINUATION_CAP ? 'cap' : null
}

/** The words for why Mousse restarted, after "Mousse restarted". */
export function restartCauseWords(cause: RestartCause | undefined): string {
  switch (cause) {
    case 'update':
      return 'for an update'
    case 'crash':
      return 'after a crash'
    case 'storage_full':
      return 'after the disk filled up'
    case 'quit':
      return 'after it was quit'
    default:
      return ''
  }
}

/** The line a continuation opens with in the transcript: "Continuing run 13 after an update." */
export function continuingLine(ordinal: number, cause: RestartCause | undefined): string {
  const after = cause === 'update' ? 'an update' : cause === 'crash' || cause === 'storage_full' ? 'a crash' : 'a restart'
  return `Continuing run ${ordinal} after ${after}.`
}

/**
 * The message a continuation sends its agent. What the restart cut off (commands, subagents, background work, tools that
 * may have run) is in the restart note the same turn carries ahead of it.
 */
export function continuationPrompt(cause: RestartCause, continuesRun: boolean): string {
  const words = restartCauseWords(cause)
  const restarted = `Mousse restarted${words ? ` ${words}` : ''}`
  return continuesRun
    ? `${restarted} while you were working, and your last turn stopped before it finished. Continue that work from where it stopped.`
    : `${restarted}. Background work you started stopped with it and will not report back. Start again what you still need, then carry on.`
}
