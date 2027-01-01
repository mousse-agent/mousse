import { useEffect, useState } from 'react'
import type { GroupMessage } from '../../../shared/groupMessages'
import { ArrowUp } from '../../lib/icons'

/** Which of these messages somebody can see in the transcript now. */
function useOnScreen(log: HTMLElement | null, ids: readonly string[], drawn: unknown): ReadonlySet<string> {
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set())
  const key = ids.join()
  useEffect(() => {
    if (!log || !key || typeof IntersectionObserver === 'undefined') return setSeen(new Set())
    const now = new Set<string>()
    const rows = new IntersectionObserver(
      (changes) => {
        for (const { target, isIntersecting } of changes) now[isIntersecting ? 'add' : 'delete']((target as HTMLElement).dataset.messageId!)
        setSeen(new Set(now))
      },
      { root: log }
    )
    for (const id of key.split(',')) {
      const row = log.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
      if (row) rows.observe(row)
    }
    return () => rows.disconnect()
  }, [log, key, drawn])
  return seen
}

/**
 * Over the messages of a channel: that there are new replies to messages which are not in sight, or not even loaded. The
 * press opens those with the newest reply, and the line goes on to the next. `unread`: all new replies in the channel.
 */
export function NewReplies({ log, to, messages, unread, onOpen }: {
  log: HTMLElement | null
  to: readonly string[]
  messages: ReadonlyMap<string, GroupMessage> | undefined
  unread: number
  onOpen(messageId: string): void
}) {
  const seen = useOnScreen(log, to, messages)
  const hidden = to.filter((id) => !seen.has(id))
  const shown = to.filter((id) => seen.has(id)).reduce((sum, id) => sum + (messages?.get(id)?.replies?.unread ?? 0), 0)
  if (!hidden.length) return null
  const count = Math.max(hidden.length, unread - shown)
  return (
    <button type="button" className="group-new-replies" onClick={() => onOpen(hidden[0])}>
      <ArrowUp size={14} aria-hidden="true" />
      {count === 1 ? '1 new reply' : `${count} new replies`}
    </button>
  )
}
