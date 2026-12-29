import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { FitPage, Minus, Plus } from '../../lib/icons'
import { useViewerZoom } from './FileViewRegion'
import { withShortcut } from './viewerKeys'
import '../documents/documentViewers.css'
import './fileViewer.css'

/**
 * A picture's zoom, for every place that shows one large (the file viewer, the full-screen preview): fitted to the view by default (never enlarged past its own size), or at a share of its own
 * size (100%: one picture pixel to one CSS pixel). A picture larger than the view scrolls, or is dragged, to pan.
 * Control (Command) with + and -, the wheel or a pinch zoom it (`useViewerZoom`); with 0 it shows at its own size. A click goes between fitted and its own size, as the
 * cursor over the picture says.
 */

export const IMAGE_MIN_ZOOM = 0.1
export const IMAGE_MAX_ZOOM = 8
const STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 6, 8]

/** The next zoom of the picture ladder from `current` (`direction`: +1 in, -1 out). */
export function stepImageZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return STEPS.find((step) => step > current + 0.005) ?? IMAGE_MAX_ZOOM
  for (let index = STEPS.length - 1; index >= 0; index -= 1) if (STEPS[index]! < current - 0.005) return STEPS[index]!
  return IMAGE_MIN_ZOOM
}

/** The zoom that fits a picture of `natural` size whole in `view`, never past its own size. */
export function fitImageZoom(natural: { width: number; height: number }, view: { width: number; height: number }): number {
  if (natural.width <= 0 || natural.height <= 0 || view.width <= 0 || view.height <= 0) return 1
  return Math.min(1, view.width / natural.width, view.height / natural.height)
}

/** How far (px) a press may slip and still be a click. */
const CLICK_SLACK = 4

export interface PictureSize { width: number; height: number }

/** The room kept around the picture, in CSS pixels: a zoomed one can be moved clear of what lies over its edges. */
export interface PictureRoom { x: number; top: number; bottom: number }

export type ImageZoom = ReturnType<typeof useImageZoom>

/**
 * The zoom of the picture named `id` (another one starts fitted again). The keys and the wheel work inside `rootRef`.
 * `size`: the picture's own size when it is known before it loads, and what counts when a smaller drawing loads first.
 */
