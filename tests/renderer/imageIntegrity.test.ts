import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { imageStructureOk } from '../../src/renderer/lib/imageIntegrity'

/**
 * A browser decoder can draw a damaged image without an error, and a provider then refuses it. Inputs: whole PNG,
 * JPEG, GIF and WebP files; a PNG with zero bytes written into an IDAT chunk (the header stays whole, as in a pasted
 * screenshot a provider refused); a PNG with one flipped bit; each format cut short; and bytes that are no image.
 */

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc(bytes: Buffer): number {
  let c = 0xffffffff
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc(body), 8 + data.length)
  return out
}
function png(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const raw = Buffer.alloc((width * 3 + 1) * height, 0x5a)
  const idat = deflateSync(raw)
  // Several IDAT chunks, as a real encoder writes.
  const half = Math.floor(idat.length / 2)
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat.subarray(0, half)), chunk('IDAT', idat.subarray(half)), chunk('IEND', Buffer.alloc(0))
  ]))
}
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 10, 0, 20, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9])
const gif = new Uint8Array([...Buffer.from('GIF89a'), 1, 0, 1, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b])
const webp = (() => {
  const body = Buffer.concat([Buffer.from('WEBPVP8L', 'latin1'), Buffer.from([5, 0, 0, 0, 0x2f, 0, 0, 0, 0, 0])])
  const head = Buffer.alloc(8)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(body.length, 4)
  return new Uint8Array(Buffer.concat([head, body]))
})()

describe('checking an image file is whole', () => {
  const whole = png(64, 48)
  const zeroed = (() => {
    // Zero bytes written into an IDAT chunk's data: its CRC no longer matches.
    const bytes = new Uint8Array([...whole.subarray(0, 60), ...new Uint8Array(32), ...whole.subarray(60)])
    return bytes
  })()
  const flipped = Uint8Array.from(whole)
  flipped[45] ^= 1
  const rows: Array<[string, Uint8Array, string, boolean]> = [
    ['whole PNG', whole, 'image/png', true],
    ['whole JPEG', jpeg, 'image/jpeg', true],
    ['whole GIF', gif, 'image/gif', true],
    ['whole WebP', webp, 'image/webp', true],
    ['PNG with zero bytes written into an IDAT chunk, header whole', zeroed, 'image/png', false],
    ['PNG with one flipped bit', flipped, 'image/png', false],
    ['PNG cut before IEND', whole.subarray(0, whole.length - 12), 'image/png', false],
    ['JPEG cut short', jpeg.subarray(0, 20), 'image/jpeg', false],
    ['GIF cut short', gif.subarray(0, 20), 'image/gif', false],
    ['WebP cut short', webp.subarray(0, 22), 'image/webp', false],
    ['bytes with no image header, typed PNG', new Uint8Array(900).fill(7), 'image/png', false],
    ['bytes of another type (HEIC), left to the decoder', new Uint8Array(900).fill(7), 'image/heic', true]
  ]
  it.each(rows)('%s', (_label, bytes, type, ok) => {
    expect(imageStructureOk(bytes, type)).toBe(ok)
  })
})
