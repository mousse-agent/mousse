import { createRequire } from 'node:module'
import { imageTypeOfBytes } from '../../shared/replyImages'

/**
 * Pictures drawn smaller and their one colour, made with Sharp (libvips) on the computer that has them, so another
 * computer's window reads a few dozen kilobytes for a chat's picture instead of the whole file, and paints the
 * picture's colour in its box before any of it comes. Only bytes already known to be a PNG, JPEG, GIF or WebP by their
 * first bytes are ever handed in (never SVG, which libvips could also read), each at most `PICTURE_MAX_PIXELS` large;
 * Sharp runs its work off the main thread, one picture at a time inside libvips, with its cache off. Where Sharp can't
 * be loaded (a build without it for this system) or used safely, nothing is made and the originals are read as before.
 */

/** The most pixels a picture may have to be drawn smaller or have its colour read; a larger one goes as it is. */
export const PICTURE_MAX_PIXELS = 50_000_000
/** WebP quality of a picture drawn smaller. */
const THUMBNAIL_QUALITY = 78

interface SharpChain {
  rotate(): SharpChain
  resize(options: Record<string, unknown> | number, height?: number, more?: Record<string, unknown>): SharpChain
  flatten(options: { background: string }): SharpChain
  webp(options: Record<string, unknown>): SharpChain
  png(options?: Record<string, unknown>): SharpChain
  jpeg(options?: Record<string, unknown>): SharpChain
  metadata(): Promise<{ width?: number; height?: number; orientation?: number; hasAlpha?: boolean; pages?: number; format?: string }>
  raw(): SharpChain
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }>
}
type SharpModule = ((input: string | Buffer, options?: Record<string, unknown>) => SharpChain) & {
  cache(options: boolean): void
  concurrency(threads: number): number
}

let loaded: SharpModule | null | undefined

/**
 * Makes one object of the system's GObject before Sharp runs inside Electron on Linux. Electron has the system's
 * libgobject loaded, so Sharp's calls to `g_object_ref` and `g_object_unref` go there and not to the glib Sharp brings.
 * In newer versions of glib (2.88 and 2.90 were seen to), `g_object_unref` calls through a pointer that is only set
 * once the process has made its first GObject. GTK makes one when there is a display; without one the service would
 * crash on its first picture (#3797). Throws when that can't be done. The object is kept for as long as the process runs.
 */
function startSystemGObject(load: NodeJS.Require): void {
  if (process.platform !== 'linux' || !process.versions.electron) return
  const gobject = (load('koffi') as typeof import('koffi')).load('libgobject-2.0.so.0')
  const type = gobject.func('size_t g_object_get_type()')() as number | bigint
  const made: unknown = gobject.func('void *g_object_new_with_properties(size_t type, unsigned int count, void *names, void *values)')(type, 0, null, null)
  if (!made) throw new Error('The system GObject library made no object.')
}

/**
 * Sharp, loaded the first time a picture needs it; null where it can't be loaded or would crash the process
 * (`startSystemGObject`). Everything that uses Sharp gets it here. Tests replace it.
 */
export function sharpModule(): SharpModule | null {
  if (loaded !== undefined) return loaded
  try {
    const load = createRequire(import.meta.url)
    startSystemGObject(load)
    const sharp = load('sharp') as SharpModule
    sharp.cache(false)
    sharp.concurrency(1)
    loaded = sharp
  } catch {
    loaded = null
  }
  return loaded
}

const input = { limitInputPixels: PICTURE_MAX_PIXELS, failOn: 'error', sequentialRead: true }

/**
 * The picture's colour, as `#rrggbb`: all its pixels averaged (a transparent one counts as mid grey). Undefined when
 * Sharp is missing or the picture can't be read.
 */
export async function pictureColour(from: string | Buffer): Promise<string | undefined> {
  const sharp = sharpModule()
  if (!sharp) return undefined
  try {
    const { data } = await sharp(from, input).flatten({ background: '#808080' }).resize(1, 1, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true })
    return `#${[data[0], data[1], data[2]].map((value) => (value ?? 0).toString(16).padStart(2, '0')).join('')}`
  } catch {
    return undefined
  }
}

/** A picture drawn smaller: WebP bytes and their size. */
export interface Thumbnail {
  data: Buffer
  width: number
  height: number
}

/**
 * The picture drawn at most `width` pixels wide (turned upright by its EXIF orientation, as the window shows the
 * original), as WebP; undefined when Sharp is missing or can't read it. The first frame of a moving picture would lose
 * its motion: the caller keeps those as they are.
 */
export async function thumbnail(from: string | Buffer, width: number, quality = THUMBNAIL_QUALITY): Promise<Thumbnail | undefined> {
  const sharp = sharpModule()
  if (!sharp) return undefined
  try {
    const { data, info } = await sharp(from, { ...input, animated: false })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality, effort: 3 })
      .toBuffer({ resolveWithObject: true })
    return { data, width: info.width, height: info.height }
  } catch {
    return undefined
  }
}

