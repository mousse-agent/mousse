import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { create } from 'zustand'
import { Activity, Bot, Check, Clock, Copy, MessageQuestion, Terminal, X } from '../../lib/icons'
import { FloatingPortal } from '../../lib/floatingLayer'
import { splitErrorReference } from '../../lib/errorText'
import { reportError, useBugReportStore } from '../../stores/bugReportStore'
import { useToastPlacement } from './toastPlacement'
import '../../styles/toast.css'

/** How long a toast stays on screen. Its timer stops while the stack is hovered or focused, or the window is in the background. */
export const TOAST_MS = 8_000
/** The most toasts kept; a newer one pushes the oldest out. */
export const MAX_TOASTS = 5
/** Toasts drawn behind the front one while the stack is closed. */
const PEEK_COUNT = 2
/** A drag this far to the right dismisses a toast. */
const SWIPE_DISMISS_PX = 72
/** How long a closed toast takes to fade out (toast.css). */
const EXIT_MS = 220

/**
 * What a toast is about, shown by a faint wash of the status colour over the toast: finished
 * (success), needs you (attention), stopped (paused), failed (error). Neutral (something done)
 * is untinted.
 */
export type ToastTone = 'neutral' | 'error' | 'success' | 'attention' | 'paused'

export interface ToastAction {
  label: string
  onClick: () => void
  ariaLabel?: string
  /** For tests and styling hooks: `undo`, `retry`, `dismiss`. */
  dataAction?: string
  /** Primary action gets the subtle neutral button treatment on the right of the footer. */
  primary?: boolean
  disabled?: boolean
  title?: string
}

/** What a line of a toast's list is, shown by its icon. */
export type ToastItemIcon = 'command' | 'wake' | 'turn' | 'subagent' | 'question'

/** One line of a toast's list: what still runs, say. */
export interface ToastItem {
  icon?: ToastItemIcon
  text: string
}

/** The most lines a toast's list shows; the rest are counted ("+2 more"). */
export const TOAST_ITEMS_SHOWN = 3

const ITEM_ICONS: Record<ToastItemIcon, ComponentType<{ size?: number; strokeWidth?: number; 'aria-hidden'?: boolean | 'true' }>> = {
  command: Terminal,
  wake: Clock,
  turn: Activity,
  subagent: Bot,
  question: MessageQuestion
}

interface ToastCardProps {
  title?: string
  message: string
  /** A list under the title (one line each, at most `TOAST_ITEMS_SHOWN`), with the actions on a row of their own. */
  items?: readonly ToastItem[]
  actions?: readonly ToastAction[]
  tone?: ToastTone
  /** Clicking the toast's text opens what it is about. */
  onOpen?: () => void
  openLabel?: string
  /** Shows a close button. */
  onDismiss?: () => void
  /** How long ago it happened ("now", "4m"), where the close button shows once the stack opens. */
  time?: string
  className?: string
  /** A copy fading out after the toast closed: drawn, but not the live toast. */
  ghost?: boolean
  /** Details shown as the text's tooltip. */
  detail?: string
}

/** Read before the text by screen readers, since the tint alone says nothing to them. */
const TONE_SPOKEN: Partial<Record<ToastTone, string>> = { error: 'Error:', paused: 'Warning:' }
/** How long "Copied" shows after the error is copied. */
const COPIED_MS = 1_400

/**
 * Whether a toast's text is cut off, and whether it is open to show all of it: while hovered, or
 * after a click (or Enter) until the next click. Reports a clicked-open toast so its timer can wait.
 */
