import { useEffect, useMemo, useState } from 'react'
import { isTurnActivePhase } from '../../../shared/types'
import { sideChatsOf } from '../../../shared/threadLineage'
import { useAppStore } from '../../stores/appStore'
import { sideChatTitle, useOpenSideChat, useSideChatsStore, watchSideChats } from '../../stores/sideChatsStore'
import { MessagesSquare, Plus } from '../../lib/icons'
import { formatAgo } from '../../lib/formatAgo'
import { errorCodeOf } from '../../lib/threadSetup'
import { sendErrorLine } from '../../lib/errorText'
import { SideThreadColumn } from './SideThreadColumn'
import '../sideCard/lineage.css'
import './sideChats.css'

/** Relative times are minutes-coarse: a slow tick keeps them fresh. */
const LIST_TICK_MS = 30_000

/**
 * The Side chats panel of the open thread: its side chats (forks of it that live only here), one of them open as a
 * chat, or the list. Nothing said here reaches the thread.
 */
export function SideChatsPanel() {
  const parent = useAppStore((state) => state.threads.find((thread) => thread.id === state.activeThreadId))
  const parentId = parent?.id ?? null
  const open = useOpenSideChat(parentId)
  useEffect(() => watchSideChats(), [])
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
  const threads = useAppStore((state) => state.threads)
  const chats = useMemo(() => sideChatsOf(parentId, threads), [parentId, threads])
  const [creating, setCreating] = useState(false)
  // A side chat forks a finished run: until the thread's first one ends there is nothing to fork, so New waits.
  const forkable = useAppStore((state) => {
    if (state.activeThreadId !== parentId) return true
    const asked = state.messages.filter((message) => message.role === 'user').length
    const phase = state.turnStates[parentId]?.phase
    return asked > 1 || (asked === 1 && !(phase && isTurnActivePhase(phase)))
  })
  const newTitle = forkable ? 'Fork this thread into a side chat' : 'Send this thread a message first'
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), LIST_TICK_MS)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => setError(null), [parentId])

  const create = async () => {
    if (creating) return
    setCreating(true)
    setError(null)
    try {
      const { threadId } = await window.mousse.threads.newSideChat(parentId)
      if (useAppStore.getState().activeThreadId === parentId) useSideChatsStore.getState().open(parentId, threadId)
    } catch (caught) {
      setError(errorCodeOf(caught) === 'no_forkable_run' ? 'Nothing to fork yet: send this thread a message first.' : sendErrorLine(caught))
    } finally {
      setCreating(false)
    }
  }

  if (chats.length === 0) {
    return (
      <div className="side-chats-empty">
        <p>Ask on the side. Nothing here joins this thread.</p>
        <button type="button" className="side-chats-new" title={newTitle} disabled={creating || !forkable} onClick={() => void create()}>
          <Plus size={14} aria-hidden />
          <span>New side chat</span>
        </button>
        {error && <p className="side-chats-error" role="alert">{error}</p>}
      </div>
    )
  }
  return (
    <>
      <ul className="lineage-list side-chats-list" aria-label="Side chats">
        <li className="lineage-item">
          <button type="button" className="lineage-row side-chats-new-row" title={newTitle} disabled={creating || !forkable} onClick={() => void create()}>
            <span className="side-chats-icon"><Plus size={14} aria-hidden /></span>
            <span className="lineage-text"><span className="lineage-name">New side chat</span></span>
          </button>
        </li>
        {chats.map((chat) => {
          const title = sideChatTitle(chat)
          const updated = Date.parse(chat.updatedAt)
          return (
            <li key={chat.id} className="lineage-item">
              <button type="button" className="lineage-row" title={title} onClick={() => useSideChatsStore.getState().open(parentId, chat.id)}>
                <span className="side-chats-icon"><MessagesSquare size={14} aria-hidden /></span>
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
      {error && <p className="side-chats-error" role="alert">{error}</p>}
    </>
  )
}
