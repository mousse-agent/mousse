import { startersOf } from '../../../shared/access'
import type { NodeId } from '../../../shared/net'
import type { RunRecord } from '../types'

/**
 * Which runs on a subagent's thread are follow-ups a person made (issue #142, D2). Such a run gets
 * a delegation row of its own, so the parent hears its result as a new completion.
 *
 * The `source` of a run, classified:
 * - conversational, tracked: `gui`, `cli`, `remote` (a turn sent through the remote bridge, such as a
 *   linked phone's), and `internal` (authenticated clients that are neither the GUI nor the CLI, see
 *   `admittedChatSource` in the protocol handlers);
 * - never tracked: `delegation` (it has its row already), `wake` (delivers a result, is not new work),
 *   `provider-continuation`, `resume` and `resume_now` (the continue turn after a
 *   usage-limit pause: the task is the paused run's), `restart` (the turn that carries on work a restart cut off), `goal` (a turn Mousse starts for the thread's goal), `steer-late` and `steer-followup` (a steer that
 *   missed its turn), `lease-race`, `queue` (a legacy queue item without a source), `schedule`,
 *   `workflow-observer`, `protocol`, `protocol-steer` and local actions (undo, restore).
 */
export const FOLLOW_UP_SOURCES: ReadonlySet<string> = new Set(['gui', 'cli', 'remote', 'internal'])

/** Whether a run with this `source` on a subagent thread is tracked as a follow-up. */
export function isFollowUpSource(source: string): boolean {
  return FOLLOW_UP_SOURCES.has(source)
}

/**
 * Sources of work that starts on behalf of a parent or of the engine, not of a person: a delegated
 * task or follow-up (`delegation`), the wake and the queued steer that deliver a subagent's result
 * (`wake`, `steer-late`), a provider's own continuation turn and the continue turn
 * that follows a usage-limit pause (`resume`, `resume_now`), the turns Mousse starts for a thread's goal (`goal`,
 * issue #1207), and the turn that carries on work a restart cut off (`restart`, SPEC §12.9). The Stop fence (`stopGeneration.ts`)
 * refuses such work at execution once a Stop came after it was admitted, and while a thread is
 * paused none of it runs beside the pause, except the resume itself (`RESUME_SOURCES`). Every other
 * source (a person's send from the app, the CLI, a remote send or the protocol, a plain steer left for
 * a follow-up turn, a schedule) is new intent and is never fenced.
 */
export const FENCED_SOURCES: ReadonlySet<string> = new Set([
  'delegation',
  'wake',
  'steer-late',
  'provider-continuation',
  'resume',
  'resume_now',
  'goal',
  'restart'
])

/**
 * Sources of turns that only carry on the thread's earlier work, so whoever that work is for, the turn is theirs: a
 * notice, a provider's own continuation, and the turn after a usage-limit pause or a restart. Narrower than
 * `FENCED_SOURCES`: a `goal` is a person's own (only a person sets one), and a `steer-late` can be a person's words. A
 * source that is not named here says nothing about whose work it is.
 */
export const CARRIES_ON_SOURCES: ReadonlySet<string> = new Set(['wake', 'provider-continuation', 'resume', 'resume_now', 'restart'])

/** Whether work with this `source` is subject to the Stop fence. */
export function isFencedSource(source: string | null | undefined): boolean {
  return source !== null && source !== undefined && FENCED_SOURCES.has(source)
}

/**
 * Sources of sends nobody typed: a scheduled occurrence (a webhook-triggered job is one too). Such a send
 * is not a person's message, so on a thread paused by a usage limit it neither ends the pause nor
 * restarts its chain of automatic resumes: `commitSend` refuses it (`thread_paused`), and one that was
 * admitted before the pause waits (`markStarting` refuses it) until the pause has ended on its own. A
 * message another thread's agent sends is held the same way (agent sends), and so is the turn that delivers a settle
 * notice (`thread-notice`).
 */
export const PAUSE_HELD_SOURCES: ReadonlySet<string> = new Set(['schedule', 'thread-notice'])

export function isPauseHeldSource(source: string | null | undefined): boolean {
  return source !== null && source !== undefined && PAUSE_HELD_SOURCES.has(source)
}

/** The continue turn of a paused run: `resume` at the reset time, `resume_now` when a person asked. */
export const RESUME_SOURCES: ReadonlySet<string> = new Set(['resume', 'resume_now'])

export function isResumeSource(source: string | null | undefined): boolean {
  return source !== null && source !== undefined && RESUME_SOURCES.has(source)
}

/** Turns Mousse starts to deliver something: a steer or notice a turn never read is one too (`steer-followup`). */
const JOIN_SOURCES: ReadonlySet<string> = new Set(['provider-continuation', 'wake', 'steer-late', 'steer-followup', 'goal', 'thread-notice'])

/**
 * How a turn of `source` treats pending context transfers (`RunEngine.claimPendingTransfers`): only a message someone
 * sent (`submit`: a person's, an agent's, a delegated task, a schedule) claims a fork's history, a merge-back or a
 * subagent's takeaway. A turn that only continues work (`continue`: the resume after a usage-limit pause, a Continue
 * after a restart or an approval, `run.continuationOf`) or that Mousse starts to deliver something (`join`: a wake with a
 * subagent's result, a late or unread steer, a provider's own continuation, a goal's next turn, a settle notice) leaves
 * them for that message. A steer its turn never read (`steer`, `steer-late`) is that message only when a person typed it
 * (`typed`), never as an agent's note or a notice.
 */
export function transferModeOf(source: string | undefined, run: { continuationOf?: string; typed?: boolean } = {}): 'submit' | 'continue' | 'join' {
  if (source === 'steer' || source === 'steer-late') return run.typed ? 'submit' : 'join'
  if (JOIN_SOURCES.has(source ?? '')) return 'join'
  // A Continue after a restart or an approval carries on the run it continues, whoever pressed it.
  if (source === 'resume' || source === 'resume_now' || run.continuationOf) return 'continue'
  return 'submit'
}

/** Turns Mousse starts for work that began elsewhere: their starter wrote no message for them. */
const UNWRITTEN_SOURCES: ReadonlySet<string> = new Set([...CARRIES_ON_SOURCES, ...PAUSE_HELD_SOURCES, 'delegation', 'goal', 'bot'])

/** The other computer or phone whose message began the run, if one did. */
export function senderOf(run: Pick<RunRecord, 'starter' | 'source'>): NodeId | undefined {
  const [first] = UNWRITTEN_SOURCES.has(run.source) ? [] : startersOf(run.starter)
  return first === 'local' ? undefined : first
}
