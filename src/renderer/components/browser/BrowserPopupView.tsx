import { useEffect, useRef } from 'react'
import type { BrowserTabState } from '../../../shared/types'
import type { InAppBrowserPopupFailure, InAppBrowserPopupView } from '../../../shared/browser/inApp'
import { KeepMounted } from '../KeepMounted'
import { BrowserLoadErrorPage } from './BrowserLoadErrorPage'
import { DEVICE_PRESETS } from './BrowserToolbarParts'
import { isShownLoadFailure } from './browserLoadError'

/** How often the window checks where a shown popup page sits, besides layout changes it hears about. */
const PLACE_INTERVAL_MS = 250
/** How long the page follows its place frame by frame after a transition or animation starts around it. */
const FOLLOW_MS = 600

type Bounds = NonNullable<InAppBrowserPopupView['bounds']>

/**
 * Where the page may show: the place's rectangle, unless something of the window covers part of it (a menu, a
 * dialog, a slid-in panel). The page is a view main lays over the window, so it would paint over that thing.
 */
export function uncoveredBounds(element: HTMLElement): Bounds | null {
  const rect = element.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return null
  if (typeof document.elementFromPoint !== 'function') return null
  const inset = Math.min(4, rect.width / 4, rect.height / 4)
  for (const fx of [0, 0.5, 1]) {
    for (const fy of [0, 0.5, 1]) {
      const x = rect.left + inset + (rect.width - inset * 2) * fx
      const y = rect.top + inset + (rect.height - inset * 2) * fy
      const top = document.elementFromPoint(x, y)
      if (!top || !element.contains(top)) return null
    }
  }
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
}

interface BrowserPopupViewProps {
  tab: BrowserTabState & { popupId: string }
  /** The panel's tab on screen. */
  active: boolean
  /** The panel is on screen (docked in a place). */
  shown: boolean
  /** Something of the panel's own is over the page now (its menu, a dialog). */
  covered: boolean
  failure?: InAppBrowserPopupFailure
  loading: boolean
  /** The tab's page is ready for agents (`webContentsId`), or no longer is (`null`). */
  onReady: (tabId: string, webContentsId: number | null) => void
  webContentsId: number | undefined
}

/**
 * A popup tab: the page a tab opened as a new window, which main keeps (with its `window.opener`) in a view laid over
 * the panel. This is its place in the panel: the window tells main where it is, and takes the page off screen while
 * the tab is not shown or something covers it.
 */
export function BrowserPopupView({ tab, active, shown, covered, failure, loading, onReady, webContentsId }: BrowserPopupViewProps) {
  const place = useRef<HTMLDivElement>(null)
  const popupId = tab.popupId
  const failed = failure !== undefined && isShownLoadFailure(failure.errorCode, true)
  const showing = active && shown && !covered && !failed
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady

  useEffect(() => {
    if (webContentsId === undefined) return
    onReadyRef.current(tab.id, webContentsId)
    return () => onReadyRef.current(tab.id, null)
  }, [tab.id, webContentsId])

  useEffect(() => {
    void window.mousse?.inAppBrowser?.popupCommand?.({ popupId, command: 'zoom', factor: tab.zoomFactor })?.catch(() => {})
  }, [popupId, tab.zoomFactor])

  useEffect(() => {
    const api = window.mousse?.inAppBrowser
    if (!api?.setPopupView) return
    let last = ''
    const report = () => {
      const element = place.current
      const bounds = showing && element ? uncoveredBounds(element) : null
      const view: InAppBrowserPopupView = { popupId, bounds }
      const key = JSON.stringify(view)
      if (key === last) return
      last = key
      // A page that closed meanwhile has nothing to place.
      void api.setPopupView(view).catch(() => {})
    }
    report()
    if (!showing) return
    // Slides and resizes move the place: follow it frame by frame while they run, and check it now and then.
    let frame = 0
    let until = 0
    const tick = () => {
      report()
      frame = performance.now() < until ? requestAnimationFrame(tick) : 0
    }
    const follow = () => {
      until = performance.now() + FOLLOW_MS
      if (!frame) frame = requestAnimationFrame(tick)
    }
    const resize = new ResizeObserver(() => report())
    if (place.current) resize.observe(place.current)
    // Menus and dialogs mount at the end of the page's body.
    const portals = new MutationObserver(() => follow())
    portals.observe(document.body, { childList: true })
    const events = ['transitionrun', 'transitionend', 'animationstart', 'animationend'] as const
    for (const name of events) document.addEventListener(name, follow, true)
    window.addEventListener('resize', report)
    document.addEventListener('scroll', report, true)
    const timer = setInterval(report, PLACE_INTERVAL_MS)
    return () => {
      resize.disconnect()
      portals.disconnect()
      for (const name of events) document.removeEventListener(name, follow, true)
      window.removeEventListener('resize', report)
      document.removeEventListener('scroll', report, true)
      clearInterval(timer)
      cancelAnimationFrame(frame)
    }
  }, [popupId, showing])

  const reloadFailed = () => {
    if (!failure) return
    void window.mousse?.inAppBrowser?.popupCommand?.({ popupId, command: 'navigate', url: failure.url })?.catch(() => {})
  }
  const preset = DEVICE_PRESETS.find((item) => item.id === tab.devicePreset)
  return (
    <KeepMounted active={active} preserveLayout className={`browser-viewport${active ? ' active' : ''}${failed ? ' browser-viewport-blank' : ''}`}
      style={tab.deviceToolbarOpen && preset?.width ? { width: preset.width } : undefined}
    >
      {failed && <BrowserLoadErrorPage failure={failure} loading={loading} onReload={reloadFailed} />}
      <div ref={place} className="browser-popup-place" data-browser-tab-id={tab.id} data-browser-popup={popupId} />
    </KeepMounted>
  )
}
