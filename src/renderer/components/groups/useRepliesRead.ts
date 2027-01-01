import { useEffect, useReducer, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { pageHidden } from '../../stores/groupHistory'
import type { ProfileChat } from '../../stores/profileGroups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'

/**
 * Reads the replies to a message while they are open. Once read they are kept up to date with their channel. They are
 * read again when the channel starts over, or without live updates whenever it is. `unread`: how many of them were new.
 * `hidden`: something else is in their place. Reading marks as read, so it waits until they show again.
 */
export function useRepliesRead(chat: ProfileChat, view: GroupView, parentId: string, hidden: boolean): { failed?: string; unread: number; retry(): void } {
  const id = chat.key(view)
  const parentOf = () => chat.history.store.getState().channels.get(id)?.copy.messages.get(parentId)
  const [unread, setUnread] = useState(() => parentOf()?.replies?.unread)
  const [failed, setFailed] = useState<string>()
  const [asked, again] = useReducer((n: number) => n + 1, 0)
  // A channel that starts over is read first: its new copy has none of its replies.
  const needed = useStore(chat.history.store, (s) => {
    const shown = s.channels.get(id)
    return !shown?.stale && !shown?.copy.lists.get(parentId)?.live
  })
  const revision = useStore(chat.store, (s) => s.revision)
  // What failed is tried again at the next word that it may work now.
  const words = useGroupsStore((s) => (failed ? s.words + s.openings : 0))
  const reading = useRef(false)
  useEffect(() => {
    const show = () => {
      if (!pageHidden()) again()
    }
    document.addEventListener('visibilitychange', show)
    return () => document.removeEventListener('visibilitychange', show)
  }, [])
  useEffect(() => {
    if (reading.current || hidden || pageHidden() || (!needed && chat.history.live(id))) return
    reading.current = true
    chat.history
      .open(view, parentId)
      .then(
        (page) => {
          setUnread((known) => known ?? (page.parent && 'replies' in page.parent ? page.parent.replies?.unread : 0) ?? 0)
          setFailed(undefined)
        },
        (error: { code?: string } | null) => setFailed(error?.code ?? 'unavailable')
      )
      .finally(() => {
        reading.current = false
      })
  }, [chat, view, id, parentId, needed, revision, words, asked, hidden])
  return {
    failed,
    unread: unread ?? 0,
    retry() {
      chat.history.hurry()
      again()
    }
  }
}
