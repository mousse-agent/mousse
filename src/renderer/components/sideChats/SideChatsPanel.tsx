import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useAppStore } from '../../stores/appStore'
import { canStartSideChat, listedSideChats, newSideChat, openSideChat, shownSideChat, sideChatTitle } from '../../stores/sideChatsStore'
import { MessageSquare, Plus } from '../../lib/icons'
import { formatAgo } from '../../lib/formatAgo'
import { SideThreadColumn } from './SideThreadColumn'
import '../sideCard/lineage.css'
import './sideChats.css'

/** Relative times are minutes-coarse: a slow tick keeps them fresh. */
const LIST_TICK_MS = 30_000

/**
 * The Side chats panel of the open thread: its side chats (forks of it that live only here), as the list or the one
 * whose tab is selected. Nothing said here reaches the thread.
 */
export function SideChatsPanel() {
  const parent = useAppStore((state) => state.threads.find((thread) => thread.id === state.activeThreadId))
  const parentId = parent?.id ?? null
  const open = useAppStore((state) => shownSideChat(state, parentId))
  if (!parent) return <div className="side-chats-panel"><p className="side-chats-note">Open a thread to ask on the side.</p></div>
  return (
    <div className="side-chats-panel">
      {open
        ? <SideThreadColumn key={open.id} threadId={open.id} thread={open} kind="sideChat" />
        : <SideChatList parentId={parent.id} />}
    </div>
  )
}

function SideChatList({ parentId }: { parentId: string }) {
  const chats = useAppStore(useShallow((state) => listedSideChats(state, parentId)))
  // A side chat forks a finished run: until the thread's first one ends there is nothing to fork, so New waits.
  const forkable = useAppStore((state) => canStartSideChat(state, parentId))
  const newTitle = forkable ? 'Fork this thread into a side chat' : 'Send this thread a message first'
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), LIST_TICK_MS)
    return () => window.clearInterval(timer)
  }, [])

  if (chats.length === 0) {
    return (
      <div className="side-chats-empty">
        <p>Ask on the side. Nothing here joins this thread.</p>
        <button type="button" className="side-chats-new" title={newTitle} disabled={!forkable} onClick={() => newSideChat(parentId)}>
          <Plus size={14} aria-hidden />
          <span>New side chat</span>
        </button>
      </div>
    )
  }
  return (
    <ul className="lineage-list side-chats-list" aria-label="Side chats">
      <li className="lineage-item">
        <button type="button" className="lineage-row side-chats-new-row" title={newTitle} disabled={!forkable} onClick={() => newSideChat(parentId)}>
          <span className="side-chats-icon"><Plus size={14} aria-hidden /></span>
          <span className="lineage-text"><span className="lineage-name">New side chat</span></span>
        </button>
      </li>
      {chats.map((chat) => {
        const title = sideChatTitle(chat)
        const updated = Date.parse(chat.updatedAt)
        return (
          <li key={chat.id} className="lineage-item">
            <button type="button" className="lineage-row" title={title} onClick={() => openSideChat(parentId, chat.id)}>
              <span className="side-chats-icon"><MessageSquare size={14} aria-hidden /></span>
              <span className="lineage-text">
                <span className="lineage-name">{title}</span>
                {chat.lastReply && <span className="lineage-model">{chat.lastReply}</span>}
              </span>
              {Number.isFinite(updated) && <span className="lineage-status">{formatAgo(updated, now)}</span>}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
