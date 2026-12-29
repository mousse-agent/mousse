import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { ExitFullScreen, FullScreen } from '../../lib/icons'
import { holdZoomKeys } from '../../lib/zoomKeys'
import { setTopLayerHost, topLayerHost } from '../../lib/topLayerHost'
import { registerDialog } from '../ui/Modal'
import { isFullScreenKey, viewerZoomKey, wheelZoomStepper, withShortcut, type ViewerZoomKey } from './viewerKeys'
import './fileViewer.css'

/**
 * Where a file is shown (the Files panel's open file, a bot's Files pane, a file of another computer's thread) and the
 * viewer showing it. The place can go full screen: the same elements, lifted over the whole window (the top layer, so
 * no panel around it clips it), so the file, its page, zoom, scroll and focus are the ones it had, and stay so when it
 * comes back. The window itself fills the display meanwhile (`window.fileFullScreen` in the preload), and comes back to its
 * own bounds and state after; a window already full screen is left so. F turns it on and off, Escape and the exit
 * button leave it.
 *
 * A viewer that zooms (a PDF, a picture, a document) gives its zoom here (`useViewerZoom`): Control (Command on a Mac)
 * with + or =, - and 0, and Control with the wheel or a pinch, zoom the file instead of the app while the keyboard is
 * anywhere in the place; the app's own zoom keys stand aside for that long (`holdZoomKeys`). Elsewhere they zoom the
 * app as always.
 */

export interface ViewerZoom {
  zoom(how: ViewerZoomKey): void
  /** A wheel step with Control, or a pinch, at a point of the window: the viewer may keep that point in place. */
  wheel?(direction: 1 | -1, at: { clientX: number; clientY: number }): void
}

type ZoomSource = RefObject<ViewerZoom | null>

interface RegionApi {
  register(source: ZoomSource): () => void
}

interface ZoomInput {
  detach(): void
  /** The zoom given changed: the app's zoom keys are held, or let go, again. */
  refresh(): void
}

const RegionContext = createContext<RegionApi | null>(null)

/**
 * The zoom keys, wheel and pinch on `scope` for the zoom `current()` gives (none: the keys stay the app's). Holds the
 * app's zoom keys while the keyboard is in `scope` and a zoom is given. Returns what detaches it.
 */
function attachZoomInput(scope: HTMLElement, current: () => ViewerZoom | null): ZoomInput {
  const holder = {}
  const step = wheelZoomStepper()
  const hold = () => holdZoomKeys(holder, Boolean(current()) && scope.contains(document.activeElement))
  const keyDown = (event: KeyboardEvent) => {
    const zoom = current()
    if (!zoom || event.defaultPrevented) return
    const how = viewerZoomKey(event)
    if (!how) return
    event.preventDefault()
    event.stopPropagation()
    zoom.zoom(how)
  }
  const wheel = (event: WheelEvent) => {
    const zoom = current()
    // A viewer inside that zooms on its own (a Markdown preview's text size) already took it.
    if (!zoom || !(event.ctrlKey || event.metaKey) || event.defaultPrevented) return
    // Never the app's (or the page's) zoom: Chromium sends a pinch as a wheel with Control.
    event.preventDefault()
    const direction = step(event.deltaY, event.deltaMode)
    if (!direction) return
    if (zoom.wheel) zoom.wheel(direction, { clientX: event.clientX, clientY: event.clientY })
    else zoom.zoom(direction > 0 ? 'in' : 'out')
  }
  const focusOut = (event: FocusEvent) => {
    if (!(event.relatedTarget instanceof Node && scope.contains(event.relatedTarget))) holdZoomKeys(holder, false)
  }
  scope.addEventListener('keydown', keyDown)
  scope.addEventListener('wheel', wheel, { passive: false })
  // Focus that left without a focusout (the focused field removed): the next focus anywhere puts it right.
  const elsewhere = (event: FocusEvent) => { if (!(event.target instanceof Node && scope.contains(event.target))) holdZoomKeys(holder, false) }
  scope.addEventListener('focusin', hold)
  scope.addEventListener('focusout', focusOut)
  document.addEventListener('focusin', elsewhere)
  hold()
  return {
    refresh: hold,
    detach() {
      scope.removeEventListener('keydown', keyDown)
      scope.removeEventListener('wheel', wheel)
      scope.removeEventListener('focusin', hold)
      scope.removeEventListener('focusout', focusOut)
      document.removeEventListener('focusin', elsewhere)
      holdZoomKeys(holder, false)
    }
  }
}

/**
 * A viewer's zoom keys, wheel and pinch: in the place showing it when there is one (the keys work wherever the
 * keyboard is in it, its toolbar too), else on the viewer itself (`root`). `zoom` null: the viewer does not zoom now.
 * `own`: always on the viewer itself (a dialog opened from a place, which covers it).
 */
export function useViewerZoom(root: RefObject<HTMLElement | null>, zoom: ViewerZoom | null, own = false): void {
  const place = useContext(RegionContext)
  const region = own ? null : place
  const source = useRef<ViewerZoom | null>(zoom)
  source.current = zoom
  const zooms = zoom !== null
  useEffect(() => {
    if (!zooms) return
    if (region) return region.register(source)
    const scope = root.current
    if (!scope) return
    const input = attachZoomInput(scope, () => source.current)
    return input.detach
  }, [region, root, zooms])
}

/** A zoom given to the place by its owner rather than by a viewer (a Markdown preview's text size). */
export function ViewerZoomBinding({ zoom }: { zoom: ViewerZoom | null }): null {
  const root = useRef<HTMLElement | null>(null)
  useViewerZoom(root, zoom)
  return null
}

