import { createRequire } from 'node:module'

/**
 * Pictures drawn smaller and their one colour, made with Sharp (libvips) on the computer that has them, so another
 * computer's window reads a few dozen kilobytes for a chat's picture instead of the whole file, and paints the
 * picture's colour in its box before any of it comes. Only bytes already known to be a PNG, JPEG, GIF or WebP by their
 * first bytes are ever handed in (never SVG, which libvips could also read), each at most `PICTURE_MAX_PIXELS` large;
 * Sharp runs its work off the main thread, one picture at a time inside libvips, with its cache off. Where Sharp can't
 * be loaded (a build without it for this system), nothing is made and the originals are read as before.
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
  raw(): SharpChain
  toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number; channels: number } }>
}
type SharpModule = ((input: string | Buffer, options?: Record<string, unknown>) => SharpChain) & {
  cache(options: boolean): void
  concurrency(threads: number): number
}

let loaded: SharpModule | null | undefined

/** Sharp, loaded the first time a picture needs it; null where it can't be loaded. Tests replace it. */
export function sharpModule(): SharpModule | null {
  if (loaded !== undefined) return loaded
  try {
    const sharp = createRequire(import.meta.url)('sharp') as SharpModule
    sharp.cache(false)
    sharp.concurrency(1)
    loaded = sharp
  } catch {
    loaded = null
  }
  return loaded
}

/** Uses `sharp` (or none) from now on: tests. */
export function setSharpModule(sharp: SharpModule | null | undefined): void {
  loaded = sharp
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
export async function thumbnail(from: string | Buffer, width: number): Promise<Thumbnail | undefined> {
  const sharp = sharpModule()
  if (!sharp) return undefined
  try {
    const { data, info } = await sharp(from, { ...input, animated: false })
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .webp({ quality: THUMBNAIL_QUALITY, effort: 3 })
      .toBuffer({ resolveWithObject: true })
    return { data, width: info.width, height: info.height }
  } catch {
    return undefined
  }
}
