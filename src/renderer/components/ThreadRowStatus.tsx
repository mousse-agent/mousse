import { memo, useSyncExternalStore } from 'react'
import { BellOff, CircleAlert, CircleCheck, CircleDotDashed, Clock, Loader2, Lock, MessageQuestion, Pause, Pencil, Shield } from '../lib/icons'
import { formatPauseUntil } from '../../shared/pauseDisplay'
import { expiresInLabel } from '../../shared/threadExpiry'
import { hideUntilLabel, type ThreadHide } from '../../shared/threadHide'
import { isThreadActivityActive, type Thread, type ThreadActivitySnapshot, type ThreadActivityState, type TurnPause } from '../../shared/types'
import { threadStatus, type ThreadLinkStatus } from '../../shared/threadAttention'
import { isSubagentThread, rollUpActivities, visibleThreads } from '../../shared/threadLineage'
import { pausedStatusLabel } from '../lib/pausedRun'
import { archiveBusyMessage, archiveKeptLine, type ThreadArchiveKept } from '../../shared/archiveBlockers'
import { archiveTime } from '../lib/archiveBlockers'
import { useAppStore } from '../stores/appStore'
import { useThreadFilterStore } from '../stores/threadFilterStore'
import { countRender } from '../chat/components/agent-elements/render-counts'

/**
 * A sidebar row's status, apart from the row: pushes of the threads' activity and turns render the status of the
 * thread they changed, not the list and its other rows.
 *
 * The list passes the activity it computed (`activity`: rolled up over a thread's subagents, Working for a send
 * still starting). A plain thread (`live`: no subagents, not a subagent, nothing put in its place) shows its own
 * activity, read here, so Working and Waiting can swap on it without the list rendering (see `sameListedActivity`).
 */
function useRowActivity(threadId: string, activity: ThreadActivityState | undefined, live: boolean): ThreadActivityState | undefined {
  const own = useAppStore((s) => (live ? s.threadActivity[threadId] : undefined))
  return live ? own : activity
}

/** The thread's own pause (not one a subagent below it is in): when its limit resets. */
function useOwnPause(threadId: string): Pick<TurnPause, 'until' | 'estimated'> | undefined {
  return useAppStore((s) => {
    const turn = s.turnStates[threadId]
    return turn?.phase === 'paused' ? turn.pause : undefined
  })
}

interface RowStatusProps {
  threadId: string
  activity?: ThreadActivityState
  live: boolean
  /** The input it waits for is a permission request. */
  awaitsApproval: boolean
  /** Why its last message did not start (`Thread.setupFailure`); shown while nothing else is going on. */
  setupFailed?: string
  /**
   * Its agent asked to archive it, and it stayed open because it still runs something (`Thread.archiveKept`): shown
   * over Working and Waiting (what still runs is what keeps it), under an answer or approval it waits for.
   */
  archiveKept?: ThreadArchiveKept
  /** It has a secret card open (`Thread.openSecretRequests`), even after its agent stopped waiting on it. */
  secretWaiting?: boolean
  /** Its computer is offline: Working is only the last thing known, so it is not shown. */
  offline?: boolean
}

/** The status a row shows: Working is dropped while the thread's computer is offline, as nothing says it still works. */
const knownStatus = (status: ThreadLinkStatus, offline: boolean): ThreadLinkStatus => (offline && status === 'working' ? 'quiet' : status)

/** The words of a thread's mark while a secret card of it is open. */
export const SECRET_WAITING_TITLE = 'Waiting for your secret'

/** What a row says of a thread whose message did not start, as its tooltip. */
const setupFailedTitle = (reason: string): string => `Didn't start. ${reason}`

/** Whether a row shows its kept archive: an answer or approval it waits for comes first. */
const showsArchiveKept = (kept: ThreadArchiveKept | undefined, status: ThreadLinkStatus): kept is ThreadArchiveKept =>
  Boolean(kept?.blockers.length) && status !== 'approval' && status !== 'question'

/**
 * The mark in the gap before a Projects tree row's title: what the thread is doing, else its unsent draft (which
 * outranks Done: the draft is what the person left to come back to). Nothing for a quiet thread with no draft.
 */
