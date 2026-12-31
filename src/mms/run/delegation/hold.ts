import { Delegations, DELEGATION_RESULT_MAX_CHARS, childResult } from '../Delegations'
import { ContextTransfers } from '../handoff/Transfers'
import { Inbox } from '../Inbox'
import type { RunStore } from '../RunStore'
import {
  isQuietNoteRow,
  stoppedByPerson,
  TERMINAL_RUN_STATUSES,
  type DelegationRecord,
  type DelegationResult,
  type InboxRecord,
  type RunRecord
} from '../types'
import type { SubagentHoldReason } from '../../../shared/subagents'
import { BOT_WORK_ROW_SQL } from './botWork'
import { DIRECT_FORK_ROW_SQL, isDirectForkDelegation, shareReviewReply } from './forkedSubagent'
import { isRemoteStandIn } from './remoteSubagents'
import { FOLLOW_UP_SOURCES, senderOf } from './sources'

/**
 * A subagent's result waits for its own work (issue #142). A delegation P -> C stays `running`
 * after C's run ended for as long as C is busy, and publishes once, from C's latest conversational
 * run, when C is not. This module is that rule: the predicate (`childBusy`) and the one function
 * that publishes (`settleWaitingDelegations`). Everything here is synchronous and reads only the
 * run database and an in-memory callback, because it runs inside the transactions that change what
 * it reads.
 */

/** What keeps a child busy after its own runs ended. */
export interface ChildBusyInputs {
  /** The child has a delegation of its own that is still `running`. */
  runningOutboundDelegation: boolean
  /** The child has an inbox row that is still actionable: not acknowledged, exhausted or disposed (`isActionableRow`). */
  unconsumedInbox: boolean
  /** A wake or steer effect for the child is pending or running. */
  inFlightEffects?: boolean
  /** The provider reports background work for the child that a run does not cover. */
  providerBackgroundWork?: boolean
  /**
   * The child's agent left work running that will tell it when it ends: a monitor, a background command or a
   * `keep_working` hold (`ThreadMonitors`). Its end notice wakes the child, and the task publishes from the turn that
   * answers it; one that ends without a notice (stopped) lets the task publish with the last answer.
   */
  threadBackgroundWork?: boolean
  /** The child's live turn holds steers it has not read: they become a follow-up turn once the turn settles (`RunStore.setUnreadSteers`). */
  unreadSteers?: boolean
}

/** A child is busy while a run is live, or any `ChildBusyInputs` holds. */
export function isChildBusy(runs: readonly Pick<RunRecord, 'status'>[], inputs: ChildBusyInputs): boolean {
  return (
    runs.some((run) => !TERMINAL_RUN_STATUSES.has(run.status)) ||
    inputs.runningOutboundDelegation ||
    inputs.unconsumedInbox ||
    inputs.inFlightEffects === true ||
    inputs.providerBackgroundWork === true ||
    inputs.threadBackgroundWork === true ||
    inputs.unreadSteers === true
  )
}

const TERMINAL_LIST = [...TERMINAL_RUN_STATUSES]
const TERMINAL_PLACEHOLDERS = TERMINAL_LIST.map(() => '?').join(',')

/** The thread has a run that is queued, starting, running or finalizing. */
export function hasLiveRun(store: RunStore, threadId: string): boolean {
  return Boolean(
    store.db
      .statement(`SELECT 1 FROM runs WHERE thread_id = ? AND status NOT IN (${TERMINAL_PLACEHOLDERS}) LIMIT 1`)
      .get(threadId, ...TERMINAL_LIST)
  )
}

/** Run statuses that own the thread's execution now: at most one run has one (`RunStore.getActiveRun`). */
const EXECUTING: ReadonlySet<string> = new Set(['starting', 'running', 'finalizing'])

