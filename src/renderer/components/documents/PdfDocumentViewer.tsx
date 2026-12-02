import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { GlobalWorkerOptions, PasswordResponses, TextLayer, getDocument, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import { ArrowShrink, ChevronDown, ChevronUp, Minus, Plus, Search, X } from '../../lib/icons'
import { routeLink } from '../../utils/chatLinks'
import { DelayedLoader } from '../ui/DelayedLoader'
import {
  DOC_MAX_ZOOM,
  DOC_MIN_ZOOM,
  DOC_PAGE_GAP,
  DOC_PAGE_PADDING_TOP,
  currentPageNumber,
  findMatchRanges,
  layoutPages,
  pageDisplayWidth,
  stepZoom,
  visiblePageIndices
} from './pdfLayout'

GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()

const MAX_PAGES = 2000
const MAX_CANVAS_SIDE = 4096
const MAX_FIND_TEXT = 4 * 1024 * 1024
const MAX_SAVED_POSITIONS = 30
const HTTP_URL = /^https?:\/\//i

interface SavedPosition {
  page: number
  scrollTop: number
  zoom: number | null
}

const savedPositions = new Map<string, SavedPosition>()

function rememberPosition(path: string, value: SavedPosition): void {
  savedPositions.delete(path)
  savedPositions.set(path, value)
  while (savedPositions.size > MAX_SAVED_POSITIONS) {
    const oldest = savedPositions.keys().next().value
    if (oldest !== undefined) savedPositions.delete(oldest)
  }
}

interface PdfLinkBox {
  left: number
  top: number
  width: number
  height: number
  url?: string
  page?: number
}

async function resolveLinkDestination(pdf: PDFDocumentProxy, dest: unknown): Promise<number | null> {
  try {
    const explicit: unknown = typeof dest === 'string' ? await pdf.getDestination(dest) : dest
    if (!Array.isArray(explicit) || explicit.length === 0) return null
    const ref = explicit[0]
    if (typeof ref === 'number' && Number.isInteger(ref)) return ref
    if (typeof ref === 'object' && ref !== null) {
      return await pdf.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0])
    }
  } catch {
    // Ignore malformed internal destinations.
  }
  return null
}

/**
 * Applies find highlights across all spans in a PDF.js text layer using one joined-text coordinate space
 * so matches split across adjacent spans highlight cleanly and match indices match the page index.
 */
function applyHighlights(container: HTMLElement, query: string, activeOffset: number | null, scrollActive: boolean): void {
  const spans = [...container.querySelectorAll<HTMLSpanElement>('span')]
  const needle = query.trim()

  const entries: Array<{ span: HTMLSpanElement; raw: string; start: number; end: number }> = []
  let joined = ''
  for (const span of spans) {
    const raw = span.dataset.rawText ?? span.textContent ?? ''
    if (span.dataset.rawText === undefined) span.dataset.rawText = raw
    const start = joined.length
    joined += raw
    entries.push({ span, raw, start, end: joined.length })
  }

  if (!needle) {
    for (const entry of entries) {
      if (entry.span.querySelector('mark')) entry.span.textContent = entry.raw
    }
    return
  }

  const ranges = findMatchRanges(joined, needle)
  let activeMark: HTMLElement | null = null

  for (const entry of entries) {
    const overlapping: Array<{ localStart: number; localEnd: number; matchIndex: number }> = []
    for (let matchIndex = 0; matchIndex < ranges.length; matchIndex += 1) {
      const range = ranges[matchIndex]!
      if (range.end <= entry.start) continue
      if (range.start >= entry.end) break
      overlapping.push({
        localStart: Math.max(0, range.start - entry.start),
        localEnd: Math.min(entry.raw.length, range.end - entry.start),
        matchIndex
      })
    }
    if (overlapping.length === 0) {
      if (entry.span.querySelector('mark')) entry.span.textContent = entry.raw
      continue
    }
    const fragment = document.createDocumentFragment()
    let cursor = 0
    for (const part of overlapping) {
      if (part.localStart > cursor) fragment.append(document.createTextNode(entry.raw.slice(cursor, part.localStart)))
      const mark = document.createElement('mark')
      const isCurrent = activeOffset === part.matchIndex
      mark.className = `doc-viewer-hit${isCurrent ? ' is-current' : ''}`
      mark.textContent = entry.raw.slice(part.localStart, part.localEnd)
      if (isCurrent && !activeMark) activeMark = mark
      fragment.append(mark)
      cursor = part.localEnd
    }
    if (cursor < entry.raw.length) fragment.append(document.createTextNode(entry.raw.slice(cursor)))
    entry.span.replaceChildren(fragment)
  }

  if (scrollActive && activeMark) {
    activeMark.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }
}