export const ThreadRowStatusIcon = memo(function ThreadRowStatusIcon({ threadId, activity, live, awaitsApproval, setupFailed, archiveKept, secretWaiting = false, offline = false, draft = false }: RowStatusProps & { draft?: boolean }) {
  countRender(`SidebarStatus:${threadId}`)
  const status = knownStatus(threadStatus(useRowActivity(threadId, activity, live), awaitsApproval), offline)
  const animateWorking = useAppStore((s) => status === 'working' && s.sidebarAnimations)
  const pause = useOwnPause(threadId)
  // When the limit resets moves with the clock; the other icons show no time.
  useAgeClock(status === 'paused')
  // An open secret card waits on the person whatever the turn does; a permission request still comes first.
  if (secretWaiting && status !== 'approval')
    return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--question" title={SECRET_WAITING_TITLE}><Lock size={14} strokeWidth={2} aria-label={SECRET_WAITING_TITLE} /></span>
  if (showsArchiveKept(archiveKept, status)) {
    const title = archiveBusyMessage(archiveKept.blockers, archiveTime)
    return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--kept" title={title}><CircleAlert size={14} strokeWidth={2} aria-label={title} /></span>
  }
  if (setupFailed && (status === 'quiet' || status === 'done')) {
    const title = setupFailedTitle(setupFailed)
    return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--failed" title={title}><CircleAlert size={14} strokeWidth={2} aria-label={title} /></span>
  }
  if (draft && (status === 'quiet' || status === 'done')) {
    return (
      <span className="threads-sidebar-status-icon threads-sidebar-draft-icon" role="img" aria-label="Unsent draft" title="Unsent draft">
        <Pencil size={13} strokeWidth={2} aria-hidden="true" />
      </span>
    )
  }
  switch (status) {
    case 'working':
      return animateWorking ? (
        <Loader2 size={14} strokeWidth={2} className="threads-sidebar-status-spinner icon-spin" aria-hidden="true" />
      ) : (
        <span className="threads-sidebar-status-icon threads-sidebar-status-icon--working" role="img" aria-label="Agent is working" title="Working">
          <span className="threads-sidebar-status-dot" aria-hidden="true" />
        </span>
      )
    case 'done':
      return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--completed" title="Done"><CircleCheck size={14} strokeWidth={2} aria-label="Agent finished" /></span>
    case 'approval':
      return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--question" title="Needs your approval"><Shield size={14} strokeWidth={2} aria-label="Agent needs approval" /></span>
    case 'question':
      return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--question" title="Asks you something"><MessageQuestion size={14} strokeWidth={2} aria-label="Agent needs input" /></span>
    case 'waiting':
      return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--waiting" title="Waiting"><CircleDotDashed size={14} strokeWidth={2} aria-label="Agent is waiting" /></span>
    case 'paused':
    {
      const label = pausedStatusLabel(pause, Date.now())
      return <span className="threads-sidebar-status-icon threads-sidebar-status-icon--paused" title={label}><Pause size={14} strokeWidth={2} aria-label={label} /></span>
    }
    case 'quiet':
      return null
  }
})

/** How long ago `iso` was, as a row says it: now, 5m, 3h, 2d. */
export function threadAge(iso?: string): string {
  if (!iso) return ''
  const delta = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(delta) || delta < 45_000) return 'now'
  const minutes = Math.round(delta / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 36) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

// One clock for every row age on screen: a minute, while any is shown. Ages used to move only when a push rendered
// the whole list again; a row now renders only for its own changes.
const AGE_TICK_MS = 60_000
const clockListeners = new Set<() => void>()
let clockTimer: ReturnType<typeof setInterval> | null = null
let clockMinute = 0

function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener)
  if (!clockTimer) {
    clockTimer = setInterval(() => {
      clockMinute += 1
      for (const notify of clockListeners) notify()
    }, AGE_TICK_MS)
  }
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }
}

const readClock = (): number => clockMinute
const noClock = (): (() => void) => () => {}

/**
 * Renders again each minute of the shared clock while `enabled`: for what shows a time (an age, when a limit resets,
 * when a thread archives itself). Rows that show none do not subscribe, so the clock renders nothing for them.
 */
export function useAgeClock(enabled: boolean): void {
  useSyncExternalStore(enabled ? subscribeClock : noClock, readClock, readClock)
}

