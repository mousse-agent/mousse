import type { RunCapabilities as ProviderCapabilities } from '../../shared/harness/types'
import { TERMINAL_RUN_STATUSES, type RunRecord } from './types'

/**
 * Command decisions from `(capabilities, run)` (docs/run-engine/SPEC.md §13.3). Pure: the engine
 * and executors call these instead of branching on a provider.
 */

export type SteerStrategy = 'native' | 'interrupt_restart' | 'queue' | 'late_steer_new_run'

/**
 * How a note or a notice reaches `run`. A missing, finalizing or terminal run cannot take it any more: the text becomes
 * a new run. A queued run has no live turn yet, so the text queues. A live run follows the provider: `native` when it
 * takes agent notices at its next step by itself (`agentNoticeDelivery: 'native_background'`), the queue when it takes
 * nothing mid-turn (`humanSteerMode: 'turn_end'`), `interrupt_restart` when notices wait for a tool boundary and the
 * turn can be interrupted, else the queue.
 */
export function steerStrategy(caps: ProviderCapabilities, run: RunRecord | null): SteerStrategy {
  // A paused run has no live turn and none is coming: the text becomes a message of its own.
  if (!run || run.status === 'finalizing' || run.status === 'paused' || TERMINAL_RUN_STATUSES.has(run.status))
    return 'late_steer_new_run'
  if (run.status === 'queued') return 'queue'
  if (caps.agentNoticeDelivery === 'native_background') return 'native'
  // A provider that takes nothing mid-turn: the text waits for the run to end.
  if (caps.humanSteerMode === 'turn_end') return 'queue'
  if (caps.interrupt) return 'interrupt_restart'
  return 'queue'
}

/**
 * `interrupt` asks the provider to stop the live turn; `settle_locally` ends the run without
 * provider I/O (nothing live, or the provider cannot be interrupted and the turn is abandoned by
 * its signal); `noop` for a missing or terminal run.
 */
export type StopStrategy = 'interrupt' | 'settle_locally' | 'noop'

export function stopStrategy(caps: ProviderCapabilities, run: RunRecord | null): StopStrategy {
  if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return 'noop'
  // A paused run has nothing live to interrupt: the provider's turn ended with the usage limit.
  if (run.status === 'queued' || run.status === 'paused') return 'settle_locally'
  return caps.interrupt ? 'interrupt' : 'settle_locally'
}

/** Sparse event streams go quiet for long stretches during a healthy turn. */
export const SPARSE_EVENTS_HEARTBEAT_FACTOR = 6

/**
 * The heartbeat interval reconciler rule 2 scales its silence window by: the base interval, or 6×
 * it for a provider whose event stream is sparse.
 */
export function heartbeatToleranceMs(caps: ProviderCapabilities, baseMs: number): number {
  return caps.events === 'sparse' ? baseMs * SPARSE_EVENTS_HEARTBEAT_FACTOR : baseMs
}