/**
 * Which of a thread's runs is its current one: the run that executes now, else its paused run, else its oldest queued
 * run, else its latest. Ordinal alone would be wrong: Resume now runs a pause's continuation ahead of messages queued
 * during the pause, so a held message can be older than the run that works.
 */
export function pickCurrentRun<R extends Pick<RunRecord, 'status' | 'ordinal'> & Partial<Pick<RunRecord, 'outcome'>>>(runs: readonly R[]): R | undefined {
  const by = (match: (run: R) => boolean, newest: boolean) =>
    runs.filter(match).reduce<R | undefined>((pick, run) => (!pick || (newest ? run.ordinal > pick.ordinal : run.ordinal < pick.ordinal) ? run : pick), undefined)
  return (
    by((run) => EXECUTING.has(run.status), false) ??
    by((run) => run.status === 'paused', false) ??
    by((run) => !TERMINAL_RUN_STATUSES.has(run.status), false) ??
    by((run) => !run.outcome?.joinedRunId, true) ??
    by(() => true, true)
  )
}

/**
 * `pickCurrentRun` of the thread's runs, chosen in the query (the same order, `LIMIT 1`), so only the run it picks is
 * loaded, however long the thread's queue is. Null when it has none.
 */
export function currentRun(store: RunStore, threadId: string): RunRecord | null {
  const live = store.db
    .statement(
      `SELECT run_id FROM runs WHERE thread_id = ? AND status NOT IN (${TERMINAL_PLACEHOLDERS})
       ORDER BY CASE WHEN status IN ('starting', 'running', 'finalizing') THEN 0 WHEN status = 'paused' THEN 1 ELSE 2 END, ordinal
       LIMIT 1`
    )
    .get(threadId, ...TERMINAL_LIST)
  if (typeof live?.run_id === 'string') return store.getRun(live.run_id)
  return store.latestRun(threadId) ?? store.listRuns(threadId, { limit: 1 })[0] ?? null
}

/**
 * Whether an inbox row of a child still has to be consumed before the child's task may publish.
 * `pending` and `delivered` rows count, with exceptions that would otherwise hold a task for
 * ever: a pending note that never starts a turn (`attention: none`), a row whose delivery gave up (`payload.deliveryFailed`, exhausted; the owner has its Retry
 * notice), a delivered row whose delivery the user stopped (the run that carried it was stopped, or
 * the row was detached from its queue item, so nothing will deliver or acknowledge it), and a
 * legacy steer row (`isLegacySteerRow`).
 */
export function isActionableRow(store: RunStore, row: InboxRecord): boolean {
  if (row.status === 'acknowledged') return false
  if (isExhaustedRow(row)) return false
  // A pending note sent with `attention: none` never starts a turn (`isQuietNoteRow`): it rides with the thread's next
  // turn, whenever that comes. Waiting for it would hold the task until something else woke the child, maybe never
  // (the end notice of a background command the person stopped).
  if (row.status === 'pending') return !isQuietNoteRow(row)
  if (row.status !== 'delivered') return true
  // A delivered row with no owner belongs to nothing: a delivery the user stopped was detached from
  // its queue item (`Inbox.detachDelivery`), and rows delivered before owners were recorded have none.
  // Neither the reconciler nor boot gives such a row back, so nothing will ever consume it.
  if (row.deliveredBy === null) return false
  return !deliveryStoppedByUser(store, row) && !isLegacySteerRow(store, row)
}

/**
 * A row from before the delivery rules of this version: delivered by a `turn.steer` that succeeded
 * on a run that has completed, with neither `steerHeldBy` nor `steerTakenBy`. Only code that holds a
 * steer writes those markers, so such a row is a native steer of an older version, which acknowledged
 * its rows when the run ended. The delivery rules never restore it, on purpose (`deliveryFailure` in
 * `wake.ts` requires `steerHeldBy`, so a row that predates it is not mistaken for an unread steer).
 * Nothing will ever consume it, so it must not hold a task that was running at upgrade time. A row
 * carrying a marker is a steer this version held: it counts until it is read or restored.
 */
