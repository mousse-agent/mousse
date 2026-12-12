import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowShrink, ChevronLeft, ChevronRight, Minus, Plus } from '../../lib/icons'
import { DelayedLoader } from '../ui/DelayedLoader'
import { useViewerZoom } from '../fileViewer/FileViewRegion'
import { withShortcut } from '../fileViewer/viewerKeys'
import { DOC_MAX_ZOOM, DOC_MIN_ZOOM, stepZoom } from './pdfLayout'
import { createWorkerClient, type WorkerClient } from './workerRpc'
import type { PptxSlideSummary, PptxWorkerMethods } from './pptx.worker'

const OPEN_TIMEOUT_MS = 30_000

export default function PptxDocumentViewer({ data, compact = false }: { path: string; data: Uint8Array; compact?: boolean }) {
  const [client, setClient] = useState<WorkerClient<PptxWorkerMethods> | null>(null)
  const [slides, setSlides] = useState<readonly PptxSlideSummary[]>([])
  const [slideIndex, setSlideIndex] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [paintError, setPaintError] = useState<string | null>(null)
  const [zoom, setZoom] = useState<number | null>(null)
  const [stageSize, setStageSize] = useState({ width: 640, height: 420 })

  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setSlides([])
    setSlideIndex(0)

    const worker = new Worker(new URL('./pptx.worker.ts', import.meta.url), { type: 'module' })
    const rpc = createWorkerClient<PptxWorkerMethods>(worker)
    setClient(rpc)

    const timeout = setTimeout(() => {
      if (cancelled) return
      cancelled = true
      rpc.dispose()
      setClient(null)
      setError('This presentation took too long to preview.')
      setLoading(false)
    }, OPEN_TIMEOUT_MS)

    const copy = new Uint8Array(data.byteLength)
    copy.set(data)
    void rpc
      .call('open', { bytes: copy.buffer }, { transfer: [copy.buffer] })
      .then((result) => {
        clearTimeout(timeout)
        if (cancelled) return
        setSlides(result.slides)
        setLoading(false)
      })
      .catch((cause: unknown) => {
        clearTimeout(timeout)
        if (cancelled) return
        setError(cause instanceof Error ? cause.message : 'Unable to open this presentation.')
        setLoading(false)
      })

    return () => {
      cancelled = true
      clearTimeout(timeout)
      rpc.dispose()
      setClient(null)
    }
  }, [data])

  useEffect(() => {
    const node = stageRef.current
    if (!node) return
    const measure = () => {
      const rect = node.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
            ? prev
            : { width: rect.width, height: rect.height }
        )
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [slides.length])

  const activeSlide = slides[slideIndex]

  const scale = useMemo(() => {
    if (!activeSlide) return 1
    if (zoom !== null) return Math.min(DOC_MAX_ZOOM, Math.max(DOC_MIN_ZOOM, zoom))
    const pad = compact ? 24 : 32
    const availW = Math.max(160, stageSize.width - pad)
    const availH = Math.max(120, stageSize.height - pad)
    return Math.min(availW / activeSlide.width, availH / activeSlide.height)
  }, [activeSlide, zoom, stageSize.width, stageSize.height, compact])

  // Control (Command) with + and -, the wheel or a pinch zoom the slide; with 0 it fits the view again.
  const rootRef = useRef<HTMLDivElement>(null)
  // Within the bar's bounds: a slide fitted below the smallest zoom is not enlarged by zooming out.
  useViewerZoom(rootRef, activeSlide ? { zoom: (how) => {
    if (how === 'reset') setZoom(null)
    else if (how === 'in' ? scale < DOC_MAX_ZOOM - 0.01 : scale > DOC_MIN_ZOOM + 0.01) setZoom(stepZoom(scale, how === 'in' ? 1 : -1))
  } } : null)

  const frameWidth = activeSlide ? Math.max(120, Math.round(activeSlide.width * scale)) : 0
  const frameHeight = activeSlide ? Math.max(80, Math.round(activeSlide.height * scale)) : 0

  useEffect(() => {
    if (!client || !activeSlide) return
    const controller = new AbortController()
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    setPaintError(null)
    void client
      .call('paint', { index: slideIndex, scale, dpr }, { signal: controller.signal })
      .then((painted) => {
        if (!painted) return
        const canvas = canvasRef.current
        if (controller.signal.aborted || !canvas) {
          painted.bitmap.close()
          return
        }
        canvas.width = painted.width
        canvas.height = painted.height
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.clearRect(0, 0, painted.width, painted.height)
          ctx.drawImage(painted.bitmap, 0, 0)
        }
        painted.bitmap.close()
        setPaintError(null)
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        if ((cause as { name?: string })?.name === 'AbortError') return
        setPaintError(cause instanceof Error ? cause.message : 'Unable to render this slide.')
      })
    return () => controller.abort()
  }, [client, activeSlide, slideIndex, scale])

  const stepSlide = useCallback(
    (delta: -1 | 1) => {
      setSlideIndex((current) => Math.max(0, Math.min(slides.length - 1, current + delta)))
    },
    [slides.length]
  )

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'PageDown') {
      event.preventDefault()
      stepSlide(1)
    } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault()
      stepSlide(-1)
    }
  }

  return (
    <div ref={rootRef} className={`doc-viewer${compact ? ' is-compact' : ''}`} data-doc-kind="pptx" tabIndex={0} onKeyDown={handleKeyDown}>
      <div className="doc-viewer-bar" role="toolbar" aria-label="Presentation controls">
        <div className="doc-viewer-group">
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Previous slide"
            title="Previous slide"
            disabled={slideIndex <= 0}
            onClick={() => stepSlide(-1)}
          >
            <ChevronLeft size={14} strokeWidth={2} />
          </button>
          <span className="doc-viewer-meta">
            {slides.length > 0 ? `Slide ${slideIndex + 1} / ${slides.length}` : 'Slides'}
          </span>
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Next slide"
            title="Next slide"
            disabled={slideIndex >= slides.length - 1}
            onClick={() => stepSlide(1)}
          >
            <ChevronRight size={14} strokeWidth={2} />
          </button>
        </div>

        <div className="doc-viewer-spacer" />

        <div className="doc-viewer-group">
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Zoom out"
            title={withShortcut('Zoom out', 'out')}
            disabled={scale <= DOC_MIN_ZOOM + 0.01}
            onClick={() => setZoom(stepZoom(scale, -1))}
          >
            <Minus size={14} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label={zoom === null ? 'Fit slide active' : 'Fit slide'}
            title="Fit slide"
            aria-pressed={zoom === null}
            onClick={() => setZoom(null)}
          >
            {zoom === null ? 'Fit' : `${Math.round(zoom * 100)}%`}
          </button>
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Zoom in"
            title={withShortcut('Zoom in', 'in')}
            disabled={scale >= DOC_MAX_ZOOM - 0.01}
            onClick={() => setZoom(stepZoom(scale, 1))}
          >
            <Plus size={14} strokeWidth={2} />
          </button>
          {zoom !== null && (
            <button
              type="button"
              className="doc-viewer-btn"
              aria-label="Reset zoom to fit slide"
              title="Fit slide"
              onClick={() => setZoom(null)}
            >
              <ArrowShrink size={14} strokeWidth={2} />
            </button>
          )}
        </div>
      </div>

      {error ? (
        <div className="doc-viewer-state" role="alert">
          <p>Couldn’t open this presentation.</p>
          <p>{error}</p>
        </div>
      ) : loading || !client ? (
        <DelayedLoader label="Opening presentation" className="files-editor-loader" />
      ) : !activeSlide ? (
        <div className="doc-viewer-state">
          <p>This presentation has no slides to display.</p>
        </div>
      ) : (
        <>
          <div ref={stageRef} className="doc-slide-stage">
            <div className="doc-slide-frame" style={{ position: 'relative', width: frameWidth, height: frameHeight }}>
              <canvas ref={canvasRef} />
              {paintError && <div className="doc-viewer-page-error" role="alert">{paintError}</div>}
            </div>
          </div>
          {activeSlide.notes && (
            <div className="doc-slide-notes" aria-label="Speaker notes">
              {activeSlide.notes}
            </div>
          )}
        </>
      )}
    </div>
  )
}