export function useImageZoom(rootRef: RefObject<HTMLElement | null>, { id, room: pad, size, ownKeys = false }: {
  id: string
  room: PictureRoom
  size?: PictureSize
  /** The keys stay on `rootRef`, also inside a place that shows a file (a dialog over it). */
  ownKeys?: boolean
}) {
  const [viewNode, viewRef] = useState<HTMLDivElement | null>(null)
  const [picture, setPicture] = useState<{ id: string; loaded: PictureSize | null; zoom: number | 'fit' }>({ id, loaded: null, zoom: 'fit' })
  if (picture.id !== id) setPicture({ id, loaded: null, zoom: 'fit' })
  const natural = size ?? picture.loaded
  const zoom = picture.zoom
  const setZoom = useCallback((next: number | 'fit') => setPicture((prev) => ({ ...prev, zoom: next })), [])
  const [view, setView] = useState({ width: 0, height: 0 })
  /** A point of the picture (its share across and down) kept at a point of the view (`x`, `y`) after a zoom. */
  const keep = useRef<{ across: number; down: number; x: number; y: number } | null>(null)

  useEffect(() => {
    const node = viewNode
    if (!node) return
    const measure = () => setView((prev) => (prev.width === node.clientWidth && prev.height === node.clientHeight ? prev : { width: node.clientWidth, height: node.clientHeight }))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [viewNode])

  const room = { width: Math.max(0, view.width - pad.x * 2), height: Math.max(0, view.height - pad.top - pad.bottom) }
  const fit = natural ? fitImageZoom(natural, room) : 1
  const shown = zoom === 'fit' ? fit : zoom
  const width = natural ? Math.max(1, Math.round(natural.width * shown)) : undefined
  const height = natural ? Math.max(1, Math.round(natural.height * shown)) : undefined

  const changeZoom = useCallback((next: number | 'fit', at?: { clientX: number; clientY: number }) => {
    const node = viewNode
    const picture = node?.querySelector('img')
    if (node && picture) {
      const box = picture.getBoundingClientRect()
      const frame = node.getBoundingClientRect()
      const x = at ? at.clientX - frame.left : node.clientWidth / 2
      const y = at ? at.clientY - frame.top : node.clientHeight / 2
      const across = box.width > 0 ? Math.max(0, Math.min(1, (frame.left + x - box.left) / box.width)) : 0.5
      const down = box.height > 0 ? Math.max(0, Math.min(1, (frame.top + y - box.top) / box.height)) : 0.5
      keep.current = { across, down, x, y }
    }
    setZoom(next === 'fit' ? 'fit' : Math.min(IMAGE_MAX_ZOOM, Math.max(IMAGE_MIN_ZOOM, next)))
  }, [viewNode, setZoom])

  /** The point of the picture in the middle of the view, as last scrolled: kept there when the view changes size. */
  const middle = useRef<{ across: number; down: number } | null>(null)
  useEffect(() => { middle.current = null }, [id])
  /** Where the viewer last scrolled the picture itself: that scroll is not the reader moving it. */
  const placed = useRef<{ left: number; top: number } | null>(null)
  const placeAt = (kept: { across: number; down: number; x: number; y: number }) => {
    const node = viewNode
    const picture = node?.querySelector('img')
    if (!node || !picture) return
    const box = picture.getBoundingClientRect()
    const frame = node.getBoundingClientRect()
    node.scrollLeft += box.left + kept.across * box.width - (frame.left + kept.x)
    node.scrollTop += box.top + kept.down * box.height - (frame.top + kept.y)
    placed.current = { left: node.scrollLeft, top: node.scrollTop }
  }
  const measured = useRef(view)
  measured.current = view
  const noteMiddle = (afterZoom = false) => {
    const node = viewNode
    const picture = node?.querySelector('img')
    if (!node || !picture) return
    // A scroll the browser made as the view changed size (clamped to the new room) is not the reader's: the middle
    // they had is put back once the new size is known.
    if (!afterZoom && (node.clientWidth !== measured.current.width || node.clientHeight !== measured.current.height)) return
    // The viewer's own placing, held short by the picture's edge in a larger view: the reader's middle stays the one
    // they chose, for when the view is smaller again.
    if (!afterZoom && placed.current && node.scrollLeft === placed.current.left && node.scrollTop === placed.current.top) return
    // The reader moved it: a later return to the placed spot is theirs too.
    placed.current = null
    const box = picture.getBoundingClientRect()
    const frame = node.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) return
    middle.current = {
      across: Math.max(0, Math.min(1, (frame.left + node.clientWidth / 2 - box.left) / box.width)),
      down: Math.max(0, Math.min(1, (frame.top + node.clientHeight / 2 - box.top) / box.height))
    }
  }

  // After a zoom, the point that was under the pointer (or the middle) is there again.
  useLayoutEffect(() => {
    const kept = keep.current
    if (!kept) return
    keep.current = null
    placeAt(kept)
    noteMiddle(true)
  }, [width, height])

  // A new view size (full screen and back, a panel resized): the picture's middle stays in the middle.
  useLayoutEffect(() => {
    const node = viewNode
    if (!node || !middle.current) return
    placeAt({ ...middle.current, x: node.clientWidth / 2, y: node.clientHeight / 2 })
  }, [view.width, view.height])

  const zoomBy = (how: 'in' | 'out' | 'reset', at?: { clientX: number; clientY: number }) => {
    if (!natural) return
    if (how === 'reset') changeZoom(1, at)
    // Past the ladder's end (a huge picture fitted below the smallest zoom) a step changes nothing, as the bar's buttons.
    else if (how === 'in' ? shown < IMAGE_MAX_ZOOM - 0.005 : shown > IMAGE_MIN_ZOOM + 0.005) changeZoom(stepImageZoom(shown, how === 'in' ? 1 : -1), at)
  }
  useViewerZoom(rootRef, natural ? { zoom: (how) => zoomBy(how), wheel: (direction, at) => zoomBy(direction > 0 ? 'in' : 'out', at) } : null, ownKeys)

  // Dragging a picture larger than the view pans it.
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  /** The press moved the picture: the click it ends with is not one to zoom. */
  const moved = useRef(false)
  const larger = Boolean(width && height && (width > room.width || height > room.height))
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const node = viewNode
    moved.current = false
    if (!node || !larger || event.button !== 0 || event.pointerType === 'touch') return
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: node.scrollLeft, top: node.scrollTop }
    node.setPointerCapture?.(event.pointerId)
    setDragging(true)
    event.preventDefault()
    rootRef.current?.focus({ preventScroll: true })
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const node = viewNode
    const from = drag.current
    if (!node || !from || from.id !== event.pointerId) return
    if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > CLICK_SLACK) moved.current = true
    node.scrollLeft = from.left - (event.clientX - from.x)
    node.scrollTop = from.top - (event.clientY - from.y)
  }
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    setDragging(false)
  }

  const onClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const box = viewNode?.querySelector('img')?.getBoundingClientRect()
    // By place, not target: a press that may pan is the view's.
    if (!natural || !box || moved.current || event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) return
    // A picture that fits at its own size goes to twice that.
    changeZoom(zoom !== 'fit' ? 'fit' : fit < 1 ? 1 : 2, event)
  }
  const loaded = useCallback((next: PictureSize) =>
    setPicture((prev) => (prev.loaded?.width === next.width && prev.loaded.height === next.height ? prev : { ...prev, loaded: next })), [])

  return {
    natural, shown, larger, dragging, loaded, zoomBy,
    fitted: zoom === 'fit',
    actual: zoom === 1,
    fitToView: () => { if (natural) changeZoom('fit') },
    stageStyle: width && height ? { width: width + pad.x * 2, height: height + pad.top + pad.bottom, padding: `${pad.top}px ${pad.x}px ${pad.bottom}px` } : undefined,
    pictureStyle: width && height ? { width, height } : undefined,
    viewProps: { ref: viewRef, onScroll: () => noteMiddle(), onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag, onClick }
  }
}