function isLegacySteerRow(store: RunStore, row: InboxRecord): boolean {
  if (!row.deliveredBy) return false
  const payload = row.payload as { steerHeldBy?: unknown; steerTakenBy?: unknown } | null
  if (payload?.steerHeldBy !== undefined || payload?.steerTakenBy !== undefined) return false
  const effect = store.db.statement('SELECT kind, status, run_id FROM effects WHERE effect_id = ?').get(row.deliveredBy)
  if (!effect || effect.kind !== 'turn.steer' || effect.status !== 'succeeded') return false
  const run = typeof effect.run_id === 'string' ? store.getRun(effect.run_id) : null
  return run?.status === 'completed'
}

/** A row whose redelivery gave up (`restoreUndeliveredRows` flags it `deliveryFailed`). */
export function isExhaustedRow(row: InboxRecord): boolean {
  return (row.payload as { deliveryFailed?: unknown } | null)?.deliveryFailed === true
}

/** The run that carried a delivered row ended because the user stopped it. */
function deliveryStoppedByUser(store: RunStore, row: InboxRecord): boolean {
  if (!row.deliveredBy) return false
  const effect = store.db.statement('SELECT run_id FROM effects WHERE effect_id = ?').get(row.deliveredBy)
  const runId = typeof effect?.run_id === 'string' ? effect.run_id : null
  const run = runId ? store.getRun(runId) : null
  return Boolean(run && TERMINAL_RUN_STATUSES.has(run.status) && stoppedByPerson(run.outcome))
}

function actionableInbox(store: RunStore, threadId: string): InboxRecord[] {
  const inbox = new Inbox(store)
  return [...inbox.listByStatus(threadId, 'pending'), ...inbox.listByStatus(threadId, 'delivered')].filter((row) =>
    isActionableRow(store, row)
  )
}

/** A wake or steer effect for the thread is waiting or running. */
function hasInFlightDeliveryEffect(store: RunStore, threadId: string): boolean {
  return Boolean(
    store.db
      .statement(
        `SELECT 1 FROM effects WHERE thread_id = ? AND status IN ('pending', 'running')
           AND (kind = 'turn.steer' OR (kind = 'turn.start' AND json_extract(payload, '$.kind') = 'wake')) LIMIT 1`
      )
      .get(threadId)
  )
}

/**
 * The cheap inputs first; the provider's callback last. Each is a read of the current state. The hold needs one cause,
 * so by default the reads stop at the first that holds (later inputs read false); `complete` reads every one, for a
 * status view that says why (`holdReasonsOf`).
 */
export function childBusyInputs(store: RunStore, threadId: string, options: { complete?: boolean } = {}): ChildBusyInputs {
  const all = options.complete === true
  const runningOutboundDelegation = Boolean(
    // A bot's chat is not busy with its work: that is the bots' (`delegation/botWork.ts`). Nor is a thread with a review
    // a person started from it (`delegation/directFork.ts`): that review never holds it.
    store.db.statement(`SELECT 1 FROM delegations WHERE parent_thread_id = ? AND status = 'running' AND NOT ${BOT_WORK_ROW_SQL} AND NOT ${DIRECT_FORK_ROW_SQL} LIMIT 1`).get(threadId)
  )
  const unconsumedInbox = actionableInbox(store, threadId).length > 0
  const inFlightEffects = hasInFlightDeliveryEffect(store, threadId)
  const unreadSteers = !all && (runningOutboundDelegation || unconsumedInbox || inFlightEffects) ? false : store.hasUnreadSteers(threadId)
  const threadBackgroundWork =
    !all && (runningOutboundDelegation || unconsumedInbox || inFlightEffects || unreadSteers) ? false : store.threadBackgroundWork(threadId)
  const providerBackgroundWork =
    !all && (runningOutboundDelegation || unconsumedInbox || inFlightEffects || unreadSteers || threadBackgroundWork) ? false : store.providerBackgroundWork(threadId)
  return { runningOutboundDelegation, unconsumedInbox, inFlightEffects, providerBackgroundWork, threadBackgroundWork, unreadSteers }
}