interface PdfPageProps {
  pdf: PDFDocumentProxy
  index: number
  width: number
  height: number
  top: number
  findQuery: string
  activeMatchOnPage: number | null
  activeMatchSeq: number
  onAspectRatio: (index: number, ratio: number, naturalWidth: number) => void
  onNavigatePage: (pageIndex: number) => void
}

function PdfPageView({
  pdf,
  index,
  width,
  height,
  top,
  findQuery,
  activeMatchOnPage,
  activeMatchSeq,
  onAspectRatio,
  onNavigatePage
}: PdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const [links, setLinks] = useState<PdfLinkBox[]>([])
  const [pageError, setPageError] = useState<string | null>(null)
  const [textReadyVersion, setTextReadyVersion] = useState(0)
  const lastScrolledSeqRef = useRef(-1)

  useEffect(() => {
    let cancelled = false
    let pageRef: PDFPageProxy | undefined
    let renderTask: ReturnType<PDFPageProxy['render']> | undefined
    let textLayer: TextLayer | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    setPageError(null)

    const renderPage = async () => {
      try {
        const page = await pdf.getPage(index + 1)
        if (cancelled) {
          page.cleanup()
          return
        }
        pageRef = page
        const baseViewport = page.getViewport({ scale: 1 })
        if (baseViewport.width > 0 && baseViewport.height > 0) {
          onAspectRatio(index, baseViewport.height / baseViewport.width, baseViewport.width)
        }
        const cssScale = baseViewport.width > 0 ? width / baseViewport.width : 1
        const viewport = page.getViewport({ scale: cssScale })

        const canvas = canvasRef.current
        if (canvas && !cancelled) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2)
          const pixelScale = Math.min(dpr, MAX_CANVAS_SIDE / Math.max(1, viewport.width, viewport.height))
          const pixelWidth = Math.max(1, Math.floor(viewport.width * pixelScale))
          const pixelHeight = Math.max(1, Math.floor(viewport.height * pixelScale))
          canvas.width = pixelWidth
          canvas.height = pixelHeight
          const ctx = canvas.getContext('2d', { alpha: false })
          if (ctx) {
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, pixelWidth, pixelHeight)
            const transform = pixelScale !== 1 ? [pixelScale, 0, 0, pixelScale, 0, 0] : undefined
            renderTask = page.render({ canvas, canvasContext: ctx, viewport, transform })
            await renderTask.promise
          }
        }

        if (cancelled) return

        const textHost = textLayerRef.current
        if (textHost) {
          textHost.replaceChildren()
          textHost.style.setProperty('--total-scale-factor', String(viewport.scale))
          const textContent = await page.getTextContent()
          if (cancelled) return
          textLayer = new TextLayer({ textContentSource: textContent, container: textHost, viewport })
          await textLayer.render()
          if (cancelled) return
          setTextReadyVersion((version) => version + 1)
        }

        const annotations = await page.getAnnotations()
        if (cancelled) return
        const nextLinks: PdfLinkBox[] = []
        for (const annotation of annotations) {
          if (annotation.subtype !== 'Link' || !Array.isArray(annotation.rect) || annotation.rect.length < 4) continue
          const [x1, y1, x2, y2] = annotation.rect as [number, number, number, number]
          const p1 = viewport.convertToViewportPoint(x1, y1) as [number, number]
          const p2 = viewport.convertToViewportPoint(x2, y2) as [number, number]
          const left = Math.min(p1[0], p2[0])
          const rectTop = Math.min(p1[1], p2[1])
          const rectWidth = Math.abs(p2[0] - p1[0])
          const rectHeight = Math.abs(p2[1] - p1[1])
          if (rectWidth < 1 || rectHeight < 1) continue
          if (typeof annotation.url === 'string' && HTTP_URL.test(annotation.url.trim())) {
            nextLinks.push({ left, top: rectTop, width: rectWidth, height: rectHeight, url: annotation.url.trim() })
          } else if (annotation.dest) {
            const targetPage = await resolveLinkDestination(pdf, annotation.dest)
            if (cancelled) return
            if (targetPage !== null) {
              nextLinks.push({ left, top: rectTop, width: rectWidth, height: rectHeight, page: targetPage })
            }
          }
        }
        setLinks(nextLinks)
      } catch (error) {
        if (cancelled) return
        if ((error as { name?: string })?.name === 'RenderingCancelledException') return
        setPageError(error instanceof Error ? error.message : 'Unable to render this page.')
      }
    }

    timer = setTimeout(() => void renderPage(), 16)

    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      try { renderTask?.cancel() } catch { /* ignore */ }
      try { textLayer?.cancel() } catch { /* ignore */ }
      try { pageRef?.cleanup() } catch { /* ignore */ }
    }
  }, [pdf, index, width, onAspectRatio])

  useEffect(() => {
    const textHost = textLayerRef.current
    if (!textHost || textReadyVersion === 0) return
    const shouldScroll = activeMatchOnPage !== null && lastScrolledSeqRef.current !== activeMatchSeq
    if (shouldScroll) lastScrolledSeqRef.current = activeMatchSeq
    applyHighlights(textHost, findQuery, activeMatchOnPage, shouldScroll)
  }, [findQuery, activeMatchOnPage, activeMatchSeq, textReadyVersion])

  return (
    <div
      className="doc-viewer-page"
      data-page-number={index + 1}
      style={{ top, width, height }}
    >
      <canvas ref={canvasRef} />
      <div ref={textLayerRef} className="doc-viewer-text-layer" />
      {pageError && <div className="doc-viewer-page-error" role="alert">{pageError}</div>}
      {links.length > 0 && (
        <div className="doc-viewer-links">
          {links.map((link, linkIndex) => (
            <a
              key={linkIndex}
              className="doc-viewer-link"
              style={{ left: link.left, top: link.top, width: link.width, height: link.height }}
              href={link.url ?? `#page-${(link.page ?? 0) + 1}`}
              title={link.url ?? `Go to page ${(link.page ?? 0) + 1}`}
              onClick={(event) => {
                event.preventDefault()
                if (link.url) routeLink(link.url)
                else if (link.page !== undefined) onNavigatePage(link.page)
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

interface FindMatch {
  pageIndex: number
  offsetInPage: number
}

export default function PdfDocumentViewer({ path, data, compact = false }: { path: string; data: Uint8Array; compact?: boolean }) {
  const initial = savedPositions.get(path)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [totalPages, setTotalPages] = useState(0)
  const [aspectRatios, setAspectRatios] = useState<number[]>([])
  const [naturalWidths, setNaturalWidths] = useState<number[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [passwordNeeded, setPasswordNeeded] = useState<'need' | 'wrong' | null>(null)
  const [passwordInput, setPasswordInput] = useState('')
  const [passwordAttempt, setPasswordAttempt] = useState<string | undefined>(undefined)

  const [zoom, setZoom] = useState<number | null>(initial?.zoom ?? null)
  const [viewportSize, setViewportSize] = useState({ width: 640, height: 600 })
  const [scrollTop, setScrollTop] = useState(initial?.scrollTop ?? 0)
  const [pageInput, setPageInput] = useState(String(initial?.page ?? 1))

  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [matches, setMatches] = useState<FindMatch[]>([])
  const [activeMatch, setActiveMatch] = useState(0)
  const [activeMatchSeq, setActiveMatchSeq] = useState(0)

  const viewportRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const pageTextsRef = useRef<string[] | null>(null)
  const pendingRestoreRef = useRef<SavedPosition | null>(initial ?? null)
  const zoomAnchorRef = useRef<number | null>(null)
  const scrollStateRef = useRef({ scrollTop: initial?.scrollTop ?? 0, zoom: initial?.zoom ?? null, page: initial?.page ?? 1 })

  // Load or reload the PDF document inside PDF.js's worker with local offline CMap assets.
  useEffect(() => {
    let cancelled = false
    let doc: PDFDocumentProxy | null = null
    setLoading(true)
    setError(null)
    pageTextsRef.current = null
    setMatches([])
    setActiveMatch(0)

    const cMapUrl = typeof window !== 'undefined' && window.location?.href
      ? new URL('./pdfjs/cmaps/', window.location.href).href
      : undefined

    const loadingTask = getDocument({
      data: data.slice(),
      password: passwordAttempt,
      useSystemFonts: true,
      ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {})
    })

    loadingTask.promise
      .then(async (loaded) => {
        if (cancelled) {
          await loaded.cleanup().catch(() => undefined)
          return
        }
        doc = loaded
        const count = Math.min(loaded.numPages, MAX_PAGES)
        let firstRatio = 1.294
        let firstWidth = 612
        if (count > 0) {
          try {
            const firstPage = await loaded.getPage(1)
            const vp = firstPage.getViewport({ scale: 1 })
            if (vp.width > 0 && vp.height > 0) {
              firstRatio = vp.height / vp.width
              firstWidth = vp.width
            }
            firstPage.cleanup()
          } catch {
            // Fall back to US Letter aspect ratio.
          }
        }
        if (cancelled) {
          await loaded.cleanup().catch(() => undefined)
          return
        }
        setPasswordNeeded(null)
        setPdf(loaded)
        setTotalPages(loaded.numPages)
        setPageCount(count)
        setAspectRatios(Array.from({ length: count }, () => firstRatio))
        setNaturalWidths(Array.from({ length: count }, () => firstWidth))
        setLoading(false)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        const err = cause as { name?: string; code?: number; message?: string }
        if (err?.name === 'PasswordException') {
          setPasswordNeeded(err.code === PasswordResponses.INCORRECT_PASSWORD ? 'wrong' : 'need')
          setLoading(false)
          return
        }
        setError(err?.message || 'Unable to read this PDF.')
        setLoading(false)
      })

    return () => {
      cancelled = true
      setPdf(null)
      if (doc) void doc.cleanup().catch(() => undefined)
      void loadingTask.destroy().catch(() => undefined)
    }
  }, [data, passwordAttempt])

  // Observe viewport size.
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
  }, [pdf])

  const horizontalMargin = compact ? 20 : 28
  const layout = useMemo(
    () =>
      layoutPages(
        aspectRatios,
        (index) => pageDisplayWidth(viewportSize.width, zoom, naturalWidths[index] ?? 612, horizontalMargin),
        DOC_PAGE_GAP,
        DOC_PAGE_PADDING_TOP
      ),
    [aspectRatios, viewportSize.width, zoom, naturalWidths, horizontalMargin]
  )

  const visibleIndices = useMemo(
    () => visiblePageIndices(layout.boxes, scrollTop, viewportSize.height, 1),
    [layout.boxes, scrollTop, viewportSize.height]
  )

  const currentPage = useMemo(
    () => currentPageNumber(layout.boxes, scrollTop, viewportSize.height),
    [layout.boxes, scrollTop, viewportSize.height]
  )

  useEffect(() => {
    setPageInput(String(currentPage))
    scrollStateRef.current = { scrollTop, zoom, page: currentPage }
  }, [currentPage, scrollTop, zoom])

  // Persist scroll/page/zoom across reloads and tab switches.
  useEffect(() => () => {
    rememberPosition(path, scrollStateRef.current)
  }, [path])

  useLayoutEffect(() => {
    const pending = pendingRestoreRef.current
    const node = viewportRef.current
    if (!pending || !node || layout.boxes.length === 0) return
    pendingRestoreRef.current = null
    const targetScroll = Math.min(pending.scrollTop, Math.max(0, layout.totalHeight - viewportSize.height))
    node.scrollTop = targetScroll
    setScrollTop(node.scrollTop)
  }, [layout.boxes.length, layout.totalHeight, viewportSize.height])

  const changeZoom = useCallback((next: number | null) => {
    const node = viewportRef.current
    zoomAnchorRef.current = node && layout.totalHeight > 0 ? node.scrollTop / layout.totalHeight : null
    setZoom(next)
  }, [layout.totalHeight])

  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current
    const node = viewportRef.current
    if (anchor === null || !node || layout.totalHeight <= 0) return
    zoomAnchorRef.current = null
    node.scrollTop = Math.round(anchor * layout.totalHeight)
    setScrollTop(node.scrollTop)
  }, [layout.totalHeight])

  const handleAspectRatio = useCallback((index: number, ratio: number, naturalWidth: number) => {
    setAspectRatios((prev) => {
      if (Math.abs((prev[index] ?? 0) - ratio) < 0.002) return prev
      const next = [...prev]
      next[index] = ratio
      return next
    })
    setNaturalWidths((prev) => {
      if (Math.abs((prev[index] ?? 0) - naturalWidth) < 1) return prev
      const next = [...prev]
      next[index] = naturalWidth
      return next
    })
  }, [])

  const scrollToPage = useCallback((pageIndex: number) => {
    const node = viewportRef.current
    const clamped = Math.max(0, Math.min(layout.boxes.length - 1, pageIndex))
    const box = layout.boxes[clamped]
    if (!node || !box) return
    const nextTop = Math.max(0, box.top - DOC_PAGE_PADDING_TOP)
    node.scrollTop = nextTop
    setScrollTop(node.scrollTop)
  }, [layout.boxes])

  const scrollToPageRef = useRef(scrollToPage)
  scrollToPageRef.current = scrollToPage

  // Lazy text indexing for find-in-document; decoupled from layout/zoom changes so active match stays put.
  useEffect(() => {
    const query = findQuery.trim()
    if (!findOpen || !query || !pdf) {
      setMatches([])
      setActiveMatch(0)
      return
    }
    let cancelled = false
    const run = async () => {
      if (!pageTextsRef.current) {
        const texts: string[] = []
        let totalChars = 0
        for (let index = 0; index < pageCount; index += 1) {
          if (cancelled) return
          if (totalChars >= MAX_FIND_TEXT) {
            texts.push('')
            continue
          }
          try {
            const page = await pdf.getPage(index + 1)
            const content = await page.getTextContent()
            const joined = content.items.map((item) => ('str' in item ? item.str : '')).join('')
            totalChars += joined.length
            texts.push(joined)
            page.cleanup()
          } catch {
            texts.push('')
          }
        }
        if (cancelled) return
        pageTextsRef.current = texts
      }
      const nextMatches: FindMatch[] = []
      pageTextsRef.current.forEach((text, pageIndex) => {
        const ranges = findMatchRanges(text, query)
        for (let offset = 0; offset < ranges.length; offset += 1) {
          nextMatches.push({ pageIndex, offsetInPage: offset })
        }
      })
      if (cancelled) return
      setMatches(nextMatches)
      setActiveMatch(0)
      setActiveMatchSeq((seq) => seq + 1)
      if (nextMatches.length > 0) scrollToPageRef.current(nextMatches[0]!.pageIndex)
    }
    void run()
    return () => { cancelled = true }
  }, [findOpen, findQuery, pdf, pageCount])

  const stepMatch = (delta: 1 | -1) => {
    if (matches.length === 0) return
    const next = (activeMatch + delta + matches.length) % matches.length
    const target = matches[next]!
    setActiveMatch(next)
    setActiveMatchSeq((seq) => seq + 1)
    if (!visibleIndices.includes(target.pageIndex)) {
      scrollToPage(target.pageIndex)
    }
  }

  const effectiveZoom = useMemo(() => {
    if (zoom !== null) return zoom
    const firstNatural = naturalWidths[0] ?? 612
    const rendered = pageDisplayWidth(viewportSize.width, null, firstNatural, horizontalMargin)
    return firstNatural > 0 ? rendered / firstNatural : 1
  }, [zoom, naturalWidths, viewportSize.width, horizontalMargin])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const command = event.ctrlKey || event.metaKey
    if (command && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      event.stopPropagation()
      setFindOpen(true)
      requestAnimationFrame(() => findInputRef.current?.focus())
      return
    }
    if (event.key === 'Escape' && findOpen) {
      event.preventDefault()
      event.stopPropagation()
      setFindOpen(false)
      setFindQuery('')
    }
  }

  const submitPassword = (event: FormEvent) => {
    event.preventDefault()
    setPasswordAttempt(passwordInput)
  }

  const submitPageJump = (event: FormEvent) => {
    event.preventDefault()
    const parsed = Number.parseInt(pageInput, 10)
    if (Number.isFinite(parsed)) scrollToPage(parsed - 1)
  }

  const activeMatchEntry = matches[activeMatch]
  const truncated = totalPages > MAX_PAGES

  return (
    <div className={`doc-viewer${compact ? ' is-compact' : ''}`} data-doc-kind="pdf" tabIndex={-1} onKeyDown={handleKeyDown}>
      <div className="doc-viewer-bar" role="toolbar" aria-label="PDF controls">
        <form className="doc-viewer-group" onSubmit={submitPageJump}>
          <input
            className="doc-viewer-page-input"
            aria-label="Current page"
            value={pageInput}
            onChange={(event) => setPageInput(event.target.value)}
            onBlur={() => setPageInput(String(currentPage))}
            disabled={pageCount === 0}
          />
          <span className="doc-viewer-meta">/ {totalPages || '–'}</span>
          {truncated && (
            <span className="doc-viewer-note" title={`Preview limited to the first ${MAX_PAGES.toLocaleString()} of ${totalPages.toLocaleString()} pages. Open the original file to read the rest.`}>
              (first {MAX_PAGES.toLocaleString()} shown)
            </span>
          )}
        </form>

        <div className="doc-viewer-group">
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={effectiveZoom <= DOC_MIN_ZOOM + 0.01}
            onClick={() => changeZoom(stepZoom(effectiveZoom, -1))}
          >
            <Minus size={14} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label={zoom === null ? 'Fit width active' : 'Fit width'}
            title="Fit width"
            aria-pressed={zoom === null}
            onClick={() => changeZoom(null)}
          >
            {zoom === null ? 'Fit' : `${Math.round(zoom * 100)}%`}
          </button>
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={effectiveZoom >= DOC_MAX_ZOOM - 0.01}
            onClick={() => changeZoom(stepZoom(effectiveZoom, 1))}
          >
            <Plus size={14} strokeWidth={2} />
          </button>
          {zoom !== null && (
            <button
              type="button"
              className="doc-viewer-btn"
              aria-label="Reset zoom to fit width"
              title="Fit width"
              onClick={() => changeZoom(null)}
            >
              <ArrowShrink size={14} strokeWidth={2} />
            </button>
          )}
        </div>

        <div className="doc-viewer-spacer" />

        {findOpen ? (
          <div className="doc-viewer-find">
            <input
              ref={findInputRef}
              className="doc-viewer-find-input"
              placeholder="Find in PDF"
              aria-label="Find in PDF"
              value={findQuery}
              onChange={(event) => setFindQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  stepMatch(event.shiftKey ? -1 : 1)
                }
              }}
            />
            {findQuery.trim() !== '' && (
              <span className="doc-viewer-find-count">
                {matches.length > 0 ? `${activeMatch + 1}/${matches.length}` : '0'}
              </span>
            )}
            <button type="button" className="doc-viewer-btn" aria-label="Previous match" title="Previous match" disabled={matches.length === 0} onClick={() => stepMatch(-1)}>
              <ChevronUp size={13} strokeWidth={2} />
            </button>
            <button type="button" className="doc-viewer-btn" aria-label="Next match" title="Next match" disabled={matches.length === 0} onClick={() => stepMatch(1)}>
              <ChevronDown size={13} strokeWidth={2} />
            </button>
            <button type="button" className="doc-viewer-btn" aria-label="Close find" title="Close find" onClick={() => { setFindOpen(false); setFindQuery('') }}>
              <X size={13} strokeWidth={2} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="doc-viewer-btn"
            aria-label="Find in PDF"
            title="Find in PDF (Ctrl+F)"
            disabled={!pdf}
            onClick={() => {
              setFindOpen(true)
              requestAnimationFrame(() => findInputRef.current?.focus())
            }}
          >
            <Search size={14} strokeWidth={2} />
          </button>
        )}
      </div>

      {passwordNeeded ? (
        <div className="doc-viewer-state">
          <p>This PDF is password protected.</p>
          <form className="doc-viewer-password" onSubmit={submitPassword}>
            <input
              type="password"
              value={passwordInput}
              onChange={(event) => setPasswordInput(event.target.value)}
              placeholder="Password"
              aria-label="PDF password"
              autoFocus
            />
            {passwordNeeded === 'wrong' && <span className="doc-viewer-password-error">Incorrect password.</span>}
            <button type="submit" className="settings-btn">Unlock</button>
          </form>
        </div>
      ) : error ? (
        <div className="doc-viewer-state" role="alert">
          <p>Couldn’t open this PDF.</p>
          <p>{error}</p>
        </div>
      ) : loading || !pdf ? (
        <DelayedLoader label="Opening PDF" className="files-editor-loader" />
      ) : (
        <div
          ref={viewportRef}
          className="doc-viewer-viewport"
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        >
          <div className="doc-viewer-pages" style={{ height: layout.totalHeight, minWidth: layout.maxWidth + horizontalMargin }}>
            {visibleIndices.map((pageIndex) => {
              const box = layout.boxes[pageIndex]!
              return (
                <PdfPageView
                  key={pageIndex}
                  pdf={pdf}
                  index={pageIndex}
                  width={box.width}
                  height={box.height}
                  top={box.top}
                  findQuery={findOpen ? findQuery : ''}
                  activeMatchOnPage={activeMatchEntry?.pageIndex === pageIndex ? activeMatchEntry.offsetInPage : null}
                  activeMatchSeq={activeMatchSeq}
                  onAspectRatio={handleAspectRatio}
                  onNavigatePage={scrollToPage}
                />
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
