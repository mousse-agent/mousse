/**
 * What a wallpaper image may be, from its header alone: the daemon keeps only a PNG, JPEG or WebP whose stated size fits
 * the limits, so a small file claiming a huge canvas (a decompression bomb) or a file of another kind (SVG with
 * scripts, HTML, GIF) is refused before anything decodes it. Display copies must match their original's shape.
 */
import { describe, expect, it } from 'vitest'
import { checkWallpaperImage, readWallpaperHeader } from '../src/shared/themes/wallpaperImage'
import { pngHeader, webpExtended, webpLossy } from './fixtures/wallpaperBytes'

describe('readWallpaperHeader and checkWallpaperImage', () => {
  it.each([
    ['an SVG (it can carry scripts)', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['an HTML page', Buffer.from('<!doctype html><img src=x onerror=alert(1)>')],
    ['a GIF', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary')],
    ['a BMP', Buffer.from('BM\x00\x00\x00\x00', 'binary')],
    ['an empty file', Buffer.alloc(0)],
    ['a PNG cut before its size', pngHeader(10, 10).subarray(0, 20)],
    ['a PNG whose first chunk is not IHDR', Buffer.concat([pngHeader(10, 10).subarray(0, 12), Buffer.from('IDAT'), pngHeader(10, 10).subarray(16)])],
    ['a JPEG with no frame header before its image data', Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0])],
    ['a RIFF that is not a WebP', Buffer.from('RIFF\x10\x00\x00\x00WAVEfmt ', 'binary')],
    ['a VP8 frame without its start code', Buffer.from(webpLossy(10, 10).fill(0, 23, 26))]
  ])('refuses %s', (_name, bytes) => {
    expect(checkWallpaperImage(bytes)).toBeNull()
  })

  it.each([
    ['a side over 16,384 px', pngHeader(16_385, 100)],
    ['more than 40 megapixels within the side limit (a decompression bomb)', pngHeader(10_000, 4_001)],
    ['a zero width', pngHeader(0, 100)],
    ['a WebP canvas over the limit', webpExtended(16_384, 16_384)]
  ])('refuses %s, read from the header alone', (_name, bytes) => {
    expect(readWallpaperHeader(bytes)).not.toBeNull()
    expect(checkWallpaperImage(bytes)).toBeNull()
  })
})
