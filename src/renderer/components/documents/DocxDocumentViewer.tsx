import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowShrink, Minus, Plus } from '../../lib/icons'
import { DelayedLoader } from '../ui/DelayedLoader'
import { useViewerZoom } from '../fileViewer/FileViewRegion'
import { withShortcut } from '../fileViewer/viewerKeys'
import {
  DOC_MAX_ZOOM,
  DOC_MIN_ZOOM,
  DOC_PAGE_GAP,
  DOC_PAGE_PADDING_TOP,
  currentPageNumber,
  layoutPages,
  pageDisplayWidth,
  stepZoom,
  visiblePageIndices
} from './pdfLayout'
import { createWorkerClient, type WorkerClient } from './workerRpc'
import type { DocxPageInfo, DocxWorkerMethods } from './docx.worker'

const OPEN_TIMEOUT_MS = 30_000

function DocxPageCanvas({
  client,
  index,
  naturalWidth,
  width,
  height,
  top
}: {
  client: WorkerClient<DocxWorkerMethods>
  index: number
  naturalWidth: number
  width: number
  height: number
  top: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [paintError, setPaintError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const scale = naturalWidth > 0 ? width / naturalWidth : 1
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    setPaintError(null)
    const timer = setTimeout(() => {
      void client
        .call('paint', { index, scale, dpr }, { signal: controller.signal })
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
          setPaintError(cause instanceof Error ? cause.message : 'Unable to render this page.')
        })
    }, 16)

    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [client, index, naturalWidth, width])

  return (
    <div className="doc-viewer-page" data-page-number={index + 1} style={{ top, width, height }}>
      <canvas ref={canvasRef} />
      {paintError && <div className="doc-viewer-page-error" role="alert">{paintError}</div>}
    </div>
  )
}