function useToastExpansion(text: HTMLElement | null, content: string, onPinnedChange?: (pinned: boolean) => void) {
  const [overflows, setOverflows] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [pinned, setPinned] = useState(false)
  const expanded = overflows && (hovered || pinned)
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  useLayoutEffect(() => {
    if (!text) return
    // Measured only while closed: the open text wraps, so it never looks cut off.
    const check = () => {
      if (expandedRef.current) return
      const lines = text.querySelectorAll<HTMLElement>('.ui-toast-title, .ui-toast-message')
      setOverflows([...lines].some((line) => line.scrollWidth > line.clientWidth + 1))
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(text)
    return () => observer.disconnect()
  }, [text, content])
  const report = useRef(onPinnedChange)
  report.current = onPinnedChange
  const held = pinned && overflows
  useEffect(() => { report.current?.(held) }, [held])
  const toggle = () => {
    if (pinned) {
      setPinned(false)
      setHovered(false)
    } else setPinned(true)
  }
  return { overflows, expanded, setHovered, toggle }
}

/** The close button and the time, in the toast's corner. */
function ToastCorner({ onDismiss, time }: Pick<ToastCardProps, 'onDismiss' | 'time'>) {
  if (!onDismiss && !time) return null
  return (
    <span className={`ui-toast-corner${time ? ' has-time' : ''}`}>
      {time && <span className="ui-toast-time">{time}</span>}
      {onDismiss && (
        <button type="button" className="ui-toast-close" data-action="dismiss" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
          <X size={13} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
    </span>
  )
}

/** A toast's actions, as neutral buttons. */
function ToastActions({ actions }: { actions: readonly ToastAction[] }) {
  if (actions.length === 0) return null
  return (
    <span className="ui-toast-actions">
      {actions.map((action) => {
        const primary = action.primary ?? (action.dataAction !== 'report' && action.dataAction !== 'dismiss')
        return (
          <button
            key={action.label}
            type="button"
            className={`ui-toast-action${primary ? ' ui-toast-action-primary' : ''}`}
            data-action={action.dataAction}
            aria-label={action.ariaLabel}
            disabled={action.disabled}
            title={action.title}
            onClick={action.onClick}
          >{action.label}</button>
        )
      })}
    </span>
  )
}

/**
 * A toast with a list: its title with the time in the corner, one line per item (an icon, then the text), "+N more"
 * past `TOAST_ITEMS_SHOWN`, then its actions on a row of their own, at the right. Every line shows, so it never opens.
 */
function ToastListCard({ title, message, items, actions = [], tone = 'neutral', onDismiss, time, className, ghost, detail }: ToastCardProps & { items: readonly ToastItem[] }) {
  const shown = items.slice(0, TOAST_ITEMS_SHOWN)
  const more = items.length - shown.length
  const spoken = ghost ? undefined : TONE_SPOKEN[tone]
  return (
    <div
      className={`ui-toast-card${ghost ? '' : ' ui-toast'} ui-toast-${tone} ui-toast-listed${className ? ` ${className}` : ''}`}
      role={ghost ? undefined : tone === 'error' ? 'alert' : 'status'}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && onDismiss) {
          event.stopPropagation()
          onDismiss()
        }
      }}
    >
      <span className="ui-toast-head" title={detail}>
        {spoken && <span className="sr-only">{spoken} </span>}
        <span className="ui-toast-title">{title}</span>
        <ToastCorner onDismiss={onDismiss} time={time} />
      </span>
      {message && <span className="ui-toast-message">{message}</span>}
      <ul className="ui-toast-items">
        {shown.map((item, index) => {
          const Icon = item.icon ? ITEM_ICONS[item.icon] : undefined
          return (
            <li key={index} className="ui-toast-list-item" data-icon={item.icon}>
              {Icon && <Icon size={12} strokeWidth={2} aria-hidden="true" />}
              <span className="ui-toast-list-text">{item.text}</span>
            </li>
          )
        })}
        {more > 0 && <li className="ui-toast-list-item ui-toast-list-more">+{more} more</li>}
      </ul>
      <ToastActions actions={actions} />
    </div>
  )
}

/** One toast, tinted by its tone: its line or two of text, up to two text actions and a close button. */
function ToastCard(props: ToastCardProps & {
  /** The toast was clicked open (true) or closed again (false). */
  onPinnedChange?: (pinned: boolean) => void
}) {
  if (props.items?.length) return <ToastListCard {...props} items={props.items} />
  return <ToastTextCard {...props} />
}