/**
 * Whether thread `threadId`, whose turn ended, is about to run again by itself: a subagent of it still works, or what one
 * told it waits to start its next turn. Read in the moment between a subagent's end and the turn that answers it, so that
 * moment never reads as the thread being done. Background work is left out, as it may go on for days, and so is an effect
 * in flight: the one that started a turn is still open as that turn ends.
 */
export function nextTurnComes(store: RunStore, threadId: string): boolean {
  const inputs = childBusyInputs(store, threadId)
  return inputs.runningOutboundDelegation || inputs.unconsumedInbox
}

/** What `nextTurnComes` counts, by whose it is: the runs whose subagents still work for the thread, and the rows that wait for its next turn. */
export function nextTurnWaits(store: RunStore, threadId: string): { parentRunIds: string[]; inboxIds: string[] } {
  const rows = store.db.statement(`SELECT DISTINCT parent_run_id FROM delegations WHERE parent_thread_id = ? AND status = 'running' AND NOT ${BOT_WORK_ROW_SQL} AND NOT ${DIRECT_FORK_ROW_SQL}`).all(threadId)
  return { parentRunIds: rows.map((row) => String(row.parent_run_id)), inboxIds: actionableInbox(store, threadId).map((row) => row.inboxId) }
}

/** The causes `inputs` hold, in `SubagentHoldReason` order. A live run is not one: its status says so. */
export function holdReasonsOf(inputs: ChildBusyInputs): SubagentHoldReason[] {
  const reasons: SubagentHoldReason[] = []
  if (inputs.runningOutboundDelegation) reasons.push('subagents')
  if (inputs.unconsumedInbox) reasons.push('inbox')
  if (inputs.inFlightEffects) reasons.push('delivery')
  if (inputs.unreadSteers) reasons.push('unread_steers')
  if (inputs.threadBackgroundWork) reasons.push('background_work')
  if (inputs.providerBackgroundWork) reasons.push('provider_background_work')
  return reasons
}

/** Every cause that holds `threadId` now (`childBusyInputs` read in full); empty when nothing does. */
export function childHoldReasons(store: RunStore, threadId: string): SubagentHoldReason[] {
  return holdReasonsOf(childBusyInputs(store, threadId, { complete: true }))
}

/** Whether `threadId` is busy now: the hold of every delegation that waits on it. */
export function childBusy(store: RunStore, threadId: string): boolean {
  if (hasLiveRun(store, threadId)) return true
  return isChildBusy([], childBusyInputs(store, threadId))
}

/** Sources of the runs a subagent's result may come from: its tasks, the notices it was woken for, and a person's turns. */
const RESULT_SOURCES: ReadonlySet<string> = new Set([
  'delegation',
  'wake',
  'provider-continuation',
  // A steer that missed its turn runs as the next turn: it is how the subagent answers a notice.
  'steer-late',
  'steer-followup',
  // The continue turn after a usage-limit pause is how a paused subagent finishes its task.
  'resume',
  'resume_now',
  // So is the turn that carries on the work a restart cut off (SPEC §12.9).
  'restart',
  ...FOLLOW_UP_SOURCES
  // Not sources, consistent with `FOLLOW_UP_SOURCES`: `protocol-steer` is a steer a
  // client sent to a live turn (it joins it and has no run of its own to answer), and
  // `lease-race`, `queue`, `schedule`, `workflow-observer`, `protocol` and local actions are not a
  // person asking the subagent something or a notice it answers.
])