export default function DocxDocumentViewer({ data, compact = false }: { path: string; data: Uint8Array; compact?: boolean }) {
  const [client, setClient] = useState<WorkerClient<DocxWorkerMethods> | null>(null)
  const [pages, setPages] = useState<readonly DocxPageInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [zoom, setZoom] = useState<number | null>(null)
  const [viewportSize, setViewportSize] = useState({ width: 640, height: 600 })
  const [scrollTop, setScrollTop] = useState(0)
  const viewportRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setPages([])
    setScrollTop(0)
    if (viewportRef.current) viewportRef.current.scrollTop = 0
    const worker = new Worker(new URL('./docx.worker.ts', import.meta.url), { type: 'module' })
    const rpc = createWorkerClient<DocxWorkerMethods>(worker)
    setClient(rpc)

    const timeout = setTimeout(() => {
      if (cancelled) return
      cancelled = true
      rpc.dispose()
      setClient(null)
      setError('This document took too long to preview.')
      setLoading(false)
    }, OPEN_TIMEOUT_MS)

    const copy = new Uint8Array(data.byteLength)
    copy.set(data)
    void rpc
      .call('open', { bytes: copy.buffer }, { transfer: [copy.buffer] })
      .then((result) => {
        clearTimeout(timeout)
        if (cancelled) return
        setPages(result.pages)
        setLoading(false)
      })
      .catch((cause: unknown) => {
        clearTimeout(timeout)
        if (cancelled) return
        setError(cause instanceof Error ? cause.message : 'Unable to open this Word document.')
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
    const node = viewportRef.current
    if (!node) return
    const measure = () => {
      const rect = node.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setViewportSize((prev) =>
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
  }, [pages.length])

  const horizontalMargin = compact ? 20 : 28
  const aspectRatios = useMemo(
    () => pages.map((page) => (page.width > 0 ? page.height / page.width : 1.294)),
    [pages]
  )
  const layout = useMemo(
    () =>
      layoutPages(
        aspectRatios,
        (index) => pageDisplayWidth(viewportSize.width, zoom, pages[index]?.width ?? 816, horizontalMargin),
        DOC_PAGE_GAP,
        DOC_PAGE_PADDING_TOP
      ),
    [aspectRatios, viewportSize.width, zoom, pages, horizontalMargin]
  )
  const visibleIndices = useMemo(
    () => visiblePageIndices(layout.boxes, scrollTop, viewportSize.height, 1),
    [layout.boxes, scrollTop, viewportSize.height]
  )
  const currentPage = useMemo(
    () => currentPageNumber(layout.boxes, scrollTop, viewportSize.height),
    [layout.boxes, scrollTop, viewportSize.height]
  )
  const effectiveZoom = useMemo(() => {
    if (zoom !== null) return zoom
    const natural = pages[0]?.width ?? 816
    const rendered = pageDisplayWidth(viewportSize.width, null, natural, horizontalMargin)
    return natural > 0 ? rendered / natural : 1
  }, [zoom, pages, viewportSize.width, horizontalMargin])

  // Control (Command) with + and -, the wheel or a pinch zoom the document; with 0 it fits the width again.
  const rootRef = useRef<HTMLDivElement>(null)
  // Within the bar's bounds: a page fitted below the smallest zoom is not enlarged by zooming out.
  useViewerZoom(rootRef, pages.length ? { zoom: (how) => {
    if (how === 'reset') setZoom(null)
    else if (how === 'in' ? effectiveZoom < DOC_MAX_ZOOM - 0.01 : effectiveZoom > DOC_MIN_ZOOM + 0.01) setZoom(stepZoom(effectiveZoom, how === 'in' ? 1 : -1))
  } } : null)

  return (
    <div ref={rootRef} className={`doc-viewer${compact ? ' is-compact' : ''}`} data-doc-kind="docx" tabIndex={-1}>
      <div className="doc-viewer-bar" role="toolbar" aria-label="Word document controls">
        <span className="doc-viewer-meta">
          {pages.length > 0 ? `Page ${currentPage} / ${pages.length}` : 'Document'}
        </span>
        <div className="doc-viewer-spacer" />
        <div className="doc-viewer-group">
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Zoom out"
            title={withShortcut('Zoom out', 'out')}
            disabled={effectiveZoom <= DOC_MIN_ZOOM + 0.01}
            onClick={() => setZoom(stepZoom(effectiveZoom, -1))}
          >
            <Minus size={14} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label={zoom === null ? 'Fit width active' : 'Fit width'}
            title="Fit width"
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
            disabled={effectiveZoom >= DOC_MAX_ZOOM - 0.01}
            onClick={() => setZoom(stepZoom(effectiveZoom, 1))}
          >
            <Plus size={14} strokeWidth={2} />
          </button>
          {zoom !== null && (
            <button
              type="button"
              className="doc-viewer-btn"
              aria-label="Reset zoom to fit width"
              title="Fit width"
              onClick={() => setZoom(null)}
            >
              <ArrowShrink size={14} strokeWidth={2} />
            </button>
          )}
        </div>
      </div>

      {error ? (
        <div className="doc-viewer-state" role="alert">
          <p>Couldn’t open this Word document.</p>
          <p>{error}</p>
        </div>
      ) : loading || !client ? (
        <DelayedLoader label="Opening document" className="files-editor-loader" />
      ) : pages.length === 0 ? (
        <div className="doc-viewer-state">
          <p>This document has no pages to display.</p>
        </div>
      ) : (
        <div
          ref={viewportRef}
          className="doc-viewer-viewport"
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          <div className="doc-viewer-pages" style={{ height: layout.totalHeight, minWidth: layout.maxWidth + horizontalMargin }}>
            {visibleIndices.map((pageIndex) => {
              const box = layout.boxes[pageIndex]!
              const page = pages[pageIndex]!
              return (
                <DocxPageCanvas
                  key={pageIndex}
                  client={client}
                  index={pageIndex}
                  naturalWidth={page.width}
                  width={box.width}
                  height={box.height}
                  top={box.top}
                />
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