export interface FileViewRegion {
  /** The place's element (a callback ref): give it `tabIndex={-1}` and `onKeyDown`. */
  ref(element: HTMLElement | null): void
  fullScreen: boolean
  toggleFullScreen(): void
  exitFullScreen(): void
  /** F, Escape and Tab while full screen. Call first from the place's own key handler; true when it took the key. */
  onKeyDown(event: ReactKeyboardEvent): boolean
  /** Wraps the place's viewer, so its zoom is the place's. */
  Provider({ children }: { children: ReactNode }): ReactNode
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), video[controls], audio[controls], iframe'

/**
 * A place that shows a file. `canFullScreen`: what it shows now can go full screen (nothing while it opens or failed);
 * it leaves full screen when that stops.
 */
export function useFileViewRegion(canFullScreen = true): FileViewRegion {
  const [element, ref] = useState<HTMLElement | null>(null)
  const [fullScreen, setFullScreen] = useState(false)
  const on = fullScreen && canFullScreen && element !== null
  const sources = useRef<ZoomSource[]>([])
  const input = useRef<ZoomInput | null>(null)

  useEffect(() => {
    if (fullScreen && !canFullScreen) setFullScreen(false)
  }, [fullScreen, canFullScreen])

  // The zoom of the viewer shown last.
  useEffect(() => {
    if (!element) return
    const attached = attachZoomInput(element, () => sources.current[sources.current.length - 1]?.current ?? null)
    input.current = attached
    return () => {
      attached.detach()
      if (input.current === attached) input.current = null
    }
  }, [element])

  useLayoutEffect(() => {
    if (!on || !element) return
    // The top layer: over everything, whatever panel holds the place (one that clips, or is contained).
    element.setAttribute('popover', 'manual')
    try { element.showPopover() } catch { /* Shown in place, as wide as its panel. */ }
    // Shortcuts of the window around it stand down while it covers the window, as for a dialog.
    const unregister = registerDialog(element)
    setTopLayerHost(element)
    if (!element.contains(document.activeElement)) element.focus({ preventScroll: true })
    // The window fills the display meanwhile, and is as it was after (an older app's bridge: the window stays).
    const bridge = typeof window !== 'undefined' ? window.mousse?.window : undefined
    try { void bridge?.fileFullScreen?.(true)?.catch(() => undefined) } catch { /* In the window only. */ }
    // Ended outside the page: the system's own full screen control, or Escape in a sandboxed frame.
    let stopListening: (() => void) | undefined
    try { stopListening = bridge?.onFileFullScreenExit?.(() => setFullScreen(false)) } catch { /* Nothing to hear. */ }
    return () => {
      stopListening?.()
      try { void bridge?.fileFullScreen?.(false)?.catch(() => undefined) } catch { /* In the window only. */ }
      unregister()
      if (topLayerHost() === element) setTopLayerHost(null)
      try { element.hidePopover() } catch { /* Not shown. */ }
      element.removeAttribute('popover')
    }
  }, [on, element])

  const toggleFullScreen = useCallback(() => setFullScreen((value) => !value), [])
  const exitFullScreen = useCallback(() => setFullScreen(false), [])

  const onKeyDown = useCallback((event: ReactKeyboardEvent): boolean => {
    if (event.defaultPrevented) return false
    if (event.key === 'Escape' && on) {
      event.preventDefault()
      event.stopPropagation()
      setFullScreen(false)
      return true
    }
    if (canFullScreen && isFullScreenKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      setFullScreen((value) => !value)
      return true
    }
    // Tab goes round the place while it covers the window: nothing behind it is reached.
    if (event.key === 'Tab' && on && element) {
      const items = [...element.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((item) => item.tabIndex >= 0 && item.offsetParent !== null)
      const index = items.indexOf(document.activeElement as HTMLElement)
      const wrapTo = !items.length ? element : event.shiftKey ? (index === 0 || document.activeElement === element ? items[items.length - 1] : null) : index === items.length - 1 ? items[0] : null
      if (wrapTo) {
        event.preventDefault()
        wrapTo.focus()
        return true
      }
    }
    return false
  }, [on, canFullScreen, element])

  const api = useMemo<RegionApi>(() => ({
    register(source) {
      sources.current = [...sources.current.filter((item) => item !== source), source]
      input.current?.refresh()
      return () => {
        sources.current = sources.current.filter((item) => item !== source)
        input.current?.refresh()
      }
    }
  }), [])
  const Provider = useMemo(() => function FileViewRegionProvider({ children }: { children: ReactNode }) {
    return <RegionContext.Provider value={api}>{children}</RegionContext.Provider>
  }, [api])

  return { ref, fullScreen: on, toggleFullScreen, exitFullScreen, onKeyDown, Provider }
}

/** Full screen and back: the place's button, with its shortcut in the tooltip. */
export function FullScreenButton({ region, className, size = 14 }: { region: Pick<FileViewRegion, 'fullScreen' | 'toggleFullScreen'>; className: string; size?: number }) {
  const label = region.fullScreen ? 'Exit full screen' : 'Full screen'
  return <button type="button" className={`${className} file-full-screen-btn`} aria-label={label} title={withShortcut(label, region.fullScreen ? 'exit' : 'full')}
    aria-pressed={region.fullScreen} onClick={region.toggleFullScreen}>
    {region.fullScreen ? <ExitFullScreen size={size} strokeWidth={2} /> : <FullScreen size={size} strokeWidth={2} />}
  </button>
}