/**
 * Whether a run of a subagent may be the source of a task's result: a terminal run with a
 * conversational source (local actions never are), whether or not it produced
 * text. A run that never started said nothing (a wake cancelled before it ran, a queued message the
 * user removed), so it counts only for the task it belongs to (`ownRunId`), whose outcome it is.
 */
export function isResultRun(run: RunRecord, ownRunId: string): boolean {
  if (!TERMINAL_RUN_STATUSES.has(run.status) || !RESULT_SOURCES.has(run.source)) return false
  return run.startedAt !== null || run.runId === ownRunId
}

/**
 * The run whose result `delegation` publishes, or null: the latest result run of its own part of the thread, from its
 * own run up to the next task's run. Fifteen tasks queued into one subagent each publish the answer to their own
 * message, never the last one's. A task whose runs started subagents of their own keeps the thread's latest result run
 * (issue #142): the turn that reads their results, after later tasks' runs, is how that task ends. So does a task
 * whose thread was woken once the next task's run was made (`WAKE_SOURCES`): work it left running (a Claude
 * background helper, a monitor, a background command) told the subagent it ended, and the turn that answers that
 * notice, even one Claude folded into the next task's turn, is how the task ends. A task on another computer publishes
 * what that computer sent, which its own run holds, never another turn of its stand-in here.
 */
export function latestResultRun(store: RunStore, delegation: Pick<DelegationRecord, 'childThreadId' | 'childRunId'>): RunRecord | null {
  const runs = store.listRuns(delegation.childThreadId)
  const own = runs.find((run) => run.runId === delegation.childRunId)
  if (own && isRemoteStandIn(store, delegation.childThreadId)) return isResultRun(own, own.runId) ? own : null
  const nextTask = own ? nextTaskOrdinal(store, delegation.childThreadId, own.ordinal) : undefined
  const part = own && nextTask !== undefined ? runs.filter((run) => run.ordinal >= own.ordinal && run.ordinal < nextTask) : undefined
  const wokenLater = nextTask !== undefined && runs.some((run) => run.ordinal > nextTask && WAKE_SOURCES.has(run.source))
  const scope = part && !wokenLater && !startedSubagents(store, delegation.childThreadId, part) ? part : runs
  return scope.find((run) => isResultRun(run, delegation.childRunId)) ?? null
}

/** Sources of the runs that answer a notice the subagent was woken for, whether the run happened or was folded into a live turn. */
const WAKE_SOURCES: ReadonlySet<string> = new Set(['wake', 'provider-continuation'])

/** The ordinal of the first run of `threadId` after `ordinal` that is a task's own run, if any. */
function nextTaskOrdinal(store: RunStore, threadId: string, ordinal: number): number | undefined {
  const row = store.db
    .statement(
      `SELECT MIN(r.ordinal) AS next FROM delegations d JOIN runs r ON r.run_id = d.child_run_id
       WHERE d.child_thread_id = ? AND r.thread_id = ? AND r.ordinal > ?`
    )
    .get(threadId, threadId, ordinal)
  return typeof row?.next === 'number' ? row.next : undefined
}

/** Whether any of `runs` (of `threadId`) delegated a task of its own. */
function startedSubagents(store: RunStore, threadId: string, runs: readonly RunRecord[]): boolean {
  const started = store.db.statement(`SELECT 1 FROM delegations WHERE parent_thread_id = ? AND parent_run_id = ? AND NOT ${DIRECT_FORK_ROW_SQL} LIMIT 1`)
  return runs.some((run) => Boolean(started.get(threadId, run.runId)))
}

/**
 * A run another thread's agent can wait on: a message an agent sent (`mcp`), a run such a message joined, or the run
 * that continues one (the resume after a usage-limit pause). Outside a subagent, only these and a person's send from another
 * computer keep their final text (`recordRunResultText`): a person's turns here and a schedule's are not retained.
 */