export interface DeliveryImageFitOptions {
  maxEdgePx: number
  maxBase64Chars?: number
  /** When false (e.g. local inference servers), output only PNG or JPEG — never WebP. Defaults to true. */
  allowWebp?: boolean
}

export interface FittedDeliveryImage {
  data: Buffer
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  width: number
  height: number
}

type DeliveryFormat = 'png' | 'jpeg' | 'webp'

const DELIVERY_SOFT_BYTES = 3.5 * 1024 * 1024
const DELIVERY_MIN_EDGE = 128
const DELIVERY_MAX_STEPS = 8

const base64Chars = (bytes: number): number => 4 * Math.ceil(bytes / 3)

/**
 * The picture fitted for sending to a model: at most `maxEdgePx` on its long side (upright by EXIF) and, when given,
 * at most `maxBase64Chars` as base64. Undefined when the original already fits (send it as is), or when Sharp is
 * missing or can't read it (the caller sends the original).
 */
const isBmpBytes = (bytes: Uint8Array): boolean => bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d

export async function fitImageForDelivery(
  from: Buffer,
  mimeType: string,
  options: DeliveryImageFitOptions
): Promise<FittedDeliveryImage | undefined> {
  const sharp = sharpModule()
  if (!sharp) return undefined
  // Reject non-raster bytes (e.g. SVG disguised with a raster MIME type) before handing to libvips.
  const detectedMime = imageTypeOfBytes(from) ?? (isBmpBytes(from) ? 'image/bmp' : undefined)
  if (!detectedMime) return undefined
  const mime = mimeType.toLowerCase()
  const allowWebp = options.allowWebp !== false
  const maxChars = options.maxBase64Chars
  try {
    const meta = await sharp(from, { limitInputPixels: PICTURE_MAX_PIXELS, failOn: 'error' }).metadata()
    const swap = (meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8
    const width = swap ? meta.height : meta.width
    const height = swap ? meta.width : meta.height
    const longEdge = width && height ? Math.max(width, height) : undefined
    const edgeOk = longEdge !== undefined && longEdge <= options.maxEdgePx
    const sizeOk = !maxChars || base64Chars(from.length) <= maxChars
    const mimeOk = allowWebp || mime !== 'image/webp'
    if (edgeOk && sizeOk && mimeOk) return undefined

    const hasAlpha = Boolean(meta.hasAlpha)
    const fits = (bytes: number, soft: boolean): boolean =>
      (!maxChars || base64Chars(bytes) <= maxChars) && (!soft || bytes <= DELIVERY_SOFT_BYTES)

    const encode = async (edge: number, format: DeliveryFormat, quality?: number) => {
      let chain = sharp(from, { limitInputPixels: PICTURE_MAX_PIXELS, failOn: 'error', animated: false })
        .rotate()
        .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      if (format === 'png') chain = chain.png({ compressionLevel: 6 })
      else if (format === 'webp') chain = chain.webp({ quality: quality ?? 90, effort: 3 })
      else chain = (hasAlpha ? chain.flatten({ background: '#ffffff' }) : chain).jpeg({ quality: quality ?? 88 })
      const { data, info } = await chain.toBuffer({ resolveWithObject: true })
      return { data, mimeType: `image/${format}` as FittedDeliveryImage['mimeType'], width: info.width, height: info.height }
    }

    /** Candidate encodings in order; the first that fits wins, else the last one is the result at this edge. */
    const plan: Array<{ format: DeliveryFormat; quality?: number; soft?: boolean }> = []
    if (mime === 'image/jpeg' || mime === 'image/jpg') {
      plan.push({ format: 'jpeg', quality: 88 }, { format: 'jpeg', quality: 80 })
    } else if (mime === 'image/webp' && allowWebp) {
      plan.push({ format: 'webp', quality: 90 }, { format: 'webp', quality: 80 })
    } else if (mime === 'image/webp') {
      plan.push(hasAlpha ? { format: 'png' } : { format: 'png', soft: true }, { format: 'jpeg', quality: 88 })
    } else {
      plan.push({ format: 'png', soft: true })
      if (allowWebp) plan.push({ format: 'webp', quality: 90 }, { format: 'webp', quality: 80 })
      else plan.push({ format: 'jpeg', quality: 88 }, { format: 'jpeg', quality: 80 })
    }

    const startEdge = Math.min(options.maxEdgePx, longEdge ?? options.maxEdgePx)
    let edge = startEdge
    let best: FittedDeliveryImage | undefined
    for (let step = 0; step <= DELIVERY_MAX_STEPS; step++) {
      for (const candidate of plan) {
        const out = await encode(edge, candidate.format, candidate.quality)
        best = out
        if (fits(out.data.length, Boolean(candidate.soft))) return out
      }
      if (!maxChars || edge <= DELIVERY_MIN_EDGE) break
      const chars = base64Chars(best!.data.length)
      if (chars <= maxChars) return best
      const factor = Math.min(0.85, Math.sqrt(maxChars / chars) * 0.95)
      edge = Math.max(DELIVERY_MIN_EDGE, Math.floor(Math.min(edge, Math.max(best!.width, best!.height)) * factor))
    }
    return best
  } catch {
    return undefined
  }
}