/** A row's "Archives itself" mark; its tooltip says how long until then, kept current by the shared clock. */
export const ThreadExpiryIcon = memo(function ThreadExpiryIcon({ expiresAt, size }: { expiresAt: string; size: number }) {
  useAgeClock(true)
  return (
    <span className="thread-expiry-icon" title={`Archives ${expiresInLabel(expiresAt)}`}>
      <Clock size={size} strokeWidth={2} aria-label="Archives itself" />
    </span>
  )
})

/** Quiet muted indicator on a thread row. */
export const ThreadMutedIcon = memo(function ThreadMutedIcon({ size }: { size: number }) {
  return (
    <span className="thread-muted-icon" title="Muted">
      <BellOff size={size} strokeWidth={2} aria-label="Muted" />
    </span>
  )
})

/** Subtle status label shown in the Hidden filter view. */
export const ThreadHiddenLabel = memo(function ThreadHiddenLabel({ hide, hidden }: { hide?: ThreadHide; hidden?: boolean }) {
  const showHidden = useThreadFilterStore((s) => s.hidden)
  useAgeClock(showHidden && hide?.mode === 'until')
  if (!showHidden || (!hide && !hidden)) return null
  return <span className="thread-hidden-status">{hideUntilLabel(hide)}</span>
})

/** What a paused thread's status says when its icon already says Paused: when its limit resets, else Paused. */
function pausedTerseLabel(pause: Pick<TurnPause, 'until' | 'estimated'> | undefined, nowMs: number): string {
  return pause && !pause.estimated ? `until ${formatPauseUntil(pause.until, nowMs)}` : 'Paused'
}

/**
 * A thread's status and age, as an icon and words: Working 5m, Waiting, Approval, Input, Paused, Done, or its age.
 * `withAge` adds the age to Approval, Input, Done and Failed too (a thread link's card, which has no other time).
 * `linkStatus`: the status a thread link shows (`threadLinkStatus`), which keeps Done and Failed once the thread is quiet.
 * `terse`: the icon says Working, Waiting, Paused and Done, so the words are only the time (5m, until 3:40 PM); the
 * states that need the person or went wrong keep their word. `icon: false` leaves the icon out: a Projects tree row
 * shows it in the gap before its title.
 */
export const ThreadCardStatus = memo(function ThreadCardStatus({ threadId, activity, live, awaitsApproval, updatedAt, withAge = false, setupFailed, archiveKept, linkStatus, terse = false, icon = true, secretWaiting = false, offline = false }: RowStatusProps & { updatedAt?: string; withAge?: boolean; linkStatus?: ThreadLinkStatus; terse?: boolean; icon?: boolean }) {
  countRender(`SidebarStatus:${threadId}`)
  useAgeClock(true)
  const shown = useRowActivity(threadId, activity, live)
  const startedAt = useAppStore((s) => s.turnStates[threadId]?.startedAt)
  const pause = useOwnPause(threadId)
  const age = threadAge(isThreadActivityActive(shown) && !offline ? startedAt ?? updatedAt : updatedAt)
  const status = knownStatus(linkStatus ?? threadStatus(shown, awaitsApproval), offline)
  // Chat thread links share this card layout but have their own motion.
  const animateWorking = useAppStore((s) => status === 'working' && (linkStatus !== undefined || s.sidebarAnimations))
  const settledAge = withAge && age && age !== 'now' ? ` ${age}` : ''
  const runningAge = age && age !== 'now' ? age : ''
  if (showsArchiveKept(archiveKept, status)) {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-kept" title={archiveBusyMessage(archiveKept.blockers, archiveTime)}>
        {icon && <CircleAlert size={12} strokeWidth={2} aria-hidden="true" />}
        <span className="threads-sidebar-card-status-text">{archiveKeptLine(archiveKept.blockers, archiveTime)}</span>
      </span>
    )
  }
  if (status === 'working') {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-working" title={terse ? 'Working' : undefined}>
        {icon && (animateWorking
          ? <Loader2 size={12} strokeWidth={2} className="icon-spin" aria-hidden="true" />
          : terse && <span className="threads-sidebar-status-dot" aria-hidden="true" />)}
        {terse ? runningAge : `Working${runningAge ? ` ${runningAge}` : ''}`}
      </span>
    )
  }
  if (status === 'waiting') {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-waiting" title={terse ? 'Waiting' : undefined}>
        {icon && <CircleDotDashed size={12} strokeWidth={2} aria-hidden="true" />}
        {terse ? runningAge : `Waiting${runningAge ? ` ${runningAge}` : ''}`}
      </span>
    )
  }
  if (status === 'approval') {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-input" title="Needs your approval">
        {icon && <Shield size={12} strokeWidth={2} aria-hidden="true" />}
        Approval{settledAge}
      </span>
    )
  }
  if (secretWaiting) {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-input" title={SECRET_WAITING_TITLE}>
        {icon && <Lock size={12} strokeWidth={2} aria-hidden="true" />}
        Secret{settledAge}
      </span>
    )
  }
  if (status === 'question') {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-input">
        {icon && <MessageQuestion size={12} strokeWidth={2} aria-hidden="true" />}
        Input{settledAge}
      </span>
    )
  }
  if (status === 'paused') {
    const now = Date.now()
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-paused" title={terse ? pausedStatusLabel(pause, now) : undefined}>
        {icon && <Pause size={12} strokeWidth={2} aria-hidden="true" />}
        {terse ? pausedTerseLabel(pause, now) : pausedStatusLabel(pause, now)}
      </span>
    )
  }
  if (setupFailed && (status === 'quiet' || status === 'done' || status === 'failed')) {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-failed" title={setupFailedTitle(setupFailed)}>
        {icon && <CircleAlert size={12} strokeWidth={2} aria-hidden="true" />}
        Didn't start
      </span>
    )
  }
  if (status === 'failed') {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-failed">
        {icon && <CircleAlert size={12} strokeWidth={2} aria-hidden="true" />}
        Failed{settledAge}
      </span>
    )
  }
  if (status === 'done') {
    return (
      <span className="threads-sidebar-card-status threads-sidebar-card-status-done" title={terse ? 'Done' : undefined}>
        {icon && <CircleCheck size={12} strokeWidth={2} aria-hidden="true" />}
        {terse ? age : `Done${settledAge}`}
      </span>
    )
  }
  return <span className="threads-sidebar-card-age">{age}</span>
})

