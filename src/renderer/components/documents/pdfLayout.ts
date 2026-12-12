/** Pure geometry, zoom stepping and visible-page windowing for paginated viewers (PDF & Word). */

export const DOC_MIN_ZOOM = 0.5
export const DOC_MAX_ZOOM = 3
export const DOC_PAGE_GAP = 14
export const DOC_PAGE_PADDING_TOP = 16
export const DOC_PAGE_PADDING_BOTTOM = 28

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3]

export interface PageBox {
  readonly index: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** Next zoom factor in the step ladder (`direction`: +1 zoom in, -1 zoom out). */
export function stepZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    return ZOOM_STEPS.find((step) => step > current + 0.01) ?? DOC_MAX_ZOOM
  }
  for (let index = ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
    if (ZOOM_STEPS[index]! < current - 0.01) return ZOOM_STEPS[index]!
  }
  return DOC_MIN_ZOOM
}

/** Target page CSS width for a viewport width and optional explicit zoom (null means fit width). */
export function pageDisplayWidth(viewportWidth: number, zoom: number | null, naturalWidth = 612, horizontalMargin = 28): number {
  const available = Math.max(160, viewportWidth - horizontalMargin)
  if (zoom === null) return Math.round(available)
  const clamped = Math.min(DOC_MAX_ZOOM, Math.max(DOC_MIN_ZOOM, zoom))
  return Math.round(Math.max(160, naturalWidth * clamped))
}

/** Stacked vertical boxes for every page given each page's aspect ratio (`height / width`) and target display width. */
export function layoutPages(
  aspectRatios: readonly number[],
  widthForPage: (index: number) => number,
  gap = DOC_PAGE_GAP,
  paddingTop = DOC_PAGE_PADDING_TOP,
  paddingBottom = DOC_PAGE_PADDING_BOTTOM
): { boxes: PageBox[]; totalHeight: number; maxWidth: number } {
  const boxes: PageBox[] = []
  let top = paddingTop
  let maxWidth = 0
  for (let index = 0; index < aspectRatios.length; index += 1) {
    const ratio = aspectRatios[index] ?? 1.294
    const width = Math.max(120, Math.round(widthForPage(index)))
    const height = Math.max(80, Math.round(width * ratio))
    boxes.push({ index, top, width, height })
    if (width > maxWidth) maxWidth = width
    top += height + gap
  }
  const totalHeight = boxes.length > 0 ? top - gap + paddingBottom : paddingTop + paddingBottom
  return { boxes, totalHeight, maxWidth }
}

/** Indices of pages intersecting `[scrollTop - overscanPx, scrollTop + viewportHeight + overscanPx]`, plus `buffer` pages each side. */
export function visiblePageIndices(
  boxes: readonly PageBox[],
  scrollTop: number,
  viewportHeight: number,
  buffer = 1
): number[] {
  if (boxes.length === 0) return []
  const viewTop = Math.max(0, scrollTop)
  const viewBottom = viewTop + Math.max(1, viewportHeight)
  let first = -1
  let last = -1
  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index]!
    const bottom = box.top + box.height
    if (bottom < viewTop) continue
    if (box.top > viewBottom) break
    if (first === -1) first = index
    last = index
  }
  if (first === -1) {
    // Scrolled past the last page or before the first.
    first = scrollTop <= 0 ? 0 : boxes.length - 1
    last = first
  }
  const start = Math.max(0, first - buffer)
  const end = Math.min(boxes.length - 1, last + buffer)
  const result: number[] = []
  for (let index = start; index <= end; index += 1) result.push(index)
  return result
}

/** 1-based page number currently closest to the viewport's upper third. */
export function currentPageNumber(boxes: readonly PageBox[], scrollTop: number, viewportHeight: number): number {
  if (boxes.length === 0) return 1
  const probe = scrollTop + Math.max(1, viewportHeight) * 0.3
  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index]!
    if (probe <= box.top + box.height + DOC_PAGE_GAP / 2) return index + 1
  }
  return boxes.length
}

/**
 * Case-insensitive non-overlapping match ranges in the original string's UTF-16 code units.
 * Maps folded indices back to original offsets so characters whose lowercase expands (e.g. `İ`) keep exact ranges.
 */
