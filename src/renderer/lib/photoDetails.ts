/**
 * Photos leave without where, when and with what they were taken: everyone in a Group channel gets the file itself.
 * JPEG and PNG only, whose details sit in blocks of their own, so the picture's bytes stay as they are. How a JPEG is
 * turned is kept, or it would show on its side.
 */

const APP1 = 0xe1
const APP13 = 0xed
const COMMENT = 0xfe

/** Which way up the photo goes, from its EXIF block (1 to 8), or undefined. */
function orientationOf(exif: Uint8Array): number | undefined {
  if (exif.length < 14 || String.fromCharCode(...exif.subarray(0, 6)) !== 'Exif\0\0') return undefined
  const view = new DataView(exif.buffer, exif.byteOffset + 6, exif.length - 6)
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

function cleanJpeg(bytes: Uint8Array): BlobPart[] | undefined {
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
  if (!dropped) return undefined
  if (orientation && orientation > 1) parts.splice(1, 0, turned(orientation))
  return [...parts, bytes.subarray(at)] as BlobPart[]
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG_DETAILS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'])
function cleanPng(bytes: Uint8Array): BlobPart[] | undefined {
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
  return dropped ? (parts as BlobPart[]) : undefined
}

/** The photo without those details; any other file, and one that can't be read this way, as it is. */
export async function withoutPhotoDetails(file: File): Promise<File> {
  const clean = file.type === 'image/jpeg' ? cleanJpeg : file.type === 'image/png' ? cleanPng : undefined
  if (!clean) return file
  const parts = clean(new Uint8Array(await file.arrayBuffer()))
  return parts ? new File(parts, file.name, { type: file.type }) : file
}