/** A toast of a line or two of text, which opens to show all of it when it is cut off. */
function ToastTextCard({ title, message, actions = [], tone = 'neutral', onOpen, openLabel, onDismiss, time, className, ghost, detail, onPinnedChange }: ToastCardProps & {
  onPinnedChange?: (pinned: boolean) => void
}) {
  const [textElement, setTextElement] = useState<HTMLElement | null>(null)
  const fullText = title ? `${title}\n${message}` : message
  // A generic failure's "Reference: <id>" goes to the tooltip; Copy, always shown then, copies it with the message.
  const { text: shownMessage, reference } = splitErrorReference(message)
  const tooltip = reference ? [detail, `Reference ${reference}`].filter(Boolean).join('\n') : detail
  const { overflows, expanded, setHovered, toggle } = useToastExpansion(ghost ? null : textElement, fullText, onPinnedChange)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])
  const expandable = overflows && !onOpen
  const spoken = ghost ? undefined : TONE_SPOKEN[tone]
  const text = (
    <>
      {spoken && <span className="sr-only">{spoken} </span>}
      {title && <span className="ui-toast-title">{title}</span>}
      <span className="ui-toast-message">{reference ? shownMessage : message}</span>
    </>
  )
  const showTools = expanded || Boolean(reference)
  const inlineActions = !showTools && !title && actions.length === 1
  const showFooter = showTools || (!inlineActions && actions.length > 0)
  return (
    <div
      className={`ui-toast-card${ghost ? '' : ' ui-toast'} ui-toast-${tone}${title ? ' ui-toast-two-line' : ''}${onOpen ? ' ui-toast-openable' : ''}${overflows ? ' ui-toast-expandable' : ''}${expanded ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
      role={ghost ? undefined : tone === 'error' ? 'alert' : 'status'}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && onDismiss) {
          event.stopPropagation()
          onDismiss()
        }
      }}
    >
      <div className="ui-toast-top">
        <span className="ui-toast-body">
          {onOpen ? (
            <button ref={setTextElement} type="button" className="ui-toast-text ui-toast-open" aria-label={openLabel} title={tooltip} onClick={onOpen}>{text}</button>
          ) : (
            <span
              ref={setTextElement}
              className="ui-toast-text"
              title={tooltip}
              role={expandable ? 'button' : undefined}
              tabIndex={expandable ? 0 : undefined}
              aria-expanded={expandable ? expanded : undefined}
              onClick={expandable ? toggle : undefined}
              onKeyDown={expandable ? (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                toggle()
              } : undefined}
            >{text}</span>
          )}
        </span>
        {inlineActions && <ToastActions actions={actions} />}
        <ToastCorner onDismiss={onDismiss} time={time} />
      </div>
      {showFooter && (
        <div className="ui-toast-footer">
          <div className="ui-toast-footer-left">
            {showTools && (
              <span className="ui-toast-tools">
                <button
                  type="button"
                  className="ui-toast-copy"
                  data-action="copy"
                  aria-label={tone === 'error' ? 'Copy error' : 'Copy text'}
                  title={tone === 'error' ? 'Copy error' : 'Copy text'}
                  onClick={() => void navigator.clipboard?.writeText(fullText).then(() => setCopied(true), () => {})}
                >
                  {copied ? <Check size={12} strokeWidth={2} aria-hidden="true" /> : <Copy size={12} strokeWidth={2} aria-hidden="true" />}
                </button>
                {copied && <span className="ui-toast-copied" role="status">Copied</span>}
              </span>
            )}
          </div>
          {!inlineActions && <ToastActions actions={actions} />}
        </div>
      )}
    </div>
  )
}

export interface ToastInput {
  /** The line of text; a toast with `items` may leave it out. */
  message?: string
  /** A first line in stronger type, such as the thread's name. */
  title?: string
  /** One line each under the title (what still runs, say), at most `TOAST_ITEMS_SHOWN`, then "+N more". */
  items?: readonly ToastItem[]
  /** One action, such as Undo or Retry. Running it closes the toast. `useOffReason` is a hook: why it is off now, or null. */
  action?: { label: string; run: () => void; useOffReason?: () => string | null }
  tone?: ToastTone
  durationMs?: number
  /** A toast with the same key replaces the earlier one, so one thread never has two toasts. */
  key?: string
  /** Clicking the toast's text opens what it is about, and closes the toast. */
  onOpen?: () => void
  /** The accessible name of the open button, e.g. "Open Fix tests". */
  openLabel?: string
  /** Details shown as the text's tooltip. */
  detail?: string
}

const useNeverOff = () => null

interface ToastEntry extends ToastInput { id: number; shownAt: number }

/** What an owner's notice shows. It has no close button: only its actions, which its owner handles, end it. */
type ToastNoticeInput = Pick<ToastCardProps, 'message' | 'actions' | 'detail'>

/**
 * `toasts` are timed, newest first: their time, a close, "Clear all" and newer toasts all end them. `notices` stay
 * exactly as long as their owner keeps them (`ToastNotice`), so nothing here removes one.
 */
const useToastStore = create<{ toasts: ToastEntry[]; notices: (ToastNoticeInput & { id: string })[] }>(() => ({ toasts: [], notices: [] }))
let nextToastId = 0

/** Shows a toast at the front of the stack and returns its id. A toast with the same `key` is replaced. */
export function showToast(input: ToastInput): number {
  const id = ++nextToastId
  useToastStore.setState(({ toasts }) => ({
    toasts: [{ ...input, id, shownAt: Date.now() }, ...toasts.filter((toast) => input.key === undefined || toast.key !== input.key)].slice(0, MAX_TOASTS)
  }))
  return id
}

/** Closes the toast `id`, or every timed toast when no id is given. */
export function dismissToast(id?: number): void {
  useToastStore.setState(({ toasts }) => ({ toasts: id === undefined ? [] : toasts.filter((toast) => toast.id !== id) }))
}

/** Whether a toast shown with `key` is on screen. */
export function isToastShown(key: string): boolean {
  return useToastStore.getState().toasts.some((toast) => toast.key === key)
}

/** Closes the toast shown with `key`, if there is one, such as when its thread is opened another way. */
export function dismissToastByKey(key: string): void {
  const { toasts } = useToastStore.getState()
  if (toasts.some((toast) => toast.key === key)) useToastStore.setState({ toasts: toasts.filter((toast) => toast.key !== key) })
}

/**
 * A notice whose lifetime the caller owns ("Updating from Agigo in 10 s · Cancel"): in the stack, always in full,
 * while this is mounted. Prefer `showToast`.
 */
export function ToastNotice(notice: ToastNoticeInput) {
  const id = useId()
  useLayoutEffect(() => {
    const entry = { ...notice, id }
    useToastStore.setState(({ notices }) => ({
      notices: notices.some((item) => item.id === id) ? notices.map((item) => (item.id === id ? entry : item)) : [...notices, entry]
    }))
  })
  useLayoutEffect(() => () => useToastStore.setState(({ notices }) => ({ notices: notices.filter((item) => item.id !== id) })), [id])
  return null
}

/** Whether Mousse's window has focus. A toast that arrives while the person is away waits for them. */
function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(true)
  useEffect(() => {
    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
    }
  }, [])
  return focused
}

/** Runs out a toast's time, keeping what is left while `paused`. */
function useToastTimer(id: number, duration: number, paused: boolean): void {
  const remaining = useRef(duration)
  useEffect(() => {
    if (paused || !Number.isFinite(remaining.current)) return
    const started = Date.now()
    const timer = setTimeout(() => dismissToast(id), remaining.current)
    return () => {
      clearTimeout(timer)
      remaining.current = Math.max(400, remaining.current - (Date.now() - started))
    }
  }, [id, paused])
}

/** "now", "4m", "2h": how long ago a toast was shown. */
export function toastAge(shownAt: number, now: number): string {
  const seconds = Math.max(0, (now - shownAt) / 1000)
  if (seconds < 45) return 'now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.round(minutes / 60)}h`
}

/** The current time, updated every 30 seconds while `active`, so toast ages stay true. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** The live toasts, and those fading out where they were until `drop` removes them. */
function useToastRows(live: ToastEntry[]) {
  const [state, setState] = useState({ live, rows: live.map((toast) => ({ toast, leaving: false })) })
  let { rows } = state
  if (state.live !== live) {
    const known = new Set(rows.map(({ toast }) => toast.id))
    const ids = new Set(live.map((toast) => toast.id))
    rows = [
      ...live.filter((toast) => !known.has(toast.id)).map((toast) => ({ toast, leaving: false })),
      ...rows.map(({ toast }) => ({ toast, leaving: !ids.has(toast.id) }))
    ]
    setState({ live, rows })
  }
  const drop = (id: number) => setState((current) => ({ ...current, rows: current.rows.filter(({ toast }) => toast.id !== id) }))
  return { rows, drop }
}

/** The window's toast stack, bottom right. Mounted once, at the app root. */
export function ToastHost() {
  const live = useToastStore((state) => state.toasts)
  const notices = useToastStore((state) => state.notices)
  const { rows, drop } = useToastRows(live)
  // Here, not in the stack: the window can go to the background before the first toast arrives.
  const windowFocused = useWindowFocused()
  if (rows.length === 0 && notices.length === 0) return null
  return <ToastStack rows={rows} notices={notices} windowFocused={windowFocused} onGone={drop} />
}

/** Mounted only while there is something to show, so an idle window measures nothing and each stack starts closed. */
function ToastStack({ rows, notices, windowFocused, onGone }: {
  rows: { toast: ToastEntry; leaving: boolean }[]
  notices: (ToastNoticeInput & { id: string })[]
  windowFocused: boolean
  onGone: (id: number) => void
}) {
  const [hovered, setHovered] = useState(false)
  const [focusWithin, setFocusWithin] = useState(false)
  const section = useRef<HTMLElement>(null)
  // A focused toast that closes takes its focus along without a blur.
  useEffect(() => { if (focusWithin && !section.current?.contains(document.activeElement)) setFocusWithin(false) })
  const expanded = hovered || focusWithin
  const now = useNow(rows.length > 0)
  const { at, width, ...place } = useToastPlacement()
  const count = rows.filter((row) => !row.leaving).length
  let depth = 0
  return (
    <FloatingPortal>
      <section
        ref={section}
        className={`ui-toaster ui-toast-stack${expanded ? ' is-expanded' : ''}`}
        data-placement={at}
        aria-label="Notifications"
        style={{ ...place, '--toast-width': `${width}px` } as CSSProperties}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        onFocus={() => setFocusWithin(true)}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusWithin(false) }}
      >
        {expanded && count > 1 && (
          <button type="button" className="ui-toaster-clear" data-action="clear-all" onClick={() => dismissToast()}>Clear all</button>
        )}
        {notices.length > 0 && (
          <ol className="ui-toaster-list">
            {notices.map(({ id, ...notice }) => <li key={id} className="ui-toast-item"><ToastCard {...notice} /></li>)}
          </ol>
        )}
        {rows.length > 0 && (
          <ol className="ui-toaster-list ui-toaster-timed" style={{ '--peeks': Math.min(Math.max(count - 1, 0), PEEK_COUNT) } as CSSProperties}>
            {rows.map(({ toast, leaving }) => (
              <StackedToast
                key={toast.id}
                toast={toast}
                depth={leaving ? depth : depth++}
                leaving={leaving}
                expanded={expanded}
                paused={expanded || !windowFocused}
                now={now}
                onGone={onGone}
              />
            ))}
          </ol>
        )}
      </section>
    </FloatingPortal>
  )
}

