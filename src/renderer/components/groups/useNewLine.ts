import { useRef } from 'react'
import type { GroupMessage } from '../../../shared/groupMessages'

/** `at`: the first message that is new. */
export type NewFrom = { at: string; count: number }
type Shown = Pick<GroupMessage, 'messageId' | 'sequence' | 'memberId' | 'botId' | 'alsoInChannel' | 'removed'>

/**
 * Where the new messages of a list begin. It is found once the list is there (`ready`), from how many were unread before
 * it was opened, and stays there while it is open: reading them doesn't move it. Coming back to the window finds it again.
 */
export function useNewLine(messages: readonly Shown[] | undefined, { me, unread, ready, seen, maxRead, inReplies }: {
  me: string
  /** Unread as it was opened. */
  unread: number
  ready: boolean
  seen: boolean
  maxRead?: string
  /** A reply that stands in the channel too is new there, not here. */
  inReplies?: boolean
}): NewFrom | undefined {
  const line = useRef<{ was: 'opened' | 'seen' | 'away'; from?: NewFrom }>(undefined)
  if (ready && messages) {
    const counted = () => messages.filter((m) => (m.botId || m.memberId !== me) && !m.removed && !(inReplies && m.alsoInChannel))
    const before = line.current
    if (!before) {
      const first = unread > 0 ? counted().slice(-unread)[0] : undefined
      line.current = { was: seen ? 'seen' : 'opened', from: first && { at: first.messageId, count: unread } }
    } else if (seen && before.was === 'away' && maxRead !== undefined) {
      const missed = counted().filter((m) => BigInt(m.sequence) > BigInt(maxRead))
      line.current = { was: 'seen', from: missed[0] && { at: missed[0].messageId, count: missed.length } }
    } else if (seen) before.was = 'seen'
    else if (before.was === 'seen') before.was = 'away'
  }
  return line.current?.from
}
