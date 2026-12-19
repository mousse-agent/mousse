import type { UIMessage } from 'ai'
import type { SubagentSummary } from '../../../shared/subagents'

/**
 * Reviews a person started from the composer (issue #3456, `forkedFrom.origin` `direct`) have no tool call in their
 * parent's transcript, so no row of it shows them. They are drawn in the parent's timeline at the end of the turn that
 * holds the message their copy of the conversation ends after (`forkedFrom.headEntryId`). A review whose anchor is not
 * in the loaded messages (an empty copy, or an older page not read yet) goes by the time it was forked
 * (`placeDirectReviews`). A review the parent's agent started (`origin` `agent`) is shown on that agent's call instead,
 * and never here.
 */

const NONE: readonly SubagentSummary[] = []

/** The thread's direct reviews, oldest first; one shared empty list when it has none. */
export function directReviewsOf(subagents: readonly SubagentSummary[]): readonly SubagentSummary[] {
  const reviews = subagents.filter((subagent) => subagent.forkedFrom?.origin === 'direct' && !subagent.removed)
  if (reviews.length === 0) return NONE
  return reviews.sort((a, b) => Date.parse(a.forkedFrom!.forkedAt) - Date.parse(b.forkedFrom!.forkedAt))
}

/** A turn as placement reads it: the messages it draws, its prompt first. */
export interface PlacementTurn {
  userMsg?: UIMessage
  assistantMsgs: readonly UIMessage[]
}

/** Every message id a drawn row stands for: its own, a steer group's members', and the tool messages it carries as parts. */
function idsOf(message: UIMessage, into: Set<string>): void {
  into.add(message.id)
  const group = (message.metadata as { steerGroup?: unknown } | undefined)?.steerGroup
  if (Array.isArray(group)) for (const member of group as UIMessage[]) idsOf(member, into)
  for (const part of message.parts ?? []) {
    const callId = (part as { toolCallId?: unknown }).toolCallId
    if (typeof callId === 'string') into.add(callId)
  }
}

/** Each turn's ids, kept while the turn is the same object: a streamed delta reads only the turn that changed. */
const turnIds = new WeakMap<PlacementTurn, Set<string>>()

function idsOfTurn(turn: PlacementTurn): Set<string> {
  let ids = turnIds.get(turn)
  if (!ids) {
    ids = new Set<string>()
    if (turn.userMsg) idsOf(turn.userMsg, ids)
    for (const message of turn.assistantMsgs) idsOf(message, ids)
    turnIds.set(turn, ids)
  }
  return ids
}

/** When a turn started: its prompt's time, else its first reply's; null when neither has one. */
function startOf(turn: PlacementTurn): number | null {
  for (const message of [turn.userMsg, ...turn.assistantMsgs]) {
    const at = (message as { createdAt?: unknown } | undefined)?.createdAt
    if (!at) continue
    const ms = at instanceof Date ? at.getTime() : Date.parse(String(at))
    if (Number.isFinite(ms)) return ms
  }
  return null
}

export interface PlacementOptions {
  /** Earlier pages of the transcript are not loaded yet: a review older than every loaded turn waits for its page. */
  earlierUnloaded?: boolean
}

/**
 * Where each direct review goes: the index of its turn, mapped to its reviews in order. A review goes after the turn
 * that holds its anchor. One with no anchor, or whose anchor is not loaded, goes after the latest turn that started at
 * or before it was forked, so it stays put as new turns come and older pages load. One older than every loaded turn is
 * left out while earlier pages are unloaded (its turn is among them), and goes after the first turn otherwise.
 */
export function placeDirectReviews(turns: readonly PlacementTurn[], reviews: readonly SubagentSummary[], options: PlacementOptions = {}): Map<number, SubagentSummary[]> {
  const placed = new Map<number, SubagentSummary[]>()
  if (turns.length === 0 || reviews.length === 0) return placed
  const byTime = (forkedAt: string): number | null => {
    const at = Date.parse(forkedAt)
    if (!Number.isFinite(at)) return turns.length - 1
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const start = startOf(turns[index]!)
      if (start !== null && start <= at) return index
    }
    return options.earlierUnloaded ? null : 0
  }
  for (const review of reviews) {
    const origin = review.forkedFrom!
    const anchor = origin.headEntryId
    const anchored = anchor ? turns.findIndex((turn) => idsOfTurn(turn).has(anchor)) : -1
    const index = anchored >= 0 ? anchored : byTime(origin.forkedAt)
    if (index === null) continue
    const list = placed.get(index)
    if (list) list.push(review)
    else placed.set(index, [review])
  }
  return placed
}
