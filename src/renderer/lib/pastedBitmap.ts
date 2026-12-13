import { workerImageCodec, type ImageCodec } from './imageFit'

/**
 * A picture the clipboard holds only as a bitmap comes as a PNG the window encodes itself, which for a photo is several
 * times its JPEG's size. It is written again as lossless WebP (every pixel kept, see-through ones too), which keeps
 * the same picture in less space, and goes as that when it is clearly smaller. A bitmap that can't be decoded or
 * written, or that WebP doesn't make smaller, stays the PNG.
 */

/** WebP is kept only when it saves at least this share of the PNG's size. */
const MIN_SAVING = 0.1
/** Chromium writes lossless WebP at quality 1. */
const LOSSLESS = 1

export async function compactBitmap(png: File, codec: ImageCodec = workerImageCodec()): Promise<File> {
  let image: Awaited<ReturnType<ImageCodec['decode']>> = null
  try {
    image = await codec.decode(png)
    if (!image) return png
    const webp = await image.encode(image.width, image.height, 'image/webp', LOSSLESS)
    if (webp.type !== 'image/webp' || webp.size === 0 || webp.size > png.size * (1 - MIN_SAVING)) return png
    // Unnamed, as the bitmap was: the composer names it among the message's images.
    return new File([webp], '', { type: 'image/webp' })
  } catch {
    return png
  } finally {
    image?.close()
  }
}