/** The picture in its view, which scrolls when it is larger. */
export function ImageZoomView({ zoom, src, alt, size, onSize }: { zoom: ImageZoom; src: string; alt: string; size?: PictureSize; onSize?(size: PictureSize): void }) {
  return <div {...zoom.viewProps} className={`image-viewer-view${zoom.larger ? ' is-pannable' : ''}${zoom.dragging ? ' is-dragging' : ''}`}>
    <div className="image-viewer-stage" style={zoom.stageStyle}>
      <img src={src} alt={alt} {...size} draggable={false} style={zoom.pictureStyle}
        className={`${zoom.fitted ? 'zooms-in' : 'zooms-out'}${zoom.shown >= 2 ? ' is-magnified' : ''}`}
        onLoad={(event) => {
          const own = { width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight }
          if (!own.width || !own.height) return
          zoom.loaded(own)
          onSize?.(own)
        }} />
    </div>
  </div>
}

/** Zoom out, the zoom, zoom in, fit and 1:1. A button that can do nothing now (a step past the end, a picture still loading) is never `disabled`, which would drop the keyboard focus. */
export function ImageZoomControls({ zoom }: { zoom: ImageZoom }) {
  const { natural, shown, zoomBy } = zoom
  const percent = `${Math.round(shown * 100)}%`
  return <>
    <div className="doc-viewer-group" role="group" aria-label="Zoom">
      <button type="button" className="doc-viewer-btn" aria-label="Zoom out" title={withShortcut('Zoom out', 'out')} aria-disabled={!natural || shown <= IMAGE_MIN_ZOOM + 0.005} onClick={() => zoomBy('out')}>
        <Minus size={14} strokeWidth={2} />
      </button>
      <span className="doc-viewer-meta file-zoom-value" aria-label={`Zoom ${percent}`} title="Zoom">{natural ? percent : '–'}</span>
      <button type="button" className="doc-viewer-btn" aria-label="Zoom in" title={withShortcut('Zoom in', 'in')} aria-disabled={!natural || shown >= IMAGE_MAX_ZOOM - 0.005} onClick={() => zoomBy('in')}>
        <Plus size={14} strokeWidth={2} />
      </button>
    </div>
    <div className="doc-viewer-group" role="group" aria-label="Fit">
      <button type="button" className="doc-viewer-btn" aria-label="Fit to view" title="Fit to view" aria-pressed={zoom.fitted} aria-disabled={!natural} onClick={zoom.fitToView}>
        <FitPage size={14} strokeWidth={2} />
      </button>
      <button type="button" className="doc-viewer-btn doc-viewer-btn-text" aria-label="Actual size" title={withShortcut('Actual size', 'reset')} aria-pressed={zoom.actual} aria-disabled={!natural} onClick={() => zoomBy('reset')}>
        1:1
      </button>
    </div>
  </>
}
