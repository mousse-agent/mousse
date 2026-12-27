import { useEffect, useMemo, useState } from 'react'
import type { Thread } from '../../../shared/types'
import type { SubagentSummary } from '../../../shared/subagents'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { NodeId } from '../../../shared/net'
import { useAppStore } from '../../stores/appStore'
import { followSideThread, isUnmadeSideChat, refreshSideChat, sideChatMessages, useSideChatsStore } from '../../stores/sideChatsStore'
import { ArrowUpRight, RefreshCw, X } from '../../lib/icons'
import { setThreadHidden } from '../../lib/threadActions'
import { readUnlistedThread } from '../../lib/unlistedThreads'
import { THIS_COMPUTER_NAME, UNKNOWN_COMPUTER_NAME, computerOfTurns, useComputer } from '../../lib/computers'
import { ComputerBadgeView } from '../ComputerBadge'
import { OrchestratorChat } from '../OrchestratorChat'
import { ForkedBreadcrumb, TakeawayBar } from './ForkedReviewSide'
import { ipcErrorLine } from '../../lib/errorText'
import '../../styles/computers.css'
import './sideChats.css'

export type SideThreadKind = 'sideChat' | 'subagent' | 'botThread'

export interface SideThreadColumnProps {
  threadId: string
  thread?: Thread
  kind: SideThreadKind
  /** Title shown before the thread row is listed in the store. */
  fallbackTitle?: string
  /** Optional quiet subtitle beside or under the title (such as the project or parent name). */
  subtitle?: string
  /** Pop out to the full main thread view. */
  onOpenFull?: () => void
  /** Close this side thread panel/tab. */
  onClose?: () => void
  /** A forked subagent (a review) and its parent: the panel says where it was forked from and offers its takeaway. */
  forked?: { parentThreadId: string; subagent: SubagentSummary }
}