export function findMatchRanges(text: string, query: string): Array<{ start: number; end: number }> {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  let folded = ''
  const originStart: number[] = []
  const originEnd: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    const piece = text[index]!.toLowerCase()
    for (let offset = 0; offset < piece.length; offset += 1) {
      folded += piece[offset]
      originStart.push(index)
      originEnd.push(index + 1)
    }
  }
  const ranges: Array<{ start: number; end: number }> = []
  let from = 0
  while (from <= folded.length - needle.length) {
    const at = folded.indexOf(needle, from)
    if (at < 0) break
    const last = at + needle.length - 1
    ranges.push({ start: originStart[at]!, end: originEnd[last]! })
    from = at + Math.max(1, needle.length)
  }
  return ranges
}

/**
 * A PDF's zoom: a share of its actual size (1 is 100%: a page as large as printed, at 96 CSS pixels to the inch), or
 * fitted to the view's width or to its height and width (one whole page in view).
 */
export type PdfZoom = number | 'width' | 'page'

/** CSS pixels per PDF point: a PDF measures in points of 1/72 inch, CSS in pixels of 1/96 inch. */
export const PDF_CSS_UNITS = 96 / 72
export const PDF_MIN_ZOOM = 0.25
export const PDF_MAX_ZOOM = 4
const PDF_ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]

/** The next zoom of the PDF ladder from `current` (`direction`: +1 in, -1 out), within its bounds. */
export function stepPdfZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) return PDF_ZOOM_STEPS.find((step) => step > current + 0.005) ?? PDF_MAX_ZOOM
  for (let index = PDF_ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
    if (PDF_ZOOM_STEPS[index]! < current - 0.005) return PDF_ZOOM_STEPS[index]!
  }
  return PDF_MIN_ZOOM
}

/**
 * A PDF page's width in CSS pixels at `zoom`, in a view of `view` (its size without scroll bars) less `margin` across:
 * fitted to the width, fitted whole (its height too, by its own shape `ratio`, height over width), or its natural
 * width in points at the zoom's share of its actual size.
 */
export function pdfPageWidth(zoom: PdfZoom, view: { width: number; height: number }, naturalWidth: number, ratio: number, margin = 28): number {
  const across = Math.max(120, view.width - margin)
  if (zoom === 'width') return Math.round(across)
  if (zoom === 'page') {
    const down = Math.max(80, view.height - DOC_PAGE_PADDING_TOP - DOC_PAGE_GAP)
    // Down, never up: a page a pixel taller than the view would not be whole.
    return Math.floor(Math.max(80, Math.min(across, down / (ratio > 0 ? ratio : 1.294))))
  }
  const clamped = Math.min(PDF_MAX_ZOOM, Math.max(PDF_MIN_ZOOM, zoom))
  return Math.round(Math.max(60, naturalWidth * PDF_CSS_UNITS * clamped))
}

/** Where the reader is in a stack of pages: a page, how far down it (a share of its height), and where across. */
export interface PageAnchor {
  index: number
  /** Down the page, a share of its height (below 0 or past 1: in the gap above or below it). */
  down: number
  /** Across the pages, a share of their whole width. */
  across: number
}

/** The anchor at a point `y` down and `x` across the laid-out pages (`width`: their whole width). */
export function anchorAt(boxes: readonly PageBox[], y: number, x: number, width: number, gap = DOC_PAGE_GAP): PageAnchor | null {
  if (boxes.length === 0) return null
  let index = boxes.length - 1
  for (let at = 0; at < boxes.length; at += 1) {
    if (y < boxes[at]!.top + boxes[at]!.height + gap / 2) { index = at; break }
  }
  const box = boxes[index]!
  return { index, down: box.height > 0 ? (y - box.top) / box.height : 0, across: width > 0 ? x / width : 0.5 }
}

/** The point down and across the laid-out pages an anchor names, once they are laid out again. */
export function pointOf(boxes: readonly PageBox[], anchor: PageAnchor, width: number): { y: number; x: number } | null {
  const box = boxes[Math.min(anchor.index, boxes.length - 1)]
  if (!box) return null
  return { y: box.top + anchor.down * box.height, x: anchor.across * width }
}

/**
 * Where a page's left edge goes so it is centred in `width` and starts on a whole device pixel (`origin`: where the
 * pages start in the window, `pixelRatio`: device pixels per CSS pixel). A page drawn half a pixel off is blurred.
 */
export function pageLeft(width: number, pageWidth: number, origin = 0, pixelRatio = 1): number {
  const centred = Math.max(0, (width - pageWidth) / 2)
  const ratio = pixelRatio > 0 ? pixelRatio : 1
  return Math.round((origin + centred) * ratio) / ratio - origin
}
