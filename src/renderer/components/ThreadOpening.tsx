import { useState, type ReactNode } from 'react'
import { parseQualifiedId } from '../../shared/threadRef'
import { DelayedLoader } from './ui/DelayedLoader'
import { RefreshCw } from '../lib/icons'
import { UNKNOWN_COMPUTER_NAME, offlineLabel, refreshComputers, useComputer } from '../lib/computers'
import { computerProblem, type ComputerProblem } from '../../shared/bridge/computerErrors'
import { ipcErrorLine } from '../lib/errorText'
import { forgetMessageImageRequests } from '../lib/messageImages'
import { retryOpenThread } from '../lib/threadActions'
import { openingCueOf, useAppStore } from '../stores/appStore'
import '../styles/threadOpening.css'

/** The thread slow to open, if any (`openingCueOf`): its row and the title say it is opening. */
export function useOpeningCue(): string | null {
  return useAppStore(openingCueOf)
}

/** The computer a thread runs on, by its row or its qualified id; undefined for this computer. */
function useThreadNode(threadId: string | null): string | undefined {
  const node = useAppStore((s) => (threadId ? s.threads.find((thread) => thread.id === threadId)?.node : undefined))
  return node ?? parseQualifiedId(threadId)?.node
}

function useComputerName(node: string | undefined): string {
  return useComputer(node)?.name ?? UNKNOWN_COMPUTER_NAME
}

/** "Loading from <computer>…" for a thread of another computer, "Opening <title>…" for one of this computer. */
function useOpeningLabel(threadId: string | null): string {
  const node = useThreadNode(threadId)
  const computer = useComputerName(node)
  const name = useAppStore((s) => (threadId ? s.threads.find((thread) => thread.id === threadId)?.name.trim() : undefined))
  if (node) return `Loading from ${computer}…`
  return name ? `Opening ${name}…` : 'Opening…'
}

/** A row's status mark, or a small turning ring while its thread is slow to open. */
export function ThreadOpeningMark({ threadId, children }: { threadId: string; children: ReactNode }) {
  const opening = useAppStore((s) => openingCueOf(s) === threadId)
  if (!opening) return <>{children}</>
  return <ThreadRowOpening threadId={threadId} />
}

function ThreadRowOpening({ threadId }: { threadId: string }) {
  const label = useOpeningLabel(threadId)
  return <span className="thread-opening-mark" title={label}><DelayedLoader size="small" delayMs={0} label={label} /></span>
}

/**
 * The title bar while a thread asked for is still held: the window still shows the thread before, so its path is
 * replaced by what is opening rather than renamed. Null otherwise.
 */
export function ThreadOpeningTitle() {
  const held = useAppStore((s) => {
    const cue = openingCueOf(s)
    return cue !== null && cue === s.openingThreadId ? cue : null
  })
  if (!held) return null
  return <ThreadOpeningTitleView threadId={held} />
}

function ThreadOpeningTitleView({ threadId }: { threadId: string }) {
  const label = useOpeningLabel(threadId)
  return (
    <div className="titlebar-path-opening" role="status">
      <DelayedLoader size="small" delayMs={0} label={label} />
      <span className="titlebar-path-opening-text">{label}</span>
    </div>
  )
}

/**
 * The transcript of the shown thread while it has none to show: waiting for it after a moment (one still line under
 * a turning ring), or "Couldn't reach <computer>" with Retry when it could not be read. A thread of another computer
 * follows that computer's status too: one that can't be reached says so at once (never an empty new-thread screen),
 * and one connecting shows it is loading. Null otherwise.
 */
export function ThreadOpeningView() {
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const empty = useAppStore((s) => s.messages.length === 0)
  const loading = useAppStore((s) => s.activeThreadId !== null && openingCueOf(s) === s.activeThreadId)
  const failed = useAppStore((s) => (s.transcriptFailed && s.transcriptFailed.threadId === s.activeThreadId ? s.transcriptFailed : null))
  const { node, status, unreachable } = useThreadComputerStatus(activeThreadId)
  if (!activeThreadId || !empty) return null
  if (failed) return <ThreadOpenFailed threadId={activeThreadId} reason={failed.reason} />
  if (node && unreachable) return <ThreadOpenFailed threadId={activeThreadId} reason={undefined} problem={unreachable} />
  if (loading || (node && status === 'connecting')) return <ThreadOpenLoading threadId={activeThreadId} />
  return null
}

/** The status of the computer a thread runs on; `unreachable` is its kind when nothing can be asked of it (the window's problem names). */
function useThreadComputerStatus(threadId: string | null) {
  const node = useThreadNode(threadId)
  const status = useComputer(node)?.status?.kind
  const unreachable = status === 'offline' || status === 'update' || status === 'denied' ? status : undefined
  return { node, status, unreachable }
}

function ThreadOpenLoading({ threadId }: { threadId: string }) {
  const node = useThreadNode(threadId)
  const computer = useComputerName(node)
  const label = node ? `Loading from ${computer}…` : 'Loading…'
  return (
    <div className="thread-opening-view" role="status">
      <DelayedLoader delayMs={0} label={label} />
      {node && <p className="thread-opening-line">{label}</p>}
    </div>
  )
}

function ThreadOpenFailed({ threadId, reason, problem: known }: { threadId: string; reason: string | undefined; problem?: ComputerProblem }) {
  const node = useThreadNode(threadId)
  const computer = useComputer(node)
  const [retrying, setRetrying] = useState(false)
  // Another thread asked for since: Retry would select this one again and cancel that choice.
  const otherOpening = useAppStore((s) => s.openingThreadId !== null && s.openingThreadId !== threadId)
  const problem = node ? (known ?? computerProblem(reason)) : undefined
  const line = node ? openFailedLine(computer?.name ?? UNKNOWN_COMPUTER_NAME, problem) : "Couldn't open this thread"
  // An offline computer says since when; any other problem says it in the computer's own words.
  const offline = problem === undefined || problem === 'offline'
  const detail = (offline && node && computer && !computer.online ? offlineLabel(computer, Date.now()) : undefined) ?? (reason ? ipcErrorLine(reason) || reason : undefined)
  const retry = () => {
    setRetrying(true)
    forgetMessageImageRequests(threadId)
    void Promise.allSettled([node ? refreshComputers() : Promise.resolve(), retryOpenThread(threadId)]).finally(() => setRetrying(false))
  }
  return (
    <div className="thread-opening-view" role="alert">
      <p className="thread-opening-line" title={detail}>{line}</p>
      <button type="button" className="thread-opening-retry" disabled={retrying || otherOpening} onClick={retry}>
        <RefreshCw size={14} aria-hidden="true" />Retry
      </button>
    </div>
  )
}

/** The failure view's line for a thread of another computer: what kept it from being read, in a few fixed words. */
export function openFailedLine(computer: string, problem: ComputerProblem | undefined): string {
  switch (problem) {
    case 'busy':
      return `${computer} is busy`
    case 'no_answer':
      return `${computer} didn't answer`
    case 'denied':
      return `Access denied on ${computer}`
    case 'update':
      return 'Update needed'
    default:
      return `Couldn't reach ${computer}`
  }
}

/** Whether the shown thread's failure view is on screen, so the computer bar does not offer a second Retry. */
export function useOpenFailedShown(): boolean {
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const { node, unreachable } = useThreadComputerStatus(activeThreadId)
  return useAppStore((s) => s.messages.length === 0 && ((s.transcriptFailed !== null && s.transcriptFailed.threadId === s.activeThreadId) || (!!node && !!unreachable)))
}
