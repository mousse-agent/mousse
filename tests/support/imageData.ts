/**
 * Image data a test sends where the owner checks it (`asChatImages`): canonical base64 that starts with an image's
 * signature, so it is taken as that image, of exactly the length a test needs.
 */

/** The PNG signature as base64, without its padding: 11 characters of which the last also starts the next byte. */
const PNG_SIGNATURE = 'iVBORw0KGgo'

/** Base64 of a PNG signature followed by zero bytes, exactly `chars` characters long (a multiple of 4, at least 12). */
export function pngData(chars: number): string {
  if (chars % 4 !== 0 || chars < 12) throw new Error('pngData needs a multiple of 4, at least 12')
  return PNG_SIGNATURE + 'A'.repeat(chars - PNG_SIGNATURE.length)
}

/** A real 1×1 PNG, as base64. */
export const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

/** `size` bytes that start with the PNG signature, the rest `fill`. */
export function pngBuffer(size: number, fill = 0): Buffer {
  const bytes = Buffer.alloc(size, fill)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  return bytes
}
