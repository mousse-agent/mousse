import {
  type SubagentTakeaway,
  type SubagentTakeawayCancelRequest,
  type SubagentTakeawayCancelResult,
  type SubagentTakeawayRequest,
  type SubagentSummary,
  type SubagentTakeawayResult
} from '../../shared/subagents'
import { useAppStore } from '../stores/appStore'

/**
 * A forked subagent's takeaway for its parent (issue #3456): the review's reply, which the service
 * attaches to the parent's next message by itself, or the person's own edit of it. Each is delivered once. Sending is safe to retry: a try whose answer never came keeps its request id, so sending
 * the same text again attaches it at most once; edited text gets a new id.
 */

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
  // Gone either way: removed now, going out with the message that is starting, already delivered, or never there. Only
  // that takeaway: a newer one attached meanwhile stays.
  patchSubagent(request.threadId, childThreadId, (entry) => {
    if (entry.pendingTakeaway?.transferId !== request.transferId) return entry
    const { pendingTakeaway: _removed, ...rest } = entry
    return rest
  })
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
