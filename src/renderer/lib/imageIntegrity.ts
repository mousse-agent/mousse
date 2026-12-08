/**
 * Checks an image file's structure before it is decoded or sent as it is. A browser decoder can draw a damaged file
 * (a PNG with a bad chunk, a cut-off JPEG) without an error, while a provider refuses it, so the composer checks what
 * a decoder may let through: every PNG chunk and its CRC up to `IEND`, a JPEG's end marker, a GIF's trailer, and a
 * WebP's RIFF size. Runs in the image worker (`imageFitWorker.ts`).
 */

let crcTable: Uint32Array | null = null

function crc32(bytes: Uint8Array, start: number, end: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let index = start; index < end; index += 1) crc = crcTable[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function pngOk(bytes: Uint8Array): boolean {
  if (bytes.length < 8 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let first = true
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset)
    const dataEnd = offset + 8 + length
    if (length > 0x7fffffff || dataEnd + 4 > bytes.length) return false
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7])
    if (!/^[A-Za-z]{4}$/.test(type) || (first && type !== 'IHDR')) return false
    if (crc32(bytes, offset + 4, dataEnd) !== view.getUint32(dataEnd)) return false
    if (type === 'IEND') return true
    first = false
    offset = dataEnd + 4
  }
  return false
}

function jpegOk(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false
  // Some writers pad after the end marker: look for it near the end.
  for (let index = bytes.length - 2; index >= Math.max(2, bytes.length - 1024); index -= 1) {
    if (bytes[index] === 0xff && bytes[index + 1] === 0xd9) return true
  }
  return false
}

function gifOk(bytes: Uint8Array): boolean {
  if (bytes.length < 14 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'GIF8') return false
  for (let index = bytes.length - 1; index >= Math.max(13, bytes.length - 16); index -= 1) {
    if (bytes[index] === 0x3b) return true
    if (bytes[index] !== 0) return false
  }
  return false
}

function webpOk(bytes: Uint8Array): boolean {
  if (bytes.length < 20) return false
  const text = (start: number) => String.fromCharCode(...bytes.subarray(start, start + 4))
  if (text(0) !== 'RIFF' || text(8) !== 'WEBP') return false
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true)
  return size + 8 <= bytes.length
}

/**
 * Whether `bytes` look whole for their format, found from the bytes themselves. False for a damaged PNG, JPEG, GIF or
 * WebP, and for bytes of none of these when `type` names one of them; true for any other type (the decoder decides).
 */
export function imageStructureOk(bytes: Uint8Array, type: string): boolean {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return pngOk(bytes)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegOk(bytes)
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return gifOk(bytes)
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57) return webpOk(bytes)
  const lower = type.toLowerCase()
  return !['image/png', 'image/jpeg', 'image/jpg', 'image/pjpeg', 'image/gif', 'image/webp'].includes(lower)
}
