import { describe, expect, it, vi } from 'vitest'
import { compactBitmap } from '../../src/renderer/lib/pastedBitmap'
import type { ImageCodec } from '../../src/renderer/lib/imageFit'

/** A codec whose WebP for the pasted bitmap is `webp` (bytes and type), or that can't decode when null. */
function codec(webp: { size: number; type: string } | null): { codec: ImageCodec; encode: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  const encode = vi.fn(async () => new Blob([new Uint8Array(webp?.size ?? 0)], { type: webp?.type ?? '' }))
  const close = vi.fn()
  return {
    encode,
    close,
    codec: {
      size: async () => null,
      verify: async () => true,
      decode: async () => (webp ? { width: 3072, height: 4096, hasAlpha: false, encode, close } : null)
    }
  }
}

const png = () => new File([new Uint8Array(1000)], 'image.png', { type: 'image/png' })

describe('a picture pasted only as a bitmap', () => {
  it('goes as lossless WebP at its own size when that is clearly smaller', async () => {
    const { codec: fake, encode, close } = codec({ size: 700, type: 'image/webp' })
    const out = await compactBitmap(png(), fake)
    expect(out).toMatchObject({ name: '', type: 'image/webp', size: 700 })
    expect(encode).toHaveBeenCalledWith(3072, 4096, 'image/webp', 1)
    expect(close).toHaveBeenCalled()
  })

  it('stays the PNG when WebP saves little, can\'t be written, or the bitmap can\'t be read', async () => {
    const original = png()
    expect(await compactBitmap(original, codec({ size: 950, type: 'image/webp' }).codec)).toBe(original)
    expect(await compactBitmap(original, codec({ size: 500, type: 'image/png' }).codec)).toBe(original)
    expect(await compactBitmap(original, codec(null).codec)).toBe(original)
  })
})
