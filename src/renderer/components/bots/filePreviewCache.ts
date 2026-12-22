import type { LocalFilePreview } from '../../../shared/filePreview'
import { fileLocation } from '../../utils/filesBrowse'

/**
 * Drawn previews of a bot chat's files: a PDF's first page and a video's first frame, each drawn once (about 320px
 * wide, twice that on a sharp screen) and kept for the window and in the bot's files folder (`localFiles.readPreview`),
 * by the file's path, size and write time. A chat scrolled or opened again shows them without reading the file. At
 * most two are drawn at a time; the rest wait their turn.
 */

export type DrawnPreview = { url: string; pages?: number; width: number; height: number }
export type FileStamp = { size: number; mtimeMs: number }

/** How many previews the window keeps drawn. */
const KEPT = 120
/** How many are drawn at a time. */
export const DRAWING_AT_ONCE = 2
/** The width a preview is drawn at, in CSS pixels. */
export const PREVIEW_WIDTH = 320

const kept = new Map<string, DrawnPreview>()
const pending = new Map<string, Promise<DrawnPreview>>()
let drawing = 0
const waiting: Array<() => void> = []
let drawnCount = 0

const keyOf = (kind: string, path: string, stamp: FileStamp) => `${kind}\n${path}\n${stamp.size}\n${stamp.mtimeMs}`

/** The preview already drawn for this file as it is, if any. */
export function keptPreview(kind: 'pdf' | 'video', path: string, stamp: FileStamp | undefined): DrawnPreview | undefined {
  return stamp ? kept.get(keyOf(kind, path, stamp)) : undefined
}

function keep(key: string, preview: DrawnPreview): DrawnPreview {
  kept.delete(key)
  kept.set(key, preview)
  while (kept.size > KEPT) {
    const [oldest, value] = kept.entries().next().value as [string, DrawnPreview]
    kept.delete(oldest)
    URL.revokeObjectURL(value.url)
  }
  return preview
}

/** Waits for one of the drawing turns; the returned call gives it back. */
async function turn(): Promise<() => void> {
  if (drawing >= DRAWING_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve))
  drawing += 1
  let given = false
  return () => {
    if (given) return
    given = true
    drawing -= 1
    waiting.shift()?.()
  }
}

const asUrl = (preview: LocalFilePreview): DrawnPreview => ({
  url: URL.createObjectURL(new Blob([preview.data.slice().buffer as ArrayBuffer], { type: preview.mimeType })),
  ...(preview.pages ? { pages: preview.pages } : {}),
  width: preview.width,
  height: preview.height
})

/**
 * The preview of the file at `path` as it is now (`stamp`): kept here, kept in the bot's files folder (`folder`), or
 * drawn by `draw` in its turn and then kept in both.
 */
export function filePreview(kind: 'pdf' | 'video', path: string, stamp: FileStamp, folder: string | null | undefined, draw: () => Promise<LocalFilePreview>): Promise<DrawnPreview> {
  const key = keyOf(kind, path, stamp)
  const known = kept.get(key)
  if (known) return Promise.resolve(known)
  const running = pending.get(key)
  if (running) return running
  const work = (async () => {
    const files = window.mousse.localFiles
    if (folder && files.readPreview) {
      const expected = { size: stamp.size, mtimeMs: stamp.mtimeMs }
      const stored = await files.readPreview(folder, path, expected).catch(() => null)
      if (stored) return keep(key, asUrl(stored))
    }
    const done = await turn()
    let drawn: LocalFilePreview
    try {
      drawn = await draw()
      drawnCount += 1
    } finally {
      done()
    }
    // Kept for the file as it was when its size and write time were read: one changed since is not kept under them.
    if (folder && files.writePreview) void files.writePreview(folder, path, drawn, { size: stamp.size, mtimeMs: stamp.mtimeMs }).catch(() => undefined)
    return keep(key, asUrl(drawn))
  })()
  pending.set(key, work)
  void work.then(() => pending.delete(key), () => pending.delete(key))
  return work
}

/** A canvas as JPEG bytes. */
async function jpegOf(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.82))
  if (!blob) throw new Error("This preview can't be drawn.")
  return new Uint8Array(await blob.arrayBuffer())
}

/** The scale a preview is drawn at: 320 CSS pixels wide, on a sharp screen up to twice that. */
const drawnWidth = () => Math.round(PREVIEW_WIDTH * Math.min(2, Math.max(1, window.devicePixelRatio || 1)))

/** A PDF's first page and its page count, read from the file. */
export async function drawPdfPreview(path: string): Promise<LocalFilePreview> {
  const at = fileLocation(path)
  const asset = await window.mousse.fs.readAsset(at.path, undefined, null, at.root)
  return drawPdfData(asset.data instanceof Uint8Array ? asset.data : Uint8Array.from(asset.data))
}

