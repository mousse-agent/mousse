/**
 * The base64 of an image a message carries (`ChatImageAttachment.data`), as the owner accepts and keeps it: canonical
 * base64 of the image's bytes, never a `data:` URL. Older phone builds sent the whole `data:image/…;base64,…` URL in
 * its place; the owner takes the base64 after the comma, and an image saved that way before is read back the same way.
 * No Node imports: the shared protocol code reads these too.
 */

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_SHAPE = /^[A-Za-z0-9+/]*={0,2}$/

/** The `data:` URL prefix of a raster image a message may carry: its media type and `;base64,`. */
const RASTER_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i

/**
 * Whether `data` is canonical base64, as `Buffer` writes it: the standard alphabet, whole groups of four characters,
 * padding only at the end, and no bits set past the last byte. `thread.db` keeps such data as raw bytes; anything else
 * would be kept as text and could not be read back as an image.
 */
export function isCanonicalBase64(data: string): boolean {
  if (data.length % 4 !== 0 || !BASE64_SHAPE.test(data)) return false
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  if (padding === 0) return true
  const last = BASE64_ALPHABET.indexOf(data[data.length - padding - 1] ?? '')
  if (last < 0) return false
  return padding === 2 ? (last & 0x0f) === 0 : (last & 0x03) === 0
}

/** The image's data without a raster `data:` URL prefix, when it has one; otherwise `data` as it is. */
export function withoutImageDataUrl(data: string): string {
  const prefix = RASTER_DATA_URL.exec(data)
  return prefix ? data.slice(prefix[0].length) : data
}

/**
 * An image's data as it was saved by an owner before it refused `data:` URLs: the canonical base64 after the comma
 * of a raster `data:` URL, or undefined when `data` is not such a URL.
 */
export function repairedImageDataUrl(data: string): string | undefined {
  const base64 = withoutImageDataUrl(data)
  return base64 !== data && isCanonicalBase64(base64) ? base64 : undefined
}
