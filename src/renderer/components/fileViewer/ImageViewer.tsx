import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { FitPage, Minus, Plus } from '../../lib/icons'
import { useViewerZoom } from './FileViewRegion'
import { withShortcut } from './viewerKeys'
import '../documents/documentViewers.css'

/**
 * A picture with its zoom: fitted to the view by default (never enlarged past its own size), or at a share of its own
 * size (100%: one picture pixel to one CSS pixel). A picture larger than the view scrolls, or is dragged, to pan.
 * Control (Command) with + and -, the wheel or a pinch zoom it (`useViewerZoom`); with 0 it shows at its own size.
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

const PAD = 16

export function ImageViewer({ src, alt, onSize, compact = false }: {
  src: string
  alt: string
  /** The picture's own size, once it loaded. */
  onSize?(size: { width: number; height: number }): void
  compact?: boolean
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [view, setView] = useState({ width: 0, height: 0 })
  const [zoom, setZoom] = useState<number | 'fit'>('fit')
  /** A point of the picture (its share across and down) kept at a point of the view (`x`, `y`) after a zoom. */
  const keep = useRef<{ across: number; down: number; x: number; y: number } | null>(null)

  useEffect(() => {
    const node = viewRef.current
    if (!node) return
    const measure = () => setView((prev) => (prev.width === node.clientWidth && prev.height === node.clientHeight ? prev : { width: node.clientWidth, height: node.clientHeight }))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const room = { width: Math.max(0, view.width - PAD * 2), height: Math.max(0, view.height - PAD * 2) }
  const fit = natural ? fitImageZoom(natural, room) : 1
  const shown = zoom === 'fit' ? fit : zoom
  const width = natural ? Math.max(1, Math.round(natural.width * shown)) : undefined
  const height = natural ? Math.max(1, Math.round(natural.height * shown)) : undefined

  const changeZoom = useCallback((next: number | 'fit', at?: { clientX: number; clientY: number }) => {
    const node = viewRef.current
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
  }, [])

  /** The point of the picture in the middle of the view, as last scrolled: kept there when the view changes size. */
  const middle = useRef<{ across: number; down: number } | null>(null)
  /** Where the viewer last scrolled the picture itself: that scroll is not the reader moving it. */
  const placed = useRef<{ left: number; top: number } | null>(null)
  const placeAt = (kept: { across: number; down: number; x: number; y: number }) => {
    const node = viewRef.current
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
    const node = viewRef.current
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
    const node = viewRef.current
    if (!node || !middle.current) return
    placeAt({ ...middle.current, x: node.clientWidth / 2, y: node.clientHeight / 2 })
  }, [view.width, view.height])

  const zoomBy = (how: 'in' | 'out' | 'reset', at?: { clientX: number; clientY: number }) => {
    if (how === 'reset') changeZoom(1, at)
    // Past the ladder's end (a huge picture fitted below the smallest zoom) a step changes nothing, as the bar's buttons.
    else if (how === 'in' ? shown < IMAGE_MAX_ZOOM - 0.005 : shown > IMAGE_MIN_ZOOM + 0.005) changeZoom(stepImageZoom(shown, how === 'in' ? 1 : -1), at)
  }
  useViewerZoom(rootRef, natural ? { zoom: (how) => zoomBy(how), wheel: (direction, at) => zoomBy(direction > 0 ? 'in' : 'out', at) } : null)

  // Dragging a picture larger than the view pans it.
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const larger = Boolean(width && height && (width > room.width || height > room.height))
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const node = viewRef.current
    if (!node || !larger || event.button !== 0 || event.pointerType === 'touch') return
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: node.scrollLeft, top: node.scrollTop }
    node.setPointerCapture?.(event.pointerId)
    setDragging(true)
    event.preventDefault()
    rootRef.current?.focus({ preventScroll: true })
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const node = viewRef.current
    const from = drag.current
    if (!node || !from || from.id !== event.pointerId) return
    node.scrollLeft = from.left - (event.clientX - from.x)
    node.scrollTop = from.top - (event.clientY - from.y)
  }
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return
    drag.current = null
    setDragging(false)
  }

  const percent = `${Math.round(shown * 100)}%`
  return <div ref={rootRef} className={`doc-viewer image-viewer${compact ? ' is-compact' : ''}`} data-doc-kind="image" tabIndex={-1}>
    <div className="doc-viewer-bar" role="toolbar" aria-label="Picture controls">
      <div className="doc-viewer-group" role="group" aria-label="Zoom">
        <button type="button" className="doc-viewer-btn" aria-label="Zoom out" title={withShortcut('Zoom out', 'out')} disabled={!natural || shown <= IMAGE_MIN_ZOOM + 0.005} onClick={() => zoomBy('out')}>
          <Minus size={14} strokeWidth={2} />
        </button>
        <span className="doc-viewer-meta file-zoom-value" aria-label={`Zoom ${percent}`} title="Zoom">{natural ? percent : '–'}</span>
        <button type="button" className="doc-viewer-btn" aria-label="Zoom in" title={withShortcut('Zoom in', 'in')} disabled={!natural || shown >= IMAGE_MAX_ZOOM - 0.005} onClick={() => zoomBy('in')}>
          <Plus size={14} strokeWidth={2} />
        </button>
      </div>
      <div className="doc-viewer-group" role="group" aria-label="Fit">
        <button type="button" className="doc-viewer-btn" aria-label="Fit to view" title="Fit to view" aria-pressed={zoom === 'fit'} disabled={!natural} onClick={() => changeZoom('fit')}>
          <FitPage size={14} strokeWidth={2} />
        </button>
        <button type="button" className="doc-viewer-btn doc-viewer-btn-text" aria-label="Actual size" title={withShortcut('Actual size', 'reset')} aria-pressed={zoom === 1} disabled={!natural} onClick={() => zoomBy('reset')}>
          1:1
        </button>
      </div>
      {natural && <span className="doc-viewer-meta image-viewer-size">{natural.width} × {natural.height}</span>}
    </div>
    <div ref={viewRef} className={`image-viewer-view${larger ? ' is-pannable' : ''}${dragging ? ' is-dragging' : ''}`}
      onScroll={() => noteMiddle()} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}>
      <div className="image-viewer-stage" style={width && height ? { width: width + PAD * 2, height: height + PAD * 2 } : undefined}>
        <img src={src} alt={alt} draggable={false} style={width && height ? { width, height } : undefined}
          className={shown >= 2 ? 'is-magnified' : undefined}
          onLoad={(event) => {
            const size = { width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight }
            if (!size.width || !size.height) return
            setNatural((prev) => (prev?.width === size.width && prev.height === size.height ? prev : size))
            onSize?.(size)
          }} />
      </div>
    </div>
  </div>
}
