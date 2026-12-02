import { configureFontCdn, createFontProvider } from '@betteroffice/fonts'
import { buildResidentRegionLayoutRequest, documentRenderEnv } from '@betteroffice/docx/editor'
import { createRustMeasureSource, type ResidentFontRequirement } from '@betteroffice/docx/layout'
import {
  GlyphCache,
  openPagedDisplay,
  rasterizeDisplayPageToBackBuffer,
  type DisplayPage
} from '@betteroffice/docx/layout/render'
import { createYrsSession, type YrsSession } from '@betteroffice/docx/yrs'
import { Transfer, serveWorker } from './workerRpc'

configureFontCdn({ baseUrl: false })

const MAX_CANVAS_SIDE = 4096

export interface DocxPageInfo {
  readonly width: number
  readonly height: number
}

export interface DocxOpenResult {
  readonly pages: readonly DocxPageInfo[]
}

export interface DocxPaintResult {
  readonly bitmap: ImageBitmap
  readonly width: number
  readonly height: number
}

export type DocxWorkerMethods = {
  open: (input: { bytes: ArrayBuffer }) => Promise<DocxOpenResult>
  paint: (input: { index: number; scale: number; dpr: number }) => Promise<DocxPaintResult | null>
}

interface OpenedDocx {
  session: YrsSession
  paged: ReturnType<typeof openPagedDisplay>
  glyphCache: GlyphCache
  images: Map<string, Promise<ImageBitmap | null>>
  bitmaps: Set<ImageBitmap>
}

let opened: OpenedDocx | null = null

function disposeOpened(state: OpenedDocx): void {
  for (const bitmap of state.bitmaps) bitmap.close()
  state.bitmaps.clear()
  state.images.clear()
  state.session.destroy()
}

function resolveDocxImage(state: OpenedDocx, relId: string): Promise<ImageBitmap | null> {
  const existing = state.images.get(relId)
  if (existing) return existing
  const pending = (async () => {
    try {
      const media = state.session.mediaSource(relId)
      if (!media || media.bytes.byteLength === 0) return null
      const copy = new Uint8Array(media.bytes.byteLength)
      copy.set(media.bytes)
      const blob = new Blob([copy], { type: media.mimeType || 'application/octet-stream' })
      const bitmap = await createImageBitmap(blob)
      if (opened !== state) {
        bitmap.close()
        return null
      }
      state.bitmaps.add(bitmap)
      return bitmap
    } catch {
      return null
    }
  })()
  state.images.set(relId, pending)
  return pending
}

serveWorker<DocxWorkerMethods>({
  open: async ({ bytes }) => {
    if (opened) {
      disposeOpened(opened)
      opened = null
    }
    const session = await createYrsSession()
    try {
      const { document } = session.openDocx(new Uint8Array(bytes), true, { mediaTokens: true })
      const measure = createRustMeasureSource({
        engine: {
          registerFont: (font) => session.registerFont(font),
          registerSubstituteFont: (id, family) => session.registerSubstituteFont(id, family),
          clearFonts: () => session.clearFonts()
        },
        bundled: createFontProvider()
      })
      measure.setCompat(document.package.settings?.compatibilityFlags)
      const renderEnv = documentRenderEnv(document, document.package.theme?.colorScheme)
      const request = buildResidentRegionLayoutRequest(document, 0, {
        ...renderEnv,
        mediaTokens: true
      })
      const requirements = JSON.parse(
        session.layoutFontRequirementsJson(JSON.stringify(request))
      ) as ResidentFontRequirement[]
      await measure.prepareFontRequirements(requirements).catch(() => false)
      const measurement = measure.measurementConfigForRequirements(requirements)
      session.layoutDocumentWithRegionsRetainedJson(
        JSON.stringify(measurement ? { ...request, measurement } : request)
      )
      const paged = openPagedDisplay(session, measurement?.fontChains)
      const glyphCache = new GlyphCache({
        provider: (fontId, glyphId) => session.outlineGlyphJson(fontId, glyphId)
      })

      const pages: DocxPageInfo[] = []
      for (let index = 0; index < paged.pageCount; index += 1) {
        const page: DisplayPage | undefined = paged.displayList.pages[index] ?? paged.page(index)
        pages.push({
          width: page?.width || 816,
          height: page?.height || 1056
        })
      }
      opened = { session, paged, glyphCache, images: new Map(), bitmaps: new Set() }
      return { pages }
    } catch (error) {
      session.destroy()
      throw error
    }
  },
  paint: async ({ index, scale, dpr }, signal) => {
    const state = opened
    if (!state) throw new Error('No Word document is open')
    const page = state.paged.page(index)
    if (!page || signal.aborted) return null
    const safeDpr = Math.min(Math.max(1, dpr), 2)
    const maxFactor = MAX_CANVAS_SIDE / Math.max(1, page.width * scale, page.height * scale)
    const effectiveDpr = Math.min(safeDpr, maxFactor)
    const pixelWidth = Math.max(1, Math.round(page.width * scale * effectiveDpr))
    const pixelHeight = Math.max(1, Math.round(page.height * scale * effectiveDpr))
    const surface = new OffscreenCanvas(pixelWidth, pixelHeight)
    await rasterizeDisplayPageToBackBuffer(
      surface,
      page,
      {
        glyphCache: state.glyphCache,
        resolveImage: (relId) => resolveDocxImage(state, relId)
      },
      effectiveDpr,
      scale
    )
    if (signal.aborted) return null
    const bitmap = surface.transferToImageBitmap()
    return new Transfer({ bitmap, width: pixelWidth, height: pixelHeight }, [bitmap])
  }
})