/** Where a forked side chat starts: the time it was made. */
function forkLine(thread: Thread | undefined): string {
  if (!thread) return 'Forked from this thread'
  const at = new Date(thread.createdAt)
  return Number.isFinite(at.getTime())
    ? `Forked from this thread at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : 'Forked from this thread'
}

/** The thread header and lease for a chat shown without changing the workspace's selection. */
export function SideThreadColumn({ threadId, thread: providedThread, kind, fallbackTitle, subtitle, onOpenFull, onClose, forked }: SideThreadColumnProps) {
  const listedThread = useAppStore((state) => state.threads.find((entry) => entry.id === threadId))
  const thread = listedThread ?? providedThread
  // A thread on another computer may be opened by qualified id before its row arrives in the store.
  const remoteNode = (thread?.node ?? parseQualifiedId(threadId)?.node) as NodeId | undefined
  // The badge names the computer the turns run on: a subagent's stand-in is listed by another one.
  const turns = thread ? computerOfTurns({ ...thread, node: remoteNode }) : { node: remoteNode }
  // Resolve an unlisted thread (e.g., archived or remote link) so its title, project, and model metadata show.
  useEffect(() => {
    if (thread) return
    let active = true
    void readUnlistedThread(threadId).then((found) => {
      if (!active || !found) return
      const current = useAppStore.getState()
      if (!current.threads.some((entry) => entry.id === found.id)) current.upsertThread(found)
    }).catch(() => undefined)
    return () => { active = false }
  }, [threadId, thread])

  // Made with its first message, a new side chat is followed from then on.
  const unmade = useAppStore((state) => isUnmadeSideChat(state, threadId))
  useEffect(() => followSideThread(threadId, unmade), [threadId, unmade])
  const loadError = useSideChatsStore((state) => state.loadErrors[threadId])
  // What the pane shows: a side chat's inherited rows are its parent's (`sideChatMessages`).
  const hasMessages = useSideChatsStore((state) => {
    const transcript = state.transcripts[threadId] ?? []
    return (kind === 'sideChat' ? sideChatMessages(transcript) : transcript).length > 0
  })
  const remoteComputer = useComputer(turns.node)
  const [showingInSidebar, setShowingInSidebar] = useState(false)

  // The line above the first turn: a side chat's fork time, or where a forked subagent came from. Kept while its
  // inputs are, so the transcript does not draw it again on every update of the panel.
  const forkOrigin = forked?.subagent.forkedFrom
  const sideChatLine = kind === 'sideChat' ? forkLine(thread) : null
  const beforeTurns = useMemo(
    () => (sideChatLine !== null ? <p className="side-chat-fork">{sideChatLine}</p> : forkOrigin ? <ForkedBreadcrumb origin={forkOrigin} /> : undefined),
    [sideChatLine, forkOrigin]
  )

  const title = thread?.name.trim() || fallbackTitle?.trim() || (kind === 'subagent' ? 'Subagent' : 'Untitled thread')
  const showHeader = kind !== 'sideChat'

  return (
    <div className="chat side-chat" data-side-chat data-side-thread-kind={kind} data-side-thread-id={threadId}>
      {showHeader && (
        <header className="side-thread-header">
          <div className="side-thread-heading">
            <span className="side-thread-title" title={title}>{title}</span>
            {(subtitle || turns.node || thread?.runsOn || thread?.hidden) && (
              <span className="side-thread-meta">
                {subtitle && <span>{subtitle}</span>}
                {(turns.node || thread?.runsOn) && (
                  <ComputerBadgeView
                    name={turns.node ? remoteComputer?.name ?? turns.name ?? UNKNOWN_COMPUTER_NAME : THIS_COMPUTER_NAME}
                    state={!turns.node || thread?.runsOn?.unpaired || remoteComputer?.online ? 'online' : 'offline'}
                    offline="Offline"
                    withName
                    className="side-thread-computer"
                  />
                )}
                {thread?.hidden && (
                  <button
                    type="button"
                    className="side-thread-show-sidebar"
                    disabled={showingInSidebar}
                    title="Not in your sidebar. Show it there."
                    onClick={() => {
                      setShowingInSidebar(true)
                      void setThreadHidden(threadId, false).finally(() => setShowingInSidebar(false))
                    }}
                  >
                    Show in sidebar
                  </button>
                )}
              </span>
            )}
          </div>
          <div className="side-thread-actions">
            {onOpenFull && (
              <button type="button" className="side-thread-action" aria-label="Open in main view" title="Open in main view" onClick={onOpenFull}>
                <ArrowUpRight size={14} aria-hidden />
              </button>
            )}
            {onClose && (
              <button type="button" className="side-thread-action" aria-label="Close thread panel" title="Close" onClick={onClose}>
                <X size={14} aria-hidden />
              </button>
            )}
          </div>
        </header>
      )}
      {forked && <TakeawayBar parentThreadId={forked.parentThreadId} subagent={forked.subagent} />}
      {/* The copy on screen could not be read again, even after quiet retries: it stays, with this note and Retry. */}
      {loadError && hasMessages && (
        <div className="thread-computer-bar side-thread-stale" data-state="cached" data-cached role="status">
          <span className="thread-computer-bar-text" title={ipcErrorLine(loadError) || loadError}>Couldn't refresh this thread</span>
          <button type="button" className="thread-computer-bar-retry" onClick={() => void refreshSideChat(threadId)}>
            <RefreshCw size={12} aria-hidden="true" />Retry
          </button>
        </div>
      )}
      {loadError && !hasMessages ? (
        <div className="side-thread-state" role="status">
          <p>{loadError}</p>
          <button type="button" className="settings-btn" onClick={() => void refreshSideChat(threadId)}>Retry</button>
        </div>
      ) : (
        <OrchestratorChat
          key={threadId}
          sideThreadId={threadId}
          fork={kind === 'sideChat'}
          beforeTurns={beforeTurns}
        />
      )}
    </div>
  )
}
