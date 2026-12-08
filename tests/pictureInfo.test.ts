/**
 * What a picture is, read from its first bytes: the size a window draws it at (a JPEG turned by its EXIF orientation
 * counts as turned) and whether it moves, so a chat gives it its place before the bytes come; and the box it takes.
 */
import { describe, expect, it } from 'vitest'
import { asMessagePictures, asPictureInfo, pictureBox, pictureInfoOfBytes, PICTURE_HEAD_BYTES } from '../src/shared/pictureInfo'

const be32 = (value: number) => Buffer.from([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255])
const be16 = (value: number) => Buffer.from([(value >>> 8) & 255, value & 255])
const le16 = (value: number) => Buffer.from([value & 255, (value >>> 8) & 255])
const le24 = (value: number) => Buffer.from([value & 255, (value >>> 8) & 255, (value >>> 16) & 255])
const chunk = (type: string, data: Buffer) => Buffer.concat([be32(data.length), Buffer.from(type, 'latin1'), data, be32(0)])

function png(width: number, height: number, animated = false): Buffer {
  const ihdr = Buffer.concat([be32(width), be32(height), Buffer.from([8, 6, 0, 0, 0])])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(animated ? [chunk('acTL', Buffer.alloc(8))] : []),
    chunk('IDAT', Buffer.alloc(20)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** A JPEG: its EXIF orientation (II or MM byte order), then `padding` bytes of another segment, then its frame. */
function jpeg(width: number, height: number, { orientation, order = 'II', padding = 0 }: { orientation?: number; order?: 'II' | 'MM'; padding?: number } = {}): Buffer {
  const u16 = order === 'II' ? le16 : be16
  const u32 = order === 'II' ? (value: number) => Buffer.from(be32(value).reverse()) : be32
  const segment = (marker: number, body: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), be16(body.length + 2), body])
  const parts = [Buffer.from([0xff, 0xd8])]
  if (orientation) {
    const tiff = Buffer.concat([Buffer.from(order, 'latin1'), u16(42), u32(8), u16(1), u16(0x0112), u16(3), u32(1), u16(orientation), u16(0), u32(0)])
    parts.push(segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])))
  }
  for (let left = padding; left > 0; left -= 60_000) parts.push(segment(0xe2, Buffer.alloc(Math.min(60_000, left))))
  parts.push(segment(0xc0, Buffer.concat([Buffer.from([8]), be16(height), be16(width), Buffer.from([3])])))
  parts.push(Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9]))
  return Buffer.concat(parts)
}

/** A GIF with `frames` frames, looping when `loops`. */
function gif(width: number, height: number, frames: number, loops = false): Buffer {
  const frame = Buffer.concat([Buffer.from([0x2c]), le16(0), le16(0), le16(width), le16(height), Buffer.from([0]), Buffer.from([2, 2, 0x4c, 0x01, 0])])
  return Buffer.concat([
    Buffer.from('GIF89a', 'latin1'), le16(width), le16(height), Buffer.from([0, 0, 0]),
    ...(loops ? [Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0', 'latin1'), Buffer.from([3, 1, 0, 0, 0])] : []),
    ...Array.from({ length: frames }, () => frame),
    Buffer.from([0x3b])
  ])
}

const riff = (kind: string, body: Buffer) => Buffer.concat([Buffer.from('RIFF', 'latin1'), be32(0), Buffer.from('WEBP', 'latin1'), Buffer.from(kind, 'latin1'), be32(body.length), body])
const webpLossy = (width: number, height: number) => riff('VP8 ', Buffer.concat([Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a]), le16(width), le16(height), Buffer.alloc(4)]))
function webpLossless(width: number, height: number): Buffer {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  return riff('VP8L', Buffer.concat([Buffer.from([0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255]), Buffer.alloc(6)]))
}
const webpExtended = (width: number, height: number, animated: boolean) => riff('VP8X', Buffer.concat([Buffer.from([animated ? 0x02 : 0, 0, 0, 0]), le24(width - 1), le24(height - 1), Buffer.alloc(4)]))

