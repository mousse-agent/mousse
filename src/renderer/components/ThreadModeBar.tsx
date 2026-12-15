import { useEffect, useState } from 'react'
import { Clock } from '../lib/icons'
import { expiresAtAfter, expiresInLabel, isThreadExpired, threadExpiresAt } from '../../shared/threadExpiry'
import type { Thread } from '../../shared/types'
import { useAppStore } from '../stores/appStore'
import { ExpiryMenu } from './ExpiryMenu'
import '../styles/private-threads.css'
import { errorText } from '../lib/errorText'

interface ThreadModeBarViewProps {
  /** When the thread archives itself (its own expiry, or its root thread's for a subagent). */
  expiresAt?: string
  expiryStopsRun?: boolean
  /** The expiry can be changed here: a thread that is not a subagent, on this computer or another (`threads.setExpiry` routes). */
  editable: boolean
  now: number
  onExpiryChange: (expiresAt: string | null, stopsRun: boolean) => void
}

/**
 * Top of a thread that archives itself (`Thread.expiresAt`): when it is archived, with a menu to extend or keep it.
 * A private thread says so in its sidebar row; an incognito chat in its composer.
 */
export function ThreadModeBarView({ expiresAt, expiryStopsRun, editable, now, onExpiryChange }: ThreadModeBarViewProps) {
  if (!expiresAt) return null
  const expired = Date.parse(expiresAt) <= now
  return (
    <div className="thread-mode-bar" role="status" data-mode="expiring">
      <span className="thread-mode-bar-part thread-mode-bar-expiry" data-expired={expired || undefined}>
        <Clock size={12} strokeWidth={2} aria-hidden="true" />
        <span className="thread-mode-bar-text" title={new Date(expiresAt).toLocaleString()}>
          {expired ? 'Expired · being archived' : `Archives ${expiresInLabel(expiresAt, now)}`}
          {!expired && expiryStopsRun && <span className="thread-mode-bar-detail"> · stops a running turn</span>}
        </span>
        {editable && !expired && (
          <ExpiryMenu
            triggerClassName="thread-mode-bar-button"
            triggerTitle="Change when this thread is archived"
            trigger="Change"
            hasExpiry
            stopsRun={expiryStopsRun === true}
            onPick={(ms, stopsRun) => onExpiryChange(ms === null ? null : expiresAtAfter(ms, Date.now()), stopsRun)}
          />
        )}
      </span>
    </div>
  )
}

/** Shown above the selected thread when it archives itself. */
export function ThreadModeBar() {
  const thread = useAppStore((state) => state.threads.find((entry) => entry.id === state.activeThreadId))
  const threads = useAppStore((state) => state.threads)
  const upsertThread = useAppStore((state) => state.upsertThread)
  const [now, setNow] = useState(() => Date.now())
  const [error, setError] = useState<string | null>(null)
  const expiresAt = thread ? threadExpiresAt(thread, threads) : undefined
  // The remaining time is shown in minutes at best, so a tick a minute keeps it right.
  useEffect(() => {
    if (!expiresAt) return
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [expiresAt])
  if (!thread) return null
  const root: Thread | undefined = thread.lineage ? threads.find((entry) => entry.id === thread.lineage!.rootThreadId) : thread
  const editable = !thread.lineage && !isThreadExpired(thread, threads, now)
  return (
    <>
      <ThreadModeBarView
        expiresAt={expiresAt}
        expiryStopsRun={(root ?? thread).expiryStopsRun === true}
        editable={editable}
        now={now}
        onExpiryChange={(next, stopsRun) => {
          setError(null)
          void window.mousse.threads.setExpiry(thread.id, next, stopsRun)
            .then((updated) => upsertThread(updated))
            .catch((reason: unknown) => setError(errorText(reason)))
        }}
      />
      {error && <div className="thread-mode-bar thread-mode-bar-error" role="alert">{error}</div>}
    </>
  )
}
