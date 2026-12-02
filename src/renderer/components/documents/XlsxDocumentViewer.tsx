import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DelayedLoader } from '../ui/DelayedLoader'
import { createWorkerClient, type WorkerClient } from './workerRpc'
import type { XlsxLayout, XlsxSheetTab, XlsxWorkerMethods } from './xlsx.worker'

const OPEN_TIMEOUT_MS = 30_000

export default function XlsxDocumentViewer({ data, compact = false }: { path: string; data: Uint8Array; compact?: boolean }) {
  const [client, setClient] = useState<WorkerClient<XlsxWorkerMethods> | null>(null)
  const [tabs, setTabs] = useState<readonly XlsxSheetTab[]>([])
  const [layout, setLayout] = useState<XlsxLayout | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [sheetNotice, setSheetNotice] = useState<string | null>(null)
  const [viewportSize, setViewportSize] = useState({ width: 640, height: 500 })
  const [scroll, setScroll] = useState({ x: 0, y: 0 })

  const viewportRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const clientRef = useRef<WorkerClient<XlsxWorkerMethods> | null>(null)
  const pendingScrollRef = useRef<{ x: number; y: number } | null>(null)
  const paintAbortRef = useRef<AbortController | null>(null)
  const rafRef = useRef<number>(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setSheetNotice(null)
    setTabs([])
    setLayout(null)

    const worker = new Worker(new URL('./xlsx.worker.ts', import.meta.url), { type: 'module' })
    const rpc = createWorkerClient<XlsxWorkerMethods>(worker)
    clientRef.current = rpc
    setClient(rpc)

    const timeout = setTimeout(() => {
      if (cancelled) return
      cancelled = true
      if (clientRef.current === rpc) clientRef.current = null
      rpc.dispose()
      setClient(null)
      setError('This spreadsheet took too long to preview.')
      setLoading(false)
    }, OPEN_TIMEOUT_MS)

    const copy = new Uint8Array(data.byteLength)
    copy.set(data)
    void rpc
      .call('open', { bytes: copy.buffer }, { transfer: [copy.buffer] })
      .then((result) => {
        clearTimeout(timeout)
        if (cancelled) return
        setTabs(result.tabs)
        const initialScroll = { x: result.layout.initialScrollX, y: result.layout.initialScrollY }
        pendingScrollRef.current = initialScroll
        setLayout(result.layout)
        setScroll(initialScroll)
        setLoading(false)
      })
      .catch((cause: unknown) => {
        clearTimeout(timeout)
        if (cancelled) return
        setError(cause instanceof Error ? cause.message : 'Unable to open this spreadsheet.')
        setLoading(false)
      })

    return () => {
      cancelled = true
      clearTimeout(timeout)
      paintAbortRef.current?.abort()
      cancelAnimationFrame(rafRef.current)
      if (clientRef.current === rpc) clientRef.current = null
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
            : { width: Math.floor(rect.width), height: Math.floor(rect.height) }
        )
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [layout])

  const paintViewport = useCallback(
    (x: number, y: number, width: number, height: number) => {
      if (!client || !layout || width < 1 || height < 1) return
      paintAbortRef.current?.abort()
      const controller = new AbortController()
      paintAbortRef.current = controller
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      void client
        .call('paint', { x, y, width, height, dpr }, { signal: controller.signal })
        .then((painted) => {
          if (!painted) return
          const canvas = canvasRef.current
          if (controller.signal.aborted || !canvas) {
            painted.bitmap.close()
            return
          }
          canvas.width = painted.width
          canvas.height = painted.height
          canvas.style.width = `${width}px`
          canvas.style.height = `${height}px`
          const ctx = canvas.getContext('2d')
          if (ctx) {
            ctx.clearRect(0, 0, painted.width, painted.height)
            ctx.drawImage(painted.bitmap, 0, 0)
          }
          painted.bitmap.close()
          setSheetNotice(null)
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted || clientRef.current !== client) return
          if ((cause as { name?: string })?.name === 'AbortError') return
          setSheetNotice(cause instanceof Error ? cause.message : 'Unable to render this sheet.')
        })
    },
    [client, layout]
  )

  useEffect(() => {
    cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => {
      paintViewport(scroll.x, scroll.y, viewportSize.width, viewportSize.height)
    })
    return () => cancelAnimationFrame(rafRef.current)
  }, [paintViewport, scroll.x, scroll.y, viewportSize.width, viewportSize.height])

  useLayoutEffect(() => {
    const node = viewportRef.current
    const pending = pendingScrollRef.current
    if (!node || !pending || !layout) return
    pendingScrollRef.current = null
    node.scrollLeft = pending.x
    node.scrollTop = pending.y
    setScroll({ x: node.scrollLeft, y: node.scrollTop })
  }, [layout])

  const selectSheet = async (index: number) => {
    const activeClient = client
    if (!activeClient || layout?.activeSheet === index) return
    setSheetNotice(null)
    try {
      const next = await activeClient.call('selectSheet', { index })
      if (clientRef.current !== activeClient) return
      const nextScroll = { x: next.initialScrollX, y: next.initialScrollY }
      pendingScrollRef.current = nextScroll
      setLayout(next)
      setScroll(nextScroll)
    } catch (cause) {
      if (clientRef.current !== activeClient) return
      if ((cause as { name?: string })?.name === 'AbortError') return
      setSheetNotice(cause instanceof Error ? cause.message : 'Unable to switch sheets.')
    }
  }

  return (
    <div className={`doc-viewer${compact ? ' is-compact' : ''}`} data-doc-kind="xlsx">
      {error ? (
        <div className="doc-viewer-state" role="alert">
          <p>Couldn’t open this spreadsheet.</p>
          <p>{error}</p>
        </div>
      ) : loading || !layout ? (
        <DelayedLoader label="Opening spreadsheet" className="files-editor-loader" />
      ) : (
        <>
          <div
            ref={viewportRef}
            className="doc-sheet-viewport"
            onScroll={(event) => {
              const target = event.currentTarget
              setScroll({ x: target.scrollLeft, y: target.scrollTop })
            }}
          >
            <div
              className="doc-sheet-spacer"
              style={{
                width: Math.max(layout.contentWidth, viewportSize.width),
                height: Math.max(layout.contentHeight, viewportSize.height)
              }}
            >
              <canvas ref={canvasRef} className="doc-sheet-canvas" />
            </div>
          </div>

          {sheetNotice && (
            <div className="doc-sheet-notice" role="alert">
              {sheetNotice}
            </div>
          )}

          {tabs.length > 0 && (
            <div className="doc-sheet-tabs" role="tablist" aria-label="Sheets">
              {tabs.map((tab) => (
                <button
                  key={tab.index}
                  type="button"
                  role="tab"
                  className="doc-sheet-tab"
                  aria-selected={layout.activeSheet === tab.index}
                  onClick={() => void selectSheet(tab.index)}
                >
                  {tab.name}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
