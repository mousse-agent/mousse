import { configureFontCdn } from '@betteroffice/fonts'
import {
  initWasm,
  openPresentation,
  paintSlide,
  presentationImageBlob,
  type PresentationHandle
} from '@betteroffice/pptx'
import { Transfer, serveWorker } from './workerRpc'

configureFontCdn({ baseUrl: false })

const EMU_PER_PIXEL = 9525
const MAX_CANVAS_SIDE = 4096

export interface PptxSlideSummary {
  readonly width: number
  readonly height: number
  readonly hidden: boolean
  readonly notes?: string
}

export interface PptxOpenResult {
  readonly slides: readonly PptxSlideSummary[]
}

export interface PptxPaintResult {
  readonly bitmap: ImageBitmap
  readonly width: number
  readonly height: number
}

export type PptxWorkerMethods = {
  open: (input: { bytes: ArrayBuffer }) => Promise<PptxOpenResult>
  paint: (input: { index: number; scale: number; dpr: number }) => Promise<PptxPaintResult | null>
}

interface OpenedDeck {
  handle: PresentationHandle
  images: Map<string, ImageBitmap | null>
}

let opened: OpenedDeck | null = null

async function resolveSlideImage(state: OpenedDeck, partPath: string): Promise<ImageBitmap | null> {
  if (state.images.has(partPath)) return state.images.get(partPath) ?? null
  try {
    const bytes = state.handle.mediaBytes(partPath)
    if (!bytes || bytes.byteLength === 0) {
      state.images.set(partPath, null)
      return null
    }
    const blob = presentationImageBlob(bytes)
    const bitmap = await createImageBitmap(blob)
    state.images.set(partPath, bitmap)
    return bitmap
  } catch {
    state.images.set(partPath, null)
    return null
  }
}

serveWorker<PptxWorkerMethods>({
  open: async ({ bytes }) => {
    if (opened) {
      for (const bitmap of opened.images.values()) bitmap?.close()
      opened = null
    }
    await initWasm()
    const handle = openPresentation(new Uint8Array(bytes))
    const snapshot = handle.snapshot()
    opened = { handle, images: new Map() }
    const width = Math.max(160, Math.round(snapshot.widthEmu / EMU_PER_PIXEL) || 960)
    const height = Math.max(120, Math.round(snapshot.heightEmu / EMU_PER_PIXEL) || 540)
    const slides: PptxSlideSummary[] = snapshot.slides.map((slide) => ({
      width,
      height,
      hidden: Boolean(slide.hidden),
      ...(slide.notes?.trim() ? { notes: slide.notes.trim() } : {})
    }))
    return { slides }
  },
  paint: async ({ index, scale, dpr }, signal) => {
    const state = opened
    if (!state || signal.aborted) return null
    const list = state.handle.layoutSlide(index)
    if (signal.aborted) return null
    const safeDpr = Math.min(Math.max(1, dpr), 2)
    const maxFactor = MAX_CANVAS_SIDE / Math.max(1, list.width * scale, list.height * scale)
    const effectiveDpr = Math.min(safeDpr, maxFactor)
    const pixelWidth = Math.max(1, Math.round(list.width * scale * effectiveDpr))
    const pixelHeight = Math.max(1, Math.round(list.height * scale * effectiveDpr))
    const surface = new OffscreenCanvas(pixelWidth, pixelHeight)
    const ctx = surface.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, pixelWidth, pixelHeight)
    await paintSlide(ctx as unknown as CanvasRenderingContext2D, list, effectiveDpr, scale, {
      resolveImage: (assetId) => resolveSlideImage(state, assetId),
      maxShadowPixels: pixelWidth * pixelHeight * 12
    })
    if (signal.aborted) return null
    const bitmap = surface.transferToImageBitmap()
    return new Transfer({ bitmap, width: pixelWidth, height: pixelHeight }, [bitmap])
  }
})
