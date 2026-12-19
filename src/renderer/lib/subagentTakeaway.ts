import {
  SUBAGENT_TAKEAWAY_MAX_CHARS,
  type SubagentTakeaway,
  type SubagentTakeawayCancelRequest,
  type SubagentTakeawayCancelResult,
  type SubagentTakeawayRequest,
  type SubagentTakeawayResult
} from '../../shared/subagents'
import { useAppStore } from '../stores/appStore'

/**
 * A forked subagent's takeaway for its parent (issue #3456): text the person picks from the review, attached to the
 * parent's next message once. Sending is safe to retry: a try whose answer never came keeps its request id, so sending
 * the same text again attaches it at most once; edited text gets a new id.
 */

/** The takeaway a reply starts as: the whole reply when it fits, else cut at a paragraph or word break with an ellipsis. */
export function takeawayDraft(reply: string, max = SUBAGENT_TAKEAWAY_MAX_CHARS): string {
  const text = reply.trim()
  if (text.length <= max) return text
  const room = text.slice(0, max - 1)
  const paragraph = room.lastIndexOf('\n\n')
  const word = room.search(/\s\S*$/)
  const cut = paragraph >= max * 0.6 ? paragraph : word >= max * 0.6 ? word : room.length
  return `${room.slice(0, cut).trimEnd()}…`
}

/** Tries whose answer never came, by parent and subagent: their id and the text they sent. */
const unanswered = new Map<string, { id: string; text: string }>()

export type TakeawaySendResult = SubagentTakeawayResult | { attached: false; code: 'not_sent'; message: string }

/** Attaches `text` as `childThreadId`'s takeaway for `threadId`'s next message. */
export async function sendTakeaway(input: {
  threadId: string
  childThreadId: string
  text: string
  attach: (request: SubagentTakeawayRequest) => Promise<SubagentTakeawayResult>
  newRequestId?: () => string
}): Promise<TakeawaySendResult> {
  const key = `${input.threadId}\u0000${input.childThreadId}`
  const text = input.text.trim()
  const earlier = unanswered.get(key)
  const clientRequestId = earlier && earlier.text === text ? earlier.id : (input.newRequestId ?? (() => crypto.randomUUID()))()
  let result: SubagentTakeawayResult
  try {
    result = await input.attach({ threadId: input.threadId, childThreadId: input.childThreadId, text, clientRequestId })
  } catch (error) {
    unanswered.set(key, { id: clientRequestId, text })
    const message = error instanceof Error && error.message ? error.message : "Couldn't attach the takeaway."
    return { attached: false, code: 'not_sent', message: `${message} Try again.` }
  }
  unanswered.delete(key)
  if (result.attached) showTakeaway(input.threadId, input.childThreadId, result.takeaway)
  return result
}

/** Removes a takeaway its parent has not taken yet. */
export async function removeTakeaway(
  request: SubagentTakeawayCancelRequest,
  childThreadId: string,
  cancel: (request: SubagentTakeawayCancelRequest) => Promise<SubagentTakeawayCancelResult>
): Promise<SubagentTakeawayCancelResult> {
  const result = await cancel(request)
  // Gone either way: removed now, already delivered, or never there.
  if (result.cancelled || result.code !== 'delivering') showTakeaway(request.threadId, childThreadId, null)
  return result
}

/** Shows the answer at once in the subagent list the app holds; the daemon's next list says the same. */
function showTakeaway(threadId: string, childThreadId: string, takeaway: SubagentTakeaway | null): void {
  const state = useAppStore.getState()
  const list = state.subagentsByParent[threadId]
  if (!list?.some((entry) => entry.childThreadId === childThreadId)) return
  state.setSubagents(threadId, list.map((entry) => {
    if (entry.childThreadId !== childThreadId) return entry
    if (takeaway) return { ...entry, pendingTakeaway: takeaway }
    if (!entry.pendingTakeaway) return entry
    const { pendingTakeaway: _removed, ...rest } = entry
    return rest
  }))
}

/** For tests. */
export function resetTakeawaysForTest(): void {
  unanswered.clear()
}
