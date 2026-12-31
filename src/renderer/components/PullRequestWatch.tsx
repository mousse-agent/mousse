import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { PullRequestWatchEnd, PullRequestWatchMode, PullRequestWatchPause, PullRequestWatchStatus } from '../../shared/pullRequests'
import { ipcErrorLine } from '../lib/errorText'
import { Bell, Check } from '../lib/icons'
import { formatDurationShort } from '../utils/responseTimeline'
import { CardPopover } from './sideCard/CardPopover'

/** The bell of the thread's pull request: whether Mousse keeps an eye on it, and what it does when something changes. */

const MODES = [
  { mode: 'off', label: 'Off', detail: 'Only checks when you open it' },
  { mode: 'notify', label: 'Tell me', detail: 'A line in the thread when it changes' },
  { mode: 'wake', label: 'Wake the agent', detail: 'It acts on reviews, checks and conflicts' }
] as const satisfies ReadonlyArray<{ mode: PullRequestWatchMode; label: string; detail: string }>

const PAUSES: Record<PullRequestWatchPause, string> = { 'rate-limited': 'GitHub’s request limit is used up', 'signed-out': 'GitHub CLI isn’t signed in' }

const ENDS: Record<PullRequestWatchEnd, string> = {
  merged: 'it was merged',
  closed: 'it was closed',
  id_cap: 'it has too many comments to follow',
  read_failures: 'it could not be read 8 times in a row',
  not_found: 'GitHub did not find it 3 times in a row',
  signed_out: 'GitHub CLI isn’t signed in',
  stopped: 'the thread was stopped',
  project_missing: 'the thread’s project isn’t available',
  unlinked: 'it was unlinked from this thread',
  archived: 'the thread was archived',
  trashed: 'the thread was deleted'
}

/** "Watching, next check in 40s", "Paused until 14:20: …" or "Ended: …"; null for a watch that is off. */
export function watchLine({ state, paused, nextCheckAt, ended }: PullRequestWatchStatus, now: number): string | null {
  const next = nextCheckAt ? Date.parse(nextCheckAt) : null
  if (state === 'watching') return next === null || next <= now ? 'Watching, checking now' : `Watching, next check in ${formatDurationShort(next - now)}`
  if (state === 'paused') {
    const until = next === null ? '' : ` until ${new Date(next).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    return `Paused${until}${paused ? `: ${PAUSES[paused]}` : ''}`
  }
  return state === 'ended' && ended ? `Ended: ${ENDS[ended.reason]}` : null
}

/** `number` links that pull request first; null when the thread is linked to the one shown. */
export function WatchButton({ threadId, number }: { threadId: string; number: number | null }) {
  const [read, setRead] = useState<PullRequestWatchStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const anchor = useRef<HTMLButtonElement>(null)
  const chosen = useRef<HTMLButtonElement>(null)
  // The watch is of the pull request the thread is linked to.
  const status = number === null && read?.threadId === threadId ? read : null
  // A trigger's watch is not the person's: to them it is off.
  const mode = status?.mode === 'notify' || status?.mode === 'wake' ? status.mode : 'off'
  const on = mode !== 'off'
  const line = status && (on || status.state === 'ended') ? watchLine(status, now) : null

  const ask = useRef(() => undefined as void)
  useEffect(() => {
    let current = true
    ask.current = () => void window.mousse.pullRequests.watchStatus(threadId).then((next) => { if (current) setRead(next) }, () => undefined)
    ask.current()
    const off = window.mousse.pullRequests.onUpdated((event) => { if (event.threadId === threadId) ask.current() })
    return () => { current = false; off() }
  }, [threadId, number])
  // Open, the line counts down, and says when the next check is once this one is done.
  const due = status?.nextCheckAt ? Date.parse(status.nextCheckAt) : null
  useEffect(() => {
    if (!open) return
    const look = () => {
      const at = Date.now()
      setNow(at)
      if (due !== null && due <= at) ask.current()
    }
    look()
    const timer = setInterval(look, 1_000)
    return () => clearInterval(timer)
  }, [open, due])

  const choose = async (next: PullRequestWatchMode) => {
    if (busy || (next === mode && status?.state !== 'ended')) return
    setBusy(true)
    setError(null)
    try {
      setRead(await window.mousse.pullRequests.watch(threadId, next, next === 'off' ? undefined : number ?? undefined))
      setNow(Date.now())
    } catch (reason) {
      setError(ipcErrorLine(reason) || 'The watch could not be changed.')
    } finally {
      setBusy(false)
    }
  }
  const move = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    rows[(rows.indexOf(document.activeElement as HTMLButtonElement) + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus()
  }
  const name = on ? `Watching: ${mode === 'wake' ? 'wakes the agent' : 'tells you'} when it changes` : 'Watch this pull request'
  return (
    <>
      <button ref={anchor} type="button" className="pr-panel-icon-btn pr-watch" data-on={on || undefined} title={name} aria-label={name} aria-haspopup="dialog" aria-expanded={open} onClick={() => { setOpen(!open); setError(null) }}>
        <Bell size={15} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <CardPopover open={open} anchorRef={anchor} placement="below-end" label="Watch this pull request" className="pr-watch-card" initialFocusRef={chosen} sizeKey={`${line === null}${error}`} onClose={() => setOpen(false)}>
        <div role="radiogroup" aria-label="Watch this pull request" onKeyDown={move}>
          {MODES.map((item) => (
            <button key={item.mode} ref={item.mode === mode ? chosen : undefined} type="button" role="radio" aria-checked={item.mode === mode} aria-disabled={busy || undefined} className="pr-watch-mode" onClick={() => void choose(item.mode)}>
              <span className="pr-watch-mark">{item.mode === mode && <Check size={14} strokeWidth={2} aria-hidden="true" />}</span>
              <span>{item.label}<span className="pr-watch-detail">{item.detail}</span></span>
            </button>
          ))}
        </div>
        {line && <p className="pr-watch-line" role="status">{line}</p>}
        {error && <p className="pr-panel-error" role="alert">{error}</p>}
      </CardPopover>
    </>
  )
}