describe('what a picture is, from its first bytes', () => {
  it.each([
    ['a PNG', png(640, 480), { mimeType: 'image/png', width: 640, height: 480 }],
    ['an animated PNG', png(64, 32, true), { mimeType: 'image/png', width: 64, height: 32, animated: true }],
    ['a JPEG with no orientation', jpeg(4000, 3000), { mimeType: 'image/jpeg', width: 4000, height: 3000 }],
    ['a JPEG upright by its EXIF (1)', jpeg(4000, 3000, { orientation: 1 }), { mimeType: 'image/jpeg', width: 4000, height: 3000 }],
    ['a JPEG upside down (3): same size', jpeg(4000, 3000, { orientation: 3 }), { mimeType: 'image/jpeg', width: 4000, height: 3000 }],
    ['a phone photo turned a quarter (6): drawn tall', jpeg(4000, 3000, { orientation: 6 }), { mimeType: 'image/jpeg', width: 3000, height: 4000 }],
    ['a photo turned the other quarter (8), big-endian EXIF', jpeg(4000, 3000, { orientation: 8, order: 'MM' }), { mimeType: 'image/jpeg', width: 3000, height: 4000 }],
    ['a JPEG whose frame comes after a large segment', jpeg(800, 600, { orientation: 6, padding: 150_000 }), { mimeType: 'image/jpeg', width: 600, height: 800 }],
    ['a still GIF', gif(100, 50, 1), { mimeType: 'image/gif', width: 100, height: 50 }],
    ['a GIF with two frames', gif(100, 50, 2), { mimeType: 'image/gif', width: 100, height: 50, animated: true }],
    ['a looping GIF', gif(100, 50, 1, true), { mimeType: 'image/gif', width: 100, height: 50, animated: true }],
    ['a lossy WebP', webpLossy(1024, 768), { mimeType: 'image/webp', width: 1024, height: 768 }],
    ['a lossless WebP', webpLossless(300, 200), { mimeType: 'image/webp', width: 300, height: 200 }],
    ['an animated WebP', webpExtended(500, 400, true), { mimeType: 'image/webp', width: 500, height: 400, animated: true }],
    ['a still extended WebP', webpExtended(500, 400, false), { mimeType: 'image/webp', width: 500, height: 400 }]
  ])('%s', (_name, bytes, expected) => {
    expect(pictureInfoOfBytes(bytes)).toEqual(expected)
  })

  it.each([
    ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')],
    ['a PNG cut before its size', png(640, 480).subarray(0, 20)],
    ['a JPEG whose frame is past the bytes read', jpeg(800, 600, { padding: PICTURE_HEAD_BYTES }).subarray(0, PICTURE_HEAD_BYTES)],
    ['a PNG that says it is 0 wide', png(0, 480)],
    ['a PNG that says it is wider than any picture', png(70_000, 10)],
    ['nothing', Buffer.alloc(0)]
  ])('none for %s', (_name, bytes) => {
    expect(pictureInfoOfBytes(bytes)).toBeUndefined()
  })
})

describe('a picture as another computer describes it', () => {
  const hash = 'a'.repeat(64)
  it('keeps a believable size, motion and hash, and nothing else', () => {
    expect(asPictureInfo({ width: 10, height: 20, animated: true, hash, extra: 'x' })).toEqual({ width: 10, height: 20, animated: true, hash })
    expect(asPictureInfo({ width: 10, height: 20, hash: 'not-a-hash', animated: 'yes' })).toEqual({ width: 10, height: 20 })
  })
  it.each([[null], ['10x20'], [{ width: 0, height: 5 }], [{ width: 1.5, height: 5 }], [{ width: 10 }], [{ width: 1e9, height: 5 }]])('refuses %j', (value) => {
    expect(asPictureInfo(value)).toBeUndefined()
  })
  it('keeps a message’s good entries, at most 32', () => {
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`p${n}.png`, { width: 1, height: 1 }]))
    expect(Object.keys(asMessagePictures(many)!)).toHaveLength(32)
    expect(asMessagePictures({ 'a.png': { width: 2, height: 3 }, 'b.png': { width: -1, height: 3 } })).toEqual({ 'a.png': { width: 2, height: 3 } })
    expect(asMessagePictures([{ width: 2, height: 3 }])).toBeUndefined()
  })
})

describe('the box a picture takes', () => {
  const bounds = { maxWidth: 420, maxHeight: 420 }
  it.each([
    ['a small picture: its own size', { width: 200, height: 100 }, { width: 200, height: 100 }],
    ['a wide one: as wide as allowed, its shape kept', { width: 4000, height: 1000 }, { width: 420, height: 105 }],
    ['a tall one: as tall as allowed, its shape kept', { width: 3000, height: 4000 }, { width: 315, height: 420 }],
    ['a thin strip: never thinner than 32', { width: 4000, height: 10 }, { width: 420, height: 32 }],
    ['a tiny icon: no side under 32', { width: 16, height: 16 }, { width: 32, height: 32 }]
  ])('%s', (_name, info, box) => {
    expect(pictureBox(info, bounds)).toEqual(box)
  })
})
