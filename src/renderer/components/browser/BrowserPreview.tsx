import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { Globe, Maximize, X } from '../../lib/icons'
import type { WatchedBrowserView } from '../../../shared/browser/watched'
import { watchedPageKey } from '../../stores/watchedBrowserStore'
import { WatchedBrowserFrame } from './WatchedBrowserFrame'
import type { WatchedBrowserStatus, WatchedTakeOverToggle } from './WatchedBrowserPane'
import { BrowserTakeOverToggle } from './BrowserTakeOverToggle'
import './browserPreview.css'

type Position = { x: number; y: number }

function readPosition(key: string): Position | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) return { x: saved.x, y: saved.y }
  } catch { /* A blocked store or an invalid value leaves the default. */ }
}

/** Where the preview sits in its area: docked by the stylesheet until dragged, then kept under `key`. */
function usePreviewPosition(key: string, visible: boolean) {
  const preview = useRef<HTMLElement>(null)
  const preferred = useRef<Position | undefined>(undefined)
  const [position, setPosition] = useState<Position>()
  const drag = useRef<{ id: number; offset: Position; moved: boolean } | null>(null)

  const place = useCallback((point: Position) => {
    const panel = preview.current!
    const area = panel.parentElement!
    const clamped = {
      x: Math.max(0, Math.min(point.x, area.clientWidth - panel.offsetWidth)),
      y: Math.max(0, Math.min(point.y, area.clientHeight - panel.offsetHeight))
    }
    setPosition((previous) => previous?.x === clamped.x && previous.y === clamped.y ? previous : clamped)
    return clamped
  }, [])

  useLayoutEffect(() => {
    if (!visible) return
    const panel = preview.current!
    preferred.current = readPosition(key)
    const resize = () => {
      if (preferred.current) place(preferred.current)
      else setPosition(undefined)
    }
    resize()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(resize)
    observer?.observe(panel.parentElement!)
    observer?.observe(panel)
    return () => {
      observer?.disconnect()
      drag.current = null
    }
  }, [key, place, visible])

  return {
    preview,
    position,
    start(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0 || drag.current || (event.target as Element).closest('button')) return
      const rect = preview.current!.getBoundingClientRect()
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { id: event.pointerId, offset: { x: event.clientX - rect.left, y: event.clientY - rect.top }, moved: false }
    },
    move(event: PointerEvent<HTMLElement>) {
      const active = drag.current
      if (active?.id !== event.pointerId) return
      const area = preview.current!.parentElement!.getBoundingClientRect()
      preferred.current = place({ x: event.clientX - area.left - active.offset.x, y: event.clientY - area.top - active.offset.y })
      active.moved = true
    },
    end(event: PointerEvent<HTMLElement>) {
      const active = drag.current
      if (active?.id !== event.pointerId) return
      drag.current = null
      if (active.moved) {
        try { localStorage.setItem(key, JSON.stringify(preferred.current)) } catch { /* Storage is optional. */ }
      }
    }
  }
}

function PageIcon({ origin }: { origin: string }) {
  const [failed, setFailed] = useState(false)
  return failed ? <Globe size={12} aria-hidden /> : <img className="browser-preview-favicon" alt=""
    src={`${origin}/favicon.ico`} crossOrigin="anonymous" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
}

type PreviewView = Pick<WatchedBrowserView, 'open' | 'frame' | 'cursor' | 'tab' | 'tabId'>

/**
 * A small view-only picture of a watched browser tab, laid over the bottom right of its positioned area (the
 * stylesheet's `--browser-preview-right` moves it in). Its header drags it; the place is kept under `positionKey`.
 * It shows while `status` is live; `dismissed` shows only a chip that brings it back. Its owner decides when it
 * may show, what it watches and how long a dismissal lasts. The page itself is view-only here; the take-over toggle
 * (`takeOver`, where its owner offers it) takes it from the agent and hands it back, as in the larger view.
 */
export function BrowserPreview({ view, label, title, favicon, status, dismissed, positionKey, takeOver, onExpand, onDismiss, onShow }: {
  view: PreviewView | undefined
  /** The browser's name: the preview's and the Expand button's. */
  label: string
  /** The page's name in the header. */
  title: string
  /** The page's origin, to ask it for its icon. Leave it out for a page this computer must not reach (another computer's). */
  favicon?: string
  status: WatchedBrowserStatus | undefined
  dismissed: boolean
  positionKey: string
  /** The take-over toggle, and who has the page otherwise ("the agent", a bot's name). */
  takeOver?: WatchedTakeOverToggle & { user: string }
  onExpand(): void
  onDismiss(): void
  onShow(): void
}) {
  // A new page's picture is awaited at the last page's shape, so the preview does not jump.
  const waiting = Boolean(view?.frame && view.frame.pageKey !== watchedPageKey(view))
  const [lastViewport, setLastViewport] = useState<NonNullable<PreviewView['frame']>['viewport']>()
  const { width, height } = view?.frame?.viewport ?? {}
  useLayoutEffect(() => {
    if (!waiting && width !== undefined && height !== undefined) setLastViewport({ width, height })
  }, [height, waiting, width])
  const { preview, position, start, move, end } = usePreviewPosition(positionKey, Boolean(status && status.live && !dismissed))
  if (dismissed) return <button type="button" className="browser-preview-chip" aria-label="Show browser preview" onClick={onShow}>
    <Globe size={12} aria-hidden />Browser
  </button>
  if (!view || !status || !status.live) return null

  return <figure ref={preview} className="browser-preview" aria-label={label}
    style={position && { left: position.x, top: position.y, right: 'auto', bottom: 'auto' }}>
    <figcaption onPointerDown={start} onPointerMove={move} onPointerUp={end} onLostPointerCapture={end}>
      {favicon ? <PageIcon key={favicon} origin={favicon} /> : <Globe size={12} aria-hidden />}
      <span className="browser-preview-title" title={title}>{title}</span>
      <span className={`browser-preview-dot${waiting || status.attention ? '' : ' is-live'}`} role="img"
        aria-label={waiting ? 'Loading preview' : status.text} title={waiting ? 'Loading preview' : status.detail ?? status.text} />
      {takeOver && <BrowserTakeOverToggle held={takeOver.held} busy={takeOver.busy} waiting={takeOver.waiting} user={takeOver.user} size={13} onToggle={takeOver.press} />}
      <button type="button" className="browser-toolbar-btn" aria-label={`Expand ${label}`} title="Expand" onClick={onExpand}><Maximize size={13} /></button>
      <button type="button" className="browser-toolbar-btn" aria-label="Dismiss browser preview" title="Dismiss" onClick={onDismiss}><X size={14} /></button>
    </figcaption>
    <WatchedBrowserFrame label={label} view={view}
      {...(waiting ? { placeholder: <span className="browser-preview-loading" role="status">Loading preview…</span>, viewport: lastViewport } : {})} />
  </figure>
}
