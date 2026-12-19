import { readPictureHeader, type PictureHead } from '../pictureInfo'

/**
 * What a wallpaper image may be, read from its first bytes without decoding it. The daemon checks every image it keeps
 * (`WallpaperStore`) here before anything decodes it, so a file that is not a PNG, JPEG or WebP, or one whose size
 * would take too much memory once decoded (a "decompression bomb": a small file that claims a huge canvas), is refused.
 * The type comes from the bytes, never from a file name or a stored field.
 */

export type WallpaperImageType = Exclude<PictureHead['mimeType'], 'image/gif'>

export interface WallpaperImageInfo {
  type: WallpaperImageType
  /** As the file's header says, before any EXIF rotation. */
  width: number
  height: number
}

/** The largest image file kept. */
export const WALLPAPER_MAX_BYTES = 32 * 1024 * 1024
/** The longest side an image may have, in pixels. */
export const WALLPAPER_MAX_SIDE = 16_384
/** The most pixels an image may have (an 8K image has 33 million). */
export const WALLPAPER_MAX_PIXELS = 40_000_000
/**
 * The widths of the copies a window shows, by the long edge: the smallest one at least as long as the largest display,
 * never more than the image itself. The original is never painted.
 */
export const WALLPAPER_BUCKETS = [1920, 2560, 3840] as const
export type WallpaperBucket = (typeof WALLPAPER_BUCKETS)[number]
/**
 * The largest image sent in one request (a display copy, or an image carried in a theme file): one protocol request
 * is at most 4 MiB, the bytes travel as base64 (4 characters for 3 bytes), and 64 KiB is left for the rest.
 */
export const WALLPAPER_UPLOAD_MAX_BYTES = Math.floor(((4 * 1024 * 1024 - 64 * 1024) * 3) / 4)
/** The base64 text of the largest upload. */
export const WALLPAPER_UPLOAD_MAX_BASE64 = Math.ceil(WALLPAPER_UPLOAD_MAX_BYTES / 3) * 4
/** How much of a JPEG is searched for its size: its header comes before the image data. */
const WALLPAPER_HEADER_BYTES = 1024 * 1024

/** The sentence every refused image gets, so a caller cannot tell a missing file from an unreadable or invalid one. */
export const WALLPAPER_REFUSED =
  'Mousse could not use that file as a wallpaper: it must be a PNG, JPEG or WebP on this computer, at most 32 MB, 16,384 pixels a side and 40 megapixels.'

/** The type and size the image's header states, or null when it cannot serve as a wallpaper. */
export function readWallpaperHeader(bytes: Uint8Array): WallpaperImageInfo | null {
  const header = readPictureHeader(bytes.subarray(0, WALLPAPER_HEADER_BYTES))
  if (!header || header.mimeType === 'image/gif') return null
  return { type: header.mimeType, width: header.width, height: header.height }
}

/** Whether `info` is too large to keep. */
function tooLarge(info: WallpaperImageInfo): boolean {
  const { width, height } = info
  return width < 1 || height < 1 || width > WALLPAPER_MAX_SIDE || height > WALLPAPER_MAX_SIDE || width * height > WALLPAPER_MAX_PIXELS
}

/** The image an original may be: a PNG, JPEG or WebP within the size limits, or null. */
export function checkWallpaperImage(bytes: Uint8Array): WallpaperImageInfo | null {
  if (bytes.length === 0 || bytes.length > WALLPAPER_MAX_BYTES) return null
  const info = readWallpaperHeader(bytes)
  return info && !tooLarge(info) ? info : null
}

/** The long edge of the copy for `bucket` of an image whose long edge is `originalLong`: never larger than the image. */
export function copyLongEdge(bucket: WallpaperBucket, originalLong: number): number {
  return Math.min(bucket, originalLong)
}

/**
 * Whether `bytes` is a display copy of `original` for `bucket`: a WebP within the upload limit whose long edge is the
 * expected one and whose shape matches the original's within 1%. Edges are compared long to long and short to short,
 * because the window applies the image's EXIF rotation and the original's header does not.
 */
export function isWallpaperCopy(bytes: Uint8Array, original: Pick<WallpaperImageInfo, 'width' | 'height'>, bucket: WallpaperBucket): boolean {
  if (bytes.length === 0 || bytes.length > WALLPAPER_UPLOAD_MAX_BYTES) return false
  const info = readWallpaperHeader(bytes)
  if (!info || info.type !== 'image/webp' || tooLarge(info)) return false
  const long = Math.max(info.width, info.height)
  const short = Math.min(info.width, info.height)
  const originalLong = Math.max(original.width, original.height)
  const originalShort = Math.min(original.width, original.height)
  if (long !== copyLongEdge(bucket, originalLong)) return false
  const expectedShort = (originalShort * long) / originalLong
  return Math.abs(short - expectedShort) <= Math.max(1, expectedShort * 0.01)
}

export function isWallpaperBucket(value: unknown): value is WallpaperBucket {
  return typeof value === 'number' && (WALLPAPER_BUCKETS as readonly number[]).includes(value)
}

/** The copy a display whose long edge is `displayLong` physical pixels needs. */
export function bucketForDisplay(displayLong: number): WallpaperBucket {
  return WALLPAPER_BUCKETS.find((bucket) => bucket >= displayLong) ?? WALLPAPER_BUCKETS[WALLPAPER_BUCKETS.length - 1]
}

/** A wallpaper id: the sha-256 of the original image, in lower-case hex. */
export function isWallpaperId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/** An image the daemon stored: its id and what its header says. */
export interface StoredWallpaperInfo extends WallpaperImageInfo {
  id: string
}

/** One piece of a stored image, as a window reads it; `missing` when it is not stored. */
export type WallpaperPieceResult = { missing: true } | { type: WallpaperImageType; size: number; offset: number; data: string }
