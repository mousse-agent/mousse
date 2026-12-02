import { configureFontCdn } from '@betteroffice/fonts'
import { initWasm, openWorkbook, paintDisplayList, type SheetInfo, type WorkbookHandle } from '@betteroffice/xlsx'
import { Transfer, serveWorker } from './workerRpc'

configureFontCdn({ baseUrl: false })

const MAX_CANVAS_SIDE = 4096

export interface XlsxSheetTab {
  readonly index: number
  readonly name: string
}

export interface XlsxLayout {
  readonly activeSheet: number
  readonly contentWidth: number
  readonly contentHeight: number
  readonly initialScrollX: number
  readonly initialScrollY: number
}

export interface XlsxOpenResult {
  readonly tabs: readonly XlsxSheetTab[]
  readonly layout: XlsxLayout
}

export interface XlsxPaintResult {
  readonly bitmap: ImageBitmap
  readonly width: number
  readonly height: number
}

export type XlsxWorkerMethods = {
  open: (input: { bytes: ArrayBuffer }) => Promise<XlsxOpenResult>
  selectSheet: (input: { index: number }) => XlsxLayout
  paint: (input: {
    x: number
    y: number
    width: number
    height: number
    dpr: number
  }) => Promise<XlsxPaintResult | null>
}

interface OpenedWorkbook {
  workbook: WorkbookHandle
  info: SheetInfo
  images: Map<string, ImageBitmap | null>
}

let opened: OpenedWorkbook | null = null

function layoutFromInfo(info: SheetInfo): XlsxLayout {
  return {
    activeSheet: info.activeSheet,
    contentWidth: Math.max(400, Math.ceil(info.contentWidth || 1200)),
    contentHeight: Math.max(300, Math.ceil(info.contentHeight || 800)),
    initialScrollX: Math.max(0, info.initialScrollX || 0),
    initialScrollY: Math.max(0, info.initialScrollY || 0)
  }
}

async function preloadImages(state: OpenedWorkbook, assetIds: Iterable<string>): Promise<void> {
  for (const id of assetIds) {
    if (state.images.has(id)) continue
    try {
      const bytes = state.workbook.mediaBytes(id)
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const bitmap = await createImageBitmap(new Blob([copy]))
      state.images.set(id, bitmap)
    } catch {
      state.images.set(id, null)
    }
  }
}

serveWorker<XlsxWorkerMethods>({
  open: async ({ bytes }) => {
    if (opened) {
      for (const bitmap of opened.images.values()) bitmap?.close()
      opened = null
    }
    await initWasm()
    const workbook = openWorkbook(new Uint8Array(bytes))
    const info = workbook.sheetInfo()
    opened = { workbook, info, images: new Map() }
    const tabs: XlsxSheetTab[] = info.sheetNames.map((name, index) => ({ index, name }))
    return { tabs, layout: layoutFromInfo(info) }
  },
  selectSheet: ({ index }) => {
    if (!opened) throw new Error('No workbook is open')
    opened.workbook.setActiveSheet(index)
    opened.info = opened.workbook.sheetInfo()
    return layoutFromInfo(opened.info)
  },
  paint: async ({ x, y, width, height, dpr }, signal) => {
    const state = opened
    if (!state || signal.aborted) return null
    const cssWidth = Math.max(1, Math.floor(width))
    const cssHeight = Math.max(1, Math.floor(height))
    const safeDpr = Math.min(Math.max(1, dpr), 2, MAX_CANVAS_SIDE / Math.max(1, cssWidth, cssHeight))
    const pixelWidth = Math.max(1, Math.round(cssWidth * safeDpr))
    const pixelHeight = Math.max(1, Math.round(cssHeight * safeDpr))

    const list = state.workbook.displayList({
      x: Math.max(0, x),
      y: Math.max(0, y),
      width: cssWidth,
      height: cssHeight
    })
    if (signal.aborted) return null

    const imageIds = new Set<string>()
    for (const cmd of list.commands) {
      if (cmd.op === 'image' && typeof cmd.assetId === 'string') {
        imageIds.add(cmd.assetId)
      }
    }
    if (imageIds.size > 0) await preloadImages(state, imageIds)
    if (signal.aborted) return null

    const surface = new OffscreenCanvas(pixelWidth, pixelHeight)
    const ctx = surface.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, pixelWidth, pixelHeight)
    paintDisplayList(ctx as unknown as CanvasRenderingContext2D, list, safeDpr, { x: 0, y: 0 }, {
      resolveImage: (assetId) => state.images.get(assetId) ?? null
    })
    const bitmap = surface.transferToImageBitmap()
    return new Transfer({ bitmap, width: pixelWidth, height: pixelHeight }, [bitmap])
  }
})