/** The threads with no subagent above or below them: what their row shows is their own activity. */
export function plainThreads(threads: readonly Thread[]): ReadonlySet<string> {
  const related = new Set<string>()
  for (const thread of threads) {
    if (!isSubagentThread(thread)) continue
    related.add(thread.id)
    related.add(thread.lineage!.parentThreadId)
  }
  return new Set(threads.flatMap((thread) => (related.has(thread.id) ? [] : [thread.id])))
}

const isWorking = (state: ThreadActivityState | undefined): boolean => state === 'processing' || state === 'waiting'

/**
 * Whether the list shows the same with activity `next` as with `held`: every visible thread's rolled-up state is the
 * same (allowing a plain thread to swap Working and Waiting, which only its own status component shows), no thread
 * entered or left `awaiting_input` (which can move "Needs me"), and no unlisted/pending thread changed.
 */
export function sameListedActivity(
  held: ThreadActivitySnapshot,
  next: ThreadActivitySnapshot,
  plain: ReadonlySet<string>,
  threads?: readonly Thread[]
): boolean {
  if (held === next) return true
  const heldKeys = Object.keys(held)
  const nextKeys = Object.keys(next)
  if (nextKeys.length === heldKeys.length && nextKeys.every((key) => {
    if (!Object.prototype.hasOwnProperty.call(held, key)) return false
    const a = held[key]
    const b = next[key]
    return a === b || (plain.has(key) && isWorking(a) && isWorking(b))
  })) {
    return true
  }
  if (!threads) return false
  const allKeys = new Set([...heldKeys, ...nextKeys])
  for (const key of allKeys) {
    if ((held[key] === 'awaiting_input') !== (next[key] === 'awaiting_input')) return false
  }
  const byId = new Map(threads.map((thread) => [thread.id, thread]))
  for (const key of allKeys) {
    if (!byId.has(key) && held[key] !== next[key]) return false
  }
  const rolledHeld = rollUpActivities(threads, held)
  const rolledNext = rollUpActivities(threads, next)
  for (const thread of visibleThreads(threads)) {
    const a = rolledHeld[thread.id] ?? held[thread.id] ?? 'idle'
    const b = rolledNext[thread.id] ?? next[thread.id] ?? 'idle'
    if (a === b) continue
    if (plain.has(thread.id) && isWorking(a) && isWorking(b)) continue
    return false
  }
  return true
}
