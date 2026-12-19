import {
  SUBAGENT_TAKEAWAY_MAX_CHARS,
  type SubagentTakeaway,
  type SubagentTakeawayCancelRequest,
  type SubagentTakeawayCancelResult,
  type SubagentTakeawayRequest,
  type SubagentSummary,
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
  // Gone either way: removed now, already delivered, or never there. Only that takeaway: a newer one attached meanwhile
  // stays.
  if (result.cancelled || result.code !== 'delivering') {
    patchSubagent(request.threadId, childThreadId, (entry) => {
      if (entry.pendingTakeaway?.transferId !== request.transferId) return entry
      const { pendingTakeaway: _removed, ...rest } = entry
      return rest
    })
  }
  return result
}

/** Shows the answer at once in the subagent list the app holds; the daemon's next list says the same. */
function showTakeaway(threadId: string, childThreadId: string, takeaway: SubagentTakeaway): void {
  patchSubagent(threadId, childThreadId, (entry) => ({ ...entry, pendingTakeaway: takeaway }))
}

/** Changes one live subagent row of `threadId`, leaving every other row and the removed subagents as they are. */
function patchSubagent(threadId: string, childThreadId: string, patch: (entry: SubagentSummary) => SubagentSummary): void {
  useAppStore.setState((state) => {
    const list = state.subagentsByParent[threadId]
    const at = list?.findIndex((entry) => entry.childThreadId === childThreadId) ?? -1
    if (!list || at < 0) return state
    const next = patch(list[at]!)
    if (next === list[at]) return state
    return { subagentsByParent: { ...state.subagentsByParent, [threadId]: list.map((entry, index) => (index === at ? next : entry)) } }
  })
}

/** Longest tooltip a takeaway or excerpt gets; the whole text is a click away. */
const TOOLTIP_CHARS = 240

/** `text` for a tooltip: whole when short, else cut at a word with an ellipsis. */
export function tooltipText(text: string, max = TOOLTIP_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const room = flat.slice(0, max - 1)
  const word = room.lastIndexOf(' ')
  return `${(word >= max * 0.6 ? room.slice(0, word) : room).trimEnd()}…`
}

/** For tests. */
export function resetTakeawaysForTest(): void {
  unanswered.clear()
}
