import { useState } from 'react'
import { RefreshCw, Server } from '../lib/icons'
import { UNKNOWN_COMPUTER_NAME, offlineLabel, refreshComputers, threadComputerState, useComputer, type ComputerState } from '../lib/computers'
import { forgetMessageImageRequests } from '../lib/messageImages'
import { useAppStore } from '../stores/appStore'
import { cachedCopyLabel, useThreadFreshness } from '../hooks/useThreadFreshness'
import { useOpenFailedShown } from './ThreadOpening'
import { useThreadCatchUp } from '../hooks/useThreadCatchUp'
import '../styles/computers.css'

interface ThreadComputerBarViewProps {
  name: string
  state: ComputerState
  /** "Offline · last seen 5m ago", when the computer is offline. */
  offline?: string
  /** The thread shows a copy that may be out of date: since when it was last current, and whether it is read again. */
  cached?: { since?: number; refreshing: boolean }
  retrying?: boolean
  onRetry: () => void
  now?: number
}

/**
 * Top of a thread that runs on another computer: whose it is, and when that computer cannot be reached,
 * the last transcript stays with a note and Retry. A connected computer shows nothing, unless the thread
 * shows a copy that may be out of date.
 */
export function ThreadComputerBarView({ name, state, offline, cached, retrying, onRetry, now = Date.now() }: ThreadComputerBarViewProps) {
  // A connected computer shows nothing here: the chat looks like one on this computer, and the
  // device menu under the transcript already names where it runs.
  if (state === 'online' && !cached) return null
  // An offline computer is not read again, so its cached copy keeps its time but never says refreshing.
  const message = state === 'offline'
    ? `${name} · ${offline ?? 'Offline'}${cached ? ` · ${cachedCopyLabel({ since: cached.since, refreshing: false }, now)}` : ''}`
    : state === 'not-shared'
      ? `${name} is not sharing its threads with this computer right now`
      : cached ? cachedCopyLabel(cached, now) : name
  const showsCache = Boolean(cached) && (state === 'offline' || state === 'online')
  return (
    <div className="thread-computer-bar" data-state={state === 'online' ? 'cached' : state} data-cached={showsCache || undefined} role="status">
      <Server size={12} strokeWidth={2} aria-hidden="true" />
      <span className="thread-computer-bar-text" title={message}>{message}</span>
      <button type="button" className="thread-computer-bar-retry" disabled={retrying} onClick={onRetry}>
        <RefreshCw size={12} aria-hidden="true" />Retry
      </button>
    </div>
  )
}

/** Shown above the selected thread when it runs on another computer. */
export function ThreadComputerBar() {
  const thread = useAppStore((state) => state.threads.find((entry) => entry.id === state.activeThreadId))
  const computer = useComputer(thread?.node)
  const cached = useThreadFreshness(thread?.node ? thread.id : undefined)
  const [retrying, setRetrying] = useState(false)
  // A thread that could not be read says so in its transcript, with its own Retry.
  const failedShown = useOpenFailedShown()
  // While it catches up, the thread's status line says "Syncing…" instead; the bar speaks if that takes too long.
  const catchUp = useThreadCatchUp(thread?.node ? thread.id : undefined).phase
  const syncing = catchUp === 'waiting' || catchUp === 'shown' || catchUp === 'leaving'
  // Another thread asked for since: selecting this one again would cancel that choice.
  const otherOpening = useAppStore((state) => state.openingThreadId !== null && state.openingThreadId !== state.activeThreadId)
  if (!thread?.node || failedShown) return null
  const retry = () => {
    if (useAppStore.getState().openingThreadId !== null) return
    // Opening the thread again attaches it afresh, which reads its transcript and queue from the other computer.
    setRetrying(true)
    forgetMessageImageRequests(thread.id)
    void Promise.allSettled([refreshComputers(), window.mousse.threads.select(thread.id)]).finally(() => setRetrying(false))
  }
  return (
    <ThreadComputerBarView
      name={computer?.name ?? UNKNOWN_COMPUTER_NAME}
      state={threadComputerState(thread, computer)}
      offline={offlineLabel(computer, Date.now())}
      cached={syncing ? undefined : cached}
      retrying={retrying || otherOpening}
      onRetry={retry}
    />
  )
}
