import type { UIMessage } from 'ai'
import type { SubagentSummary } from '../../../shared/subagents'

/**
 * Reviews a person started from the composer (issue #3456, `forkedFrom.origin` `direct`) have no tool call in their
 * parent's transcript, so no row of it shows them. They are drawn in the parent's timeline at the end of the turn that
 * holds the message their copy of the conversation ends after (`forkedFrom.headEntryId`). A review whose anchor is not
 * in the loaded messages (an empty copy, or an older page not read yet) goes after the last turn. A review the parent's
 * agent started (`origin` `agent`) is shown on that agent's call instead, and never here.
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

/** Where each direct review goes: the index of its turn, mapped to its reviews in order. */
export function placeDirectReviews(turns: readonly PlacementTurn[], reviews: readonly SubagentSummary[]): Map<number, SubagentSummary[]> {
  const placed = new Map<number, SubagentSummary[]>()
  if (turns.length === 0 || reviews.length === 0) return placed
  const turnOf = new Map<string, number>()
  turns.forEach((turn, index) => {
    const ids = new Set<string>()
    if (turn.userMsg) idsOf(turn.userMsg, ids)
    for (const message of turn.assistantMsgs) idsOf(message, ids)
    for (const id of ids) if (!turnOf.has(id)) turnOf.set(id, index)
  })
  for (const review of reviews) {
    const anchor = review.forkedFrom?.headEntryId
    const index = (anchor ? turnOf.get(anchor) : undefined) ?? turns.length - 1
    const list = placed.get(index)
    if (list) list.push(review)
    else placed.set(index, [review])
  }
  return placed
}