function StackedToast({ toast, depth, leaving, expanded, paused, now, onGone }: {
  toast: ToastEntry
  /** 0 for the newest toast, counting back. */
  depth: number
  /** Closed: fading out, and no longer a toast to anyone. */
  leaving: boolean
  expanded: boolean
  paused: boolean
  now: number
  onGone: (id: number) => void
}) {
  // A toast clicked open to read its full text waits until it is closed again.
  const [pinned, setPinned] = useState(false)
  useToastTimer(toast.id, toast.durationMs ?? TOAST_MS, paused || pinned || leaving)
  const gone = useRef(onGone)
  gone.current = onGone
  useEffect(() => {
    if (!leaving) return
    const timer = setTimeout(() => gone.current(toast.id), EXIT_MS)
    return () => clearTimeout(timer)
  }, [leaving, toast.id])
  const [drag, setDrag] = useState(0)
  const dragStart = useRef<{ x: number; pointer: number } | null>(null)

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('.ui-toast-action, .ui-toast-close, .ui-toast-copy')) return
    dragStart.current = { x: event.clientX, pointer: event.pointerId }
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStart.current
    if (!start || start.pointer !== event.pointerId) return
    const dx = event.clientX - start.x
    if (Math.abs(dx) > 4 && !event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId)
    // Only to the right, toward the edge it leaves by; a pull to the left resists.
    setDrag(dx > 0 ? dx : dx / 6)
  }
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStart.current || dragStart.current.pointer !== event.pointerId) return
    dragStart.current = null
    if (drag > SWIPE_DISMISS_PX) dismissToast(toast.id)
    else setDrag(0)
  }
  const { action } = toast
  const { useOffReason = useNeverOff } = action ?? {}
  const offReason = useOffReason()
  const open = toast.onOpen
  // An error toast offers Report (Settings → General → Report button), which opens the report dialog with its draft.
  const reportable = useBugReportStore((state) => state.settings.enabled) && toast.tone === 'error'
  const actions: ToastAction[] = [
    ...(reportable ? [{
      label: 'Report',
      dataAction: 'report',
      ariaLabel: 'Report this error',
      onClick: () => { dismissToast(toast.id); reportError({ title: toast.title ?? '', message: toast.detail ? `${toast.message ?? ''}\n${toast.detail}` : toast.message ?? '', surface: 'toast' }) }
    }] : []),
    ...(action ? [{ label: action.label, dataAction: action.label.toLowerCase(), primary: true, disabled: offReason !== null, title: offReason ?? undefined, onClick: () => { dismissToast(toast.id); action.run() } }] : [])
  ]
  return (
    <li
      className={`ui-toast-item${leaving ? ' ui-toast-ghost' : ''}${!expanded && depth > 0 ? ' is-muted' : ''}`}
      style={{ '--depth': Math.min(depth, PEEK_COUNT + 1) } as CSSProperties}
      data-toast-id={toast.id}
      aria-hidden={leaving || undefined}
      inert={leaving}
    >
      <div
        className={`ui-toast-swipe${drag !== 0 ? ' is-dragging' : ''}`}
        style={drag !== 0 ? { transform: `translate3d(${drag}px, 0, 0)`, opacity: Math.max(0.2, 1 - Math.max(drag, 0) / 220) } : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <ToastCard
          title={toast.title}
          message={toast.message ?? ''}
          items={toast.items}
          tone={toast.tone}
          ghost={leaving}
          {...(leaving ? {} : {
            openLabel: toast.openLabel,
            detail: toast.detail,
            onOpen: open ? () => { dismissToast(toast.id); open() } : undefined,
            actions,
            onDismiss: () => dismissToast(toast.id),
            time: toast.title ? toastAge(toast.shownAt, now) : undefined
          })}
          onPinnedChange={setPinned}
        />
      </div>
    </li>
  )
}
