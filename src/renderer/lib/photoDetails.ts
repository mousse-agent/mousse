/**
 * Photos leave without where, when and with what they were taken: everyone in a Group channel gets the file itself.
 * JPEG, PNG and WebP, whose details sit in blocks of their own, so the picture's bytes stay as they are. How a photo is
 * turned is kept, or it would show on its side. Of any other kind of photo the person is told that they are still in it.
 */

const APP1 = 0xe1
const APP13 = 0xed
const COMMENT = 0xfe

const startsExif = (block: Uint8Array) => String.fromCharCode(...block.subarray(0, 6)) === 'Exif\0\0'

/** Which way up the photo goes, from its EXIF block (1 to 8), or undefined. */
function orientationOf(exif: Uint8Array): number | undefined {
  if (exif.length < 14 || !startsExif(exif)) return undefined
  return orientationIn(exif.subarray(6))
}
function orientationIn(tiff: Uint8Array): number | undefined {
  if (tiff.length < 8) return undefined
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.length)
  const order = view.getUint16(0)
  if (order !== 0x4949 && order !== 0x4d4d) return undefined
  const little = order === 0x4949
  const at = view.getUint32(4, little)
  if (at + 2 > view.byteLength) return undefined
  const count = view.getUint16(at, little)
  for (let n = 0; n < count; n += 1) {
    const entry = at + 2 + n * 12
    if (entry + 12 > view.byteLength) return undefined
    if (view.getUint16(entry, little) === 0x0112) {
      const value = view.getUint16(entry + 8, little)
      return value >= 1 && value <= 8 ? value : undefined
    }
  }
  return undefined
}

/** An EXIF block that says how the photo is turned and nothing else. */
const turned = (orientation: number) =>
  new Uint8Array([0xff, APP1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0])

/** The parts of the photo without its details, `same` when it has none, or undefined when it can't be read. */
type Cleaned = BlobPart[] | 'same' | undefined

function cleanJpeg(bytes: Uint8Array): Cleaned {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  const parts: Uint8Array[] = [bytes.subarray(0, 2)]
  let orientation: number | undefined
  let dropped = false
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1]!
    // The picture itself: nothing after this is read.
    if (marker === 0xda) break
    const end = at + 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!)
    if (end > bytes.length || end < at + 4) return undefined
    if (marker === APP1 || marker === APP13 || marker === COMMENT) {
      dropped = true
      if (marker === APP1) orientation ??= orientationOf(bytes.subarray(at + 4, end))
    } else parts.push(bytes.subarray(at, end))
    at = end
  }
  if (!dropped) return 'same'
  if (orientation && orientation > 1) parts.splice(1, 0, turned(orientation))
  return [...parts, bytes.subarray(at)] as BlobPart[]
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_DETAILS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'])
function cleanPng(bytes: Uint8Array): Cleaned {
  if (PNG.some((byte, n) => bytes[n] !== byte)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const parts: Uint8Array[] = [bytes.subarray(0, 8)]
  let dropped = false
  for (let at = 8; at < bytes.length; ) {
    if (at + 12 > bytes.length) return undefined
    const end = at + 12 + view.getUint32(at)
    if (end > bytes.length) return undefined
    if (PNG_DETAILS.has(String.fromCharCode(...bytes.subarray(at + 4, at + 8)))) dropped = true
    else parts.push(bytes.subarray(at, end))
    at = end
  }
  return dropped ? (parts as BlobPart[]) : 'same'
}

/** In the flags of a WebP's `VP8X` block: it has EXIF, and it has XMP. */
const WEBP_EXIF = 0x08
const WEBP_XMP = 0x04
function cleanWebp(bytes: Uint8Array): Cleaned {
  const name = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4))
  if (name(0) !== 'RIFF' || name(8) !== 'WEBP') return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const parts: Uint8Array[] = []
  let flags: Uint8Array | undefined
  let orientation: number | undefined
  let dropped = false
  for (let at = 12; at < bytes.length; ) {
    if (at + 8 > bytes.length) return undefined
    const size = view.getUint32(at + 4, true)
    if (at + 8 + size > bytes.length) return undefined
    const end = Math.min(at + 8 + size + (size % 2), bytes.length)
    const kind = name(at)
    if (kind === 'EXIF' || kind === 'XMP ') {
      dropped = true
      const block = bytes.subarray(at + 8, at + 8 + size)
      if (kind === 'EXIF') orientation ??= orientationIn(startsExif(block) ? block.subarray(6) : block)
    } else {
      // A copy: its flags are changed below.
      const part = kind === 'VP8X' ? bytes.slice(at, end) : bytes.subarray(at, end)
      if (kind === 'VP8X') flags = part
      parts.push(part)
    }
    at = end
  }
  if (!dropped) return 'same'
  const keep = orientation !== undefined && orientation > 1
  if (keep) {
    const tiff = turned(orientation!).subarray(10)
    parts.push(new Uint8Array([0x45, 0x58, 0x49, 0x46, tiff.length, 0, 0, 0, ...tiff]))
  }
  if (flags && flags.length > 8) flags[8] = (flags[8]! & ~(WEBP_EXIF | WEBP_XMP)) | (keep ? WEBP_EXIF : 0)
  const head = bytes.slice(0, 12)
  new DataView(head.buffer).setUint32(4, 4 + parts.reduce((sum, part) => sum + part.length, 0), true)
  return [head, ...parts] as BlobPart[]
}

/** By how the file begins: its type is only a guess from its name, and can be missing or wrong. */
function cleanerFor(start: Uint8Array): ((bytes: Uint8Array) => Cleaned) | undefined {
  const text = String.fromCharCode(...start)
  if (text.startsWith('\xff\xd8\xff')) return cleanJpeg
  if (text.startsWith(String.fromCharCode(...PNG))) return cleanPng
  return text.startsWith('RIFF') && text.slice(8) === 'WEBP' ? cleanWebp : undefined
}
/** Photos whose details stay in, also one that says it is of a kind above and is not. */
const PHOTO = /^image\/(?:jpe?g|png|webp|hei[cf]|avif|tiff|jxl|x-adobe-dng)/i
const PHOTO_NAME = /\.(?:jpe?g|png|webp|hei[cf]|avif|tiff?|jxl|dng)$/i

/** The photo without those details, and whether they may still be in it. Any other file is as it was. */
export async function withoutPhotoDetails(file: File): Promise<{ file: File; left: boolean }> {
  const clean = cleanerFor(new Uint8Array(await file.slice(0, 12).arrayBuffer()))
  if (!clean) return { file, left: PHOTO.test(file.type) || PHOTO_NAME.test(file.name) }
  const parts = clean(new Uint8Array(await file.arrayBuffer()))
  if (parts === undefined) return { file, left: true }
  return { file: parts === 'same' ? file : new File(parts, file.name, { type: file.type }), left: false }
}
