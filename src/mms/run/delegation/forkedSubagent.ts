import { takeawayDraft, type SubagentForkOrigin, type SubagentTakeaway } from '../../../shared/subagents'
import type { ContextTransfers } from '../handoff/Transfers'
import type { DelegationRecord, TransferRecord } from '../types'

/**
 * Forked subagents (issue #3456) in the run database. A forked subagent is an ordinary subagent whose delegation wrote a
 * `fork` transfer into its thread (`payload.subagentFork`), which its first turn claims like a fork's first message.
 * A takeaway is a `merge_back` transfer from a subagent into its parent (`payload.kind: 'takeaway'`), which the parent's
 * next sent message claims. Neither needs a column or a transfer type of its own.
 */

/** The `fork` transfer payload key of a forked subagent's transfer (a thread fork's has none). */
export const SUBAGENT_FORK_KEY = 'subagentFork'

/** `payload.kind` of a subagent's takeaway transfer. */
export const TAKEAWAY_KIND = 'takeaway'

/** What a forked subagent's `fork` transfer records under `payload.subagentFork`. */
export interface SubagentForkPayload extends SubagentForkOrigin {
  sourceRunId: string
  /** The delegation that started it. */
  delegationId: string
}

/** The forked subagent's record on its `fork` transfer, or undefined for any other transfer. */
export function subagentForkOf(transfer: Pick<TransferRecord, 'type' | 'payload'>): SubagentForkPayload | undefined {
  if (transfer.type !== 'fork') return undefined
  const value = transfer.payload[SUBAGENT_FORK_KEY]
  return value && typeof value === 'object' ? (value as SubagentForkPayload) : undefined
}

/** What the app shows of a fork (`SubagentSummary.forkedFrom`). */
export function forkOriginOf(payload: SubagentForkPayload): SubagentForkOrigin {
  const { delegationId: _delegationId, sourceRunId: _sourceRunId, ...origin } = payload
  return origin
}

export function isTakeawayTransfer(transfer: Pick<TransferRecord, 'type' | 'payload'>): boolean {
  return transfer.type === 'merge_back' && transfer.payload.kind === TAKEAWAY_KIND
}

export function takeawayOf(transfer: TransferRecord): SubagentTakeaway {
  return { transferId: transfer.transferId, childThreadId: transfer.sourceThreadId, text: String(transfer.payload.text ?? ''), createdAt: transfer.createdAt }
}

/** The takeaways of `childThreadId` that `parentThreadId` has neither taken nor started to take. */
function waitingTakeaways(transfers: ContextTransfers, parentThreadId: string, childThreadId: string): TransferRecord[] {
  return transfers
    .listPending(parentThreadId, 'merge_back')
    .filter((transfer) => isTakeawayTransfer(transfer) && transfer.sourceThreadId === childThreadId && typeof transfer.payload.claimedByAttemptId !== 'string')
}

export interface NewTakeaway {
  parentThreadId: string
  childThreadId: string
  sourceRunOrdinal: number
  text: string
  model?: string | null
}

/** Writes a takeaway in place of the same subagent's waiting one. Joins the caller's transaction. */
export function putTakeaway(transfers: ContextTransfers, input: NewTakeaway, extra: Record<string, unknown> = {}): TransferRecord {
  for (const earlier of waitingTakeaways(transfers, input.parentThreadId, input.childThreadId))
    transfers.setStatus({ transferId: earlier.transferId, from: 'pending', to: 'superseded' })
  return transfers.create({
    type: 'merge_back',
    sourceThreadId: input.childThreadId,
    targetThreadId: input.parentThreadId,
    sourceRunOrdinal: input.sourceRunOrdinal,
    payload: { kind: TAKEAWAY_KIND, text: input.text, ...(input.model ? { model: input.model } : {}), ...extra }
  })
}

/**
 * A finished direct review's reply goes to its parent's next sent message by itself. It replaces the reply of an earlier
 * round that still waits, but never text a person attached or edited (`auto` absent). A reply over the limit is cut
 * and marked (`cut`), so the parent's agent is told where the rest is.
 */
export function shareReviewReply(transfers: ContextTransfers, input: NewTakeaway): void {
  const text = takeawayDraft(input.text)
  if (!text) return
  if (waitingTakeaways(transfers, input.parentThreadId, input.childThreadId).some((transfer) => transfer.payload.auto !== true)) return
  putTakeaway(transfers, { ...input, text }, { auto: true, ...(text !== input.text.trim() ? { cut: true } : {}) })
}

/**
 * A forked subagent a person started from the app (`subagents.fork`, issue #3456): a review that runs on its own. Its
 * delegation id carries this prefix, so the run database marks it without a column of its own:
 *
 * - It never wakes or steers its parent, and never makes it busy: its result is published with no inbox row and
 *   acknowledged at once. The person reads it on the card, and its reply waits as a takeaway for the parent's next sent
 *   message (`shareReviewReply`), so the parent's agent knows it without a turn of its own.
 * - It never holds its parent: a parent that is itself a subagent publishes its own result while the review runs.
 *
 * Every later task of the same subagent (an agent's `thread_send`) is an ordinary delegation and reports as usual.
 */
export const DIRECT_FORK_DELEGATION_PREFIX = 'delegation:direct-fork:'

/** SQL that is true for a direct forked review's delegation row. */
export const DIRECT_FORK_ROW_SQL = `substr(delegation_id, 1, ${DIRECT_FORK_DELEGATION_PREFIX.length}) = '${DIRECT_FORK_DELEGATION_PREFIX}'`

export function isDirectForkDelegation(delegationId: string): boolean {
  return delegationId.startsWith(DIRECT_FORK_DELEGATION_PREFIX)
}

/**
 * Whether what a subagent does now is a person's review (`tasks`: its delegations, oldest first): its latest running
 * task is a direct fork's, or, with none running, its first task was. Such work asks the person, never its parent: its
 * questions, notes and missing capabilities are not delivered to the parent's agent.
 */
export function isDirectReviewWork(tasks: readonly Pick<DelegationRecord, 'delegationId' | 'status'>[]): boolean {
  const current = tasks.filter((task) => task.status === 'running').at(-1) ?? tasks[0]
  return current !== undefined && isDirectForkDelegation(current.delegationId)
}
