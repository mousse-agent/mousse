/**
 * Images fitted for a model with real Sharp. Inputs listed: JPEG photo, PNG screenshot (alpha / no alpha), WebP with
 * WebP allowed and not, animated GIF, EXIF-rotated photo, already-small image, size cap smaller than the image,
 * corrupt bytes, Sharp missing.
 */
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { fitImageForDelivery, setSharpModule } from '../src/mms/pictures/pictureCodec'
import { pictureInfoOfBytes } from '../src/shared/pictureInfo'

function noise(width: number, height: number, channels: 3 | 4 = 3): Buffer {
  const pixels = Buffer.alloc(width * height * channels)
  for (let at = 0; at < pixels.length; at++) pixels[at] = (at * 2654435761) >>> 24
  if (channels === 4) for (let at = 3; at < pixels.length; at += 4) pixels[at] = 128
  return pixels
}
const raw = (w: number, h: number, c: 3 | 4 = 3) => sharp(noise(w, h, c), { raw: { width: w, height: h, channels: c } })
const b64 = (n: number) => 4 * Math.ceil(n / 3)

afterEach(() => setSharpModule(undefined))

describe('fitImageForDelivery', () => {
  it('returns undefined for an image already within bounds', async () => {
    const png = await raw(300, 200).png().toBuffer()
    expect(await fitImageForDelivery(png, 'image/png', { maxEdgePx: 1024, maxBase64Chars: 10_000_000 })).toBeUndefined()
  })

  it('shrinks a large JPEG to the long edge and keeps it JPEG', async () => {
    const jpg = await raw(3000, 1500).jpeg({ quality: 92 }).toBuffer()
    const out = (await fitImageForDelivery(jpg, 'image/jpeg', { maxEdgePx: 1568 }))!
    expect(out).toMatchObject({ mimeType: 'image/jpeg', width: 1568, height: 784 })
    expect(pictureInfoOfBytes(out.data)).toMatchObject({ mimeType: 'image/jpeg', width: 1568 })
  })

  it('applies EXIF orientation before measuring and resizing', async () => {
    const jpg = await raw(2000, 1000).jpeg().withMetadata({ orientation: 6 }).toBuffer()
    const out = (await fitImageForDelivery(jpg, 'image/jpeg', { maxEdgePx: 1000 }))!
    expect([out.width, out.height]).toEqual([500, 1000])
    // Upright 1000x2000 portrait with edge 2000 fits a 2000 limit untouched.
    expect(await fitImageForDelivery(jpg, 'image/jpeg', { maxEdgePx: 2000 })).toBeUndefined()
  })

  it('keeps a large PNG screenshot as PNG when it fits', async () => {
    const png = await sharp({ create: { width: 2400, height: 1200, channels: 4, background: '#336699' } }).png().toBuffer()
    const out = (await fitImageForDelivery(png, 'image/png', { maxEdgePx: 1200 }))!
    expect(out).toMatchObject({ mimeType: 'image/png', width: 1200, height: 600 })
  })

  it('falls back from PNG to WebP when the PNG is over the size cap, or JPEG when WebP is not allowed', async () => {
    const png = await raw(1200, 1200).png().toBuffer()
    const cap = Math.floor(b64(png.length) / 4)
    const webp = (await fitImageForDelivery(png, 'image/png', { maxEdgePx: 2000, maxBase64Chars: cap }))!
    expect(webp.mimeType).toBe('image/webp')
    expect(b64(webp.data.length)).toBeLessThanOrEqual(cap)
    const jpeg = (await fitImageForDelivery(png, 'image/png', { maxEdgePx: 2000, maxBase64Chars: cap, allowWebp: false }))!
    expect(jpeg.mimeType).toBe('image/jpeg')
    expect(b64(jpeg.data.length)).toBeLessThanOrEqual(cap)
  })

  it('steps the edge down until the base64 fits', async () => {
    const jpg = await raw(2000, 2000).jpeg({ quality: 95 }).toBuffer()
    const cap = 60_000
    const out = (await fitImageForDelivery(jpg, 'image/jpeg', { maxEdgePx: 2000, maxBase64Chars: cap }))!
    expect(b64(out.data.length)).toBeLessThanOrEqual(cap)
    expect(out.width).toBeLessThan(2000)
    expect(out.width).toBeGreaterThanOrEqual(128)
  })

  it('re-encodes a small WebP as PNG when WebP is not allowed, and leaves it when allowed', async () => {
    const webp = await raw(200, 100, 4).webp().toBuffer()
    expect(await fitImageForDelivery(webp, 'image/webp', { maxEdgePx: 1024 })).toBeUndefined()
    const out = (await fitImageForDelivery(webp, 'image/webp', { maxEdgePx: 1024, allowWebp: false }))!
    expect(out).toMatchObject({ mimeType: 'image/png', width: 200, height: 100 })
  })

  it('keeps a large WebP as WebP when allowed', async () => {
    const webp = await raw(2000, 1000).webp().toBuffer()
    expect(await fitImageForDelivery(webp, 'image/webp', { maxEdgePx: 1000 })).toMatchObject({ mimeType: 'image/webp', width: 1000, height: 500 })
  })

  it('flattens an oversized animated GIF to one frame', async () => {
    const animated = await sharp(noise(800, 1200), { raw: { width: 800, height: 1200, channels: 3, pageHeight: 400 } } as never)
      .gif().toBuffer()
    expect((await sharp(animated).metadata()).pages).toBe(3)
    const out = (await fitImageForDelivery(animated, 'image/gif', { maxEdgePx: 400 }))!
    expect(out.mimeType).toBe('image/png')
    expect([out.width, out.height]).toEqual([400, 200])
  })

  it('fails open on corrupt bytes, disguised SVG bytes, and when Sharp is missing', async () => {
    expect(await fitImageForDelivery(Buffer.from('not an image'), 'image/png', { maxEdgePx: 10 })).toBeUndefined()
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="4000"><rect width="4000" height="4000"/></svg>')
    expect(await fitImageForDelivery(svg, 'image/png', { maxEdgePx: 100 })).toBeUndefined()
    setSharpModule(null)
    const jpg = await raw(3000, 1500).jpeg().toBuffer()
    expect(await fitImageForDelivery(jpg, 'image/jpeg', { maxEdgePx: 100 })).toBeUndefined()
  })
})