function waitableRun(store: RunStore, run: Pick<RunRecord, 'threadId' | 'runId' | 'source' | 'outcome'>, depth = 0): boolean {
  if (run.source === 'mcp' || run.outcome?.sentByAgent) return true
  // A run an agent's message joined: its sender waits for this reply, whoever started it.
  if (store.agentMessageJoined(run.threadId, run.runId)) return true
  const earlier = run.outcome?.continuationOf
  if (!earlier || depth >= 5) return false
  const continued = store.getRun(earlier)
  return continued ? waitableRun(store, continued, depth + 1) : false
}

/**
 * Keeps the final text of a run next to its terminal status: a subagent's conversational run, so a task
 * that publishes later (once the subagent stops waiting) still has it, and a run an agent sent, so
 * `thread_wait` returns the text of the run it waited for and never another run's. Written in the
 * run's terminal transaction; capped. Removed with the thread's other records (`deleteRunResults`).
 */
export function recordRunResultText(store: RunStore, run: RunRecord, text: string | undefined): void {
  if (!text?.trim()) return
  let max = DELEGATION_RESULT_MAX_CHARS
  if (!waitableRun(store, run)) {
    const subagent =
      RESULT_SOURCES.has(run.source) &&
      store.db.statement(`SELECT 1 FROM thread_lineage WHERE thread_id = ? AND relationship = 'subagent'`).get(run.threadId)
    if (!subagent) {
      // A message sent from another computer: that computer may wait for its
      // reply (`runs.wait`, as the command line's one-shot send does). A shorter copy is kept than a subagent's.
      if (!senderOf(run)) return
      max = REMOTE_SEND_RESULT_MAX_CHARS
    }
  }
  store.appendEvent({
    threadId: run.threadId,
    runId: run.runId,
    type: 'run.result',
    // A bot's subagent keeps its whole text: its work pages through it (`subagent_result` with `from`), never a cut copy.
    payload: { runId: run.runId, text: botSubagentRun(store, run.runId) ? text : text.slice(0, max) }
  })
}

/**
 * How much of a remote send's final text is kept: more than another computer reads of it (`runs.wait` answers 4,000
 * characters), so it can tell the reply was longer.
 */
export const REMOTE_SEND_RESULT_MAX_CHARS = 8_000

/** Whether the run is a bot subagent's turn (its delegation carries a bot). */
function botSubagentRun(store: RunStore, runId: string): boolean {
  return Boolean(store.db.statement(`SELECT 1 FROM delegations WHERE child_run_id = ? AND bot_id IS NOT NULL`).get(runId))
}

/**
 * Removes the final texts kept for a thread's runs (all of them, or the given runs'): the thread was purged,
 * or the turn that produced them was undone or deleted. Returns how many were removed.
 */
export function deleteRunResults(store: RunStore, threadId: string, runIds?: readonly string[]): number {
  if (runIds && runIds.length === 0) return 0
  return store.db.transaction(() => {
    if (!runIds) return Number(store.db.statement(`DELETE FROM thread_events WHERE thread_id = ? AND type = 'run.result'`).run(threadId).changes ?? 0)
    let removed = 0
    for (const runId of runIds)
      removed += Number(store.db.statement(`DELETE FROM thread_events WHERE thread_id = ? AND run_id = ? AND type = 'run.result'`).run(threadId, runId).changes ?? 0)
    return removed
  })
}

/** The final text `recordRunResultText` kept for a run, when it has one. */
export function readRunResultText(store: RunStore, threadId: string, runId: string): string | undefined {
  const row = store.db
    .statement(`SELECT payload FROM thread_events WHERE thread_id = ? AND run_id = ? AND type = 'run.result' ORDER BY seq DESC LIMIT 1`)
    .get(threadId, runId)
  if (!row) return undefined
  const text = (JSON.parse(String(row.payload)) as { text?: unknown }).text
  return typeof text === 'string' ? text : undefined
}

/** Shown as the result of a task whose subagent ended its turn without saying anything. */
export const NO_FINAL_MESSAGE = 'Subagent finished without a final message.'

