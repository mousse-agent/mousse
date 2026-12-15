import { useState } from 'react'
import { useThreadNode } from '../hooks/useThreadCatchUp'
import { DelayedLoader } from './ui/DelayedLoader'
import { RefreshCw } from '../lib/icons'
import { UNKNOWN_COMPUTER_NAME, offlineLabel, refreshComputers, useComputer } from '../lib/computers'
import { computerFailureLine, type ComputerFailureKind } from '../../shared/bridge/computerErrors'
import { ipcErrorLine } from '../lib/errorText'
import { forgetMessageImageRequests } from '../lib/messageImages'
import { retryOpenThread } from '../lib/threadActions'
import { openingCueOf, useAppStore } from '../stores/appStore'
import '../styles/threadOpening.css'

/** The thread slow to open, if any (`openingCueOf`): the title says it is opening. */
export function useOpeningCue(): string | null {
  return useAppStore(openingCueOf)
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
 * The transcript of the shown thread while it has none to show: "Couldn't reach <computer>" with Retry when it could
 * not be read, or when its computer can't be reached (never an empty new-thread screen). While it is still loading
 * nothing is drawn here, and the composer does not say "Connecting…" either: that means this app lost its own service.
 * A slow catch-up says "Syncing…" in the thread's status line instead (`TurnProgressRow` with `syncing`). Null otherwise.
 */
export function ThreadOpeningView() {
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const empty = useAppStore((s) => s.messages.length === 0)
  const failed = useAppStore((s) => (s.transcriptFailed && s.transcriptFailed.threadId === s.activeThreadId ? s.transcriptFailed : null))
  const { node, unreachable } = useThreadComputerStatus(activeThreadId)
  if (!activeThreadId || !empty) return null
  if (failed) return <ThreadOpenFailed threadId={activeThreadId} reason={failed.reason} kind={failed.kind} />
  if (node && unreachable) return <ThreadOpenFailed threadId={activeThreadId} reason={undefined} kind={unreachable} />
  return null
}

/** The status of the computer a thread runs on; `unreachable` is its kind when nothing can be asked of it (the window's problem names). */
function useThreadComputerStatus(threadId: string | null) {
  const node = useThreadNode(threadId)
  const status = useComputer(node)?.status?.kind
  const unreachable = status === 'offline' || status === 'update' || status === 'denied' ? status : undefined
  return { node, status, unreachable }
}

function ThreadOpenFailed({ threadId, reason, kind }: { threadId: string; reason: string | undefined; kind: ComputerFailureKind | undefined }) {
  const node = useThreadNode(threadId)
  const computer = useComputer(node)
  const [retrying, setRetrying] = useState(false)
  // Another thread asked for since: Retry would select this one again and cancel that choice.
  const otherOpening = useAppStore((s) => s.openingThreadId !== null && s.openingThreadId !== threadId)
  const problem = node ? kind : undefined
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

/**
 * The failure view's line for a thread of another computer: what kept it from being read, in the fixed words of its
 * kind. A computer that was not reached, or a failure that names no kind, says it could not be reached.
 */
export function openFailedLine(computer: string, problem: ComputerFailureKind | undefined): string {
  return problem === undefined || problem === 'offline' ? `Couldn't reach ${computer}` : computerFailureLine(problem, computer)
}

/** Whether the shown thread's failure view is on screen, so the computer bar does not offer a second Retry. */
export function useOpenFailedShown(): boolean {
  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const { node, unreachable } = useThreadComputerStatus(activeThreadId)
  return useAppStore((s) => s.messages.length === 0 && ((s.transcriptFailed !== null && s.transcriptFailed.threadId === s.activeThreadId) || (!!node && !!unreachable)))
}