/** A PDF's first page and its page count, from its bytes. */
export async function drawPdfData(data: Uint8Array): Promise<LocalFilePreview> {
  const pdfjs = await import('pdfjs-dist')
  if (!pdfjs.GlobalWorkerOptions.workerSrc) pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()
  // The packaged character maps, as the Files pane's viewer reads them: without them some fonts (Japanese, Chinese)
  // draw as the wrong letters, and that page would be kept.
  const cMapUrl = window.location?.href ? new URL('./pdfjs/cmaps/', window.location.href).href : undefined
  const task = pdfjs.getDocument({ data: data.slice(), useSystemFonts: true, ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}) })
  try {
    // A PDF that can't be opened (damaged, or locked by a password) still lets its worker go below.
    const pdf = await task.promise
    const page = await pdf.getPage(1)
    const plain = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: drawnWidth() / plain.width })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(viewport.width))
    canvas.height = Math.max(1, Math.min(4096, Math.round(viewport.height)))
    const context = canvas.getContext('2d')
    if (!context) throw new Error("This preview can't be drawn.")
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvasContext: context, viewport, canvas } as Parameters<typeof page.render>[0]).promise
    return { pages: pdf.numPages, width: canvas.width, height: canvas.height, mimeType: 'image/jpeg', data: await jpegOf(canvas) }
  } finally {
    await task.destroy().catch(() => undefined)
  }
}

/** The longest a video's first frame is waited for. */
const FRAME_WAIT_MS = 15_000

/** How often, and how far apart, an empty first draw of a video frame is tried again (about two seconds in all). */
const FRAME_TRIES = 20
const FRAME_RETRY_MS = 100

/** Whether nothing was drawn: a few spread-out pixels are all fully transparent (a frame always has alpha). */
function drawnEmpty(context: CanvasRenderingContext2D, width: number, height: number): boolean {
  const points: Array<[number, number]> = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]
  return points.every(([x, y]) => context.getImageData(Math.floor(width * x), Math.floor(height * y), 1, 1).data[3] === 0)
}

/** A video's opening frame (half a second in at most), from a thumbnail stream of the file that is let go once drawn. */
export async function drawVideoPreview(path: string): Promise<LocalFilePreview> {
  const fs = window.mousse.fs
  const at = fileLocation(path)
  const media = await fs.openMediaUrl(at.path, undefined, null, at.root, false, true)
  const video = document.createElement('video')
  try {
    // Read back from a canvas: the stream allows it (`Access-Control-Allow-Origin`), as it must be asked for.
    video.crossOrigin = 'anonymous'
    video.muted = true
    video.preload = 'auto'
    video.playsInline = true
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("This video's first frame didn't load.")), FRAME_WAIT_MS)
      video.onloadeddata = () => { window.clearTimeout(timer); resolve() }
      video.onerror = () => { window.clearTimeout(timer); reject(new Error("This video can't be played here.")) }
      video.src = media.url
    })
    // A frame is only sure to be painted once a seek lands: drawn on `loadeddata` alone it can come out black.
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("This video's first frame didn't load.")), FRAME_WAIT_MS)
      video.onseeked = () => { window.clearTimeout(timer); resolve() }
      video.currentTime = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(0.5, video.duration / 10) : 0.001
    })
    if (!video.videoWidth || !video.videoHeight) throw new Error('This video has no picture.')
    const scale = Math.min(1, drawnWidth() / video.videoWidth)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error("This preview can't be drawn.")
    // The decoded frame can reach the element a little after `seeked`; until then it draws as nothing (fully
    // transparent), so draw again for a short while rather than keep an empty poster.
    for (let tries = 0; ; tries += 1) {
      context.drawImage(video, 0, 0, canvas.width, canvas.height)
      if (!drawnEmpty(context, canvas.width, canvas.height) || tries >= FRAME_TRIES) break
      await new Promise((resolve) => window.setTimeout(resolve, FRAME_RETRY_MS))
    }
    if (drawnEmpty(context, canvas.width, canvas.height)) throw new Error("This video's first frame didn't load.")
    return { width: canvas.width, height: canvas.height, mimeType: 'image/jpeg', data: await jpegOf(canvas) }
  } finally {
    video.removeAttribute('src')
    video.load()
    void fs.releaseMediaUrl(media.url).catch(() => undefined)
  }
}

/** How many previews this window drew rather than found kept (tests). */
export const previewsDrawn = (): number => drawnCount

/** Forgets every kept preview (a profile switch); tests start clean. */
export function resetFilePreviews(): void {
  for (const preview of kept.values()) URL.revokeObjectURL(preview.url)
  kept.clear()
  pending.clear()
  drawnCount = 0
}