function resultOf(store: RunStore, run: RunRecord): DelegationResult {
  const text = readRunResultText(store, run.threadId, run.runId)
  const result = childResult(run, text)
  return {
    ...(run.status === 'completed' && !text?.trim() ? { ...result, text: NO_FINAL_MESSAGE } : result),
    runId: run.runId
  }
}

/** The failure a task publishes when the notice it was waiting on could not be delivered. */
function deliveryFailureResult(row: InboxRecord, run: RunRecord | null): DelegationResult {
  const detail = row.payload as { attempts?: unknown; lastError?: unknown } | null
  const attempts = typeof detail?.attempts === 'number' ? ` after ${detail.attempts} attempts` : ''
  const cause = typeof detail?.lastError === 'string' && detail.lastError ? `: ${detail.lastError}` : ''
  return {
    runStatus: 'failed',
    // Neutral: the row can be a result, a restart note or a notice of any kind.
    error: `A notice the subagent was waiting on could not be delivered${attempts}${cause}`,
    ...(run ? { runId: run.runId } : {})
  }
}

/**
 * Publishes the `running` delegations into `childThreadId` once the child is no longer busy, and
 * returns them. Every one publishes together, each with the result of its own latest conversational
 * run (`latestResultRun`, `isResultRun`): its text, else its error, else `NO_FINAL_MESSAGE`, with the
 * outcome of that run. If a notice the child was waiting on could not be delivered (an exhausted row newer than the
 * task), the task publishes `failed` with that error instead, so the parent hears. A cancelled
 * delegation is never published. A direct review's reply is shared with its parent here too (`shareReviewReply`).
 *
 * This replaces the immediate publication in a run's terminal write. It runs on every change of
 * what the predicate reads (`RunStore.settleHold`): a run of the child ending, an inbox row of it
 * changing, a wake or steer effect for it changing status (`EffectOutbox`, so lease reclaim and boot
 * included), a delegation of its own leaving `running`, a queue entry that carried notices being
 * removed, the provider's background work changing, and boot. Joins the caller's transaction, never
 * throws for state it can read, and publishes each delegation at most once.
 */
export function settleWaitingDelegations(store: RunStore, childThreadId: string): DelegationRecord[] {
  const waiting = store.db
    .statement(`SELECT 1 FROM delegations WHERE child_thread_id = ? AND status = 'running' LIMIT 1`)
    .get(childThreadId)
  if (!waiting) return []
  return store.db.transaction(() => {
    const delegations = new Delegations(store)
    const lineage = delegations.getLineage(childThreadId)
    if (!lineage || lineage.relationship !== 'subagent') return []
    if (childBusy(store, childThreadId)) return []
    const exhausted = new Inbox(store).listByStatus(childThreadId, 'delivered').filter(isExhaustedRow)
    const published: DelegationRecord[] = []
    for (const candidate of delegations.listForChildThread(childThreadId)) {
      const delegation = delegations.get(candidate.delegationId)
      if (!delegation || delegation.status !== 'running') continue
      const undelivered = exhausted.find((row) => row.createdAt >= delegation.createdAt)
      const source = latestResultRun(store, delegation)
      const result = undelivered
        ? deliveryFailureResult(undelivered, source)
        : source
          ? resultOf(store, source)
          : ({ runStatus: 'failed', error: 'The subagent has no finished run.' } satisfies DelegationResult)
      published.push(delegations.publish(delegation, result))
      if (source && isDirectForkDelegation(delegation.delegationId) && result.runStatus === 'completed' && result.text && result.text !== NO_FINAL_MESSAGE)
        shareReviewReply(new ContextTransfers(store), {
          parentThreadId: delegation.parentThreadId,
          childThreadId,
          sourceRunOrdinal: source.ordinal,
          text: result.text,
          model: delegation.model
        })
    }
    return published
  })
}
