import { PLUS_PHOTO_SIDE } from '../../../shared/netEngine/local'

/** What the picture's file picker offers: what a browser can read, and Mousse ID keeps. */
export const PHOTO_TYPES = 'image/png,image/jpeg,image/webp'

/** The middle square of a photo, no larger than Mousse ID needs, as base64. Throws when the file is no picture. */
export async function squarePhoto(file: Blob): Promise<string> {
  const image = await createImageBitmap(file, { imageOrientation: 'from-image' })
  try {
    const cut = Math.min(image.width, image.height)
    const side = Math.min(cut, PLUS_PHOTO_SIDE)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = side
    const context = canvas.getContext('2d')!
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, (image.width - cut) / 2, (image.height - cut) / 2, cut, cut, 0, 0, side, side)
    return canvas.toDataURL('image/webp', 0.9).split(',')[1]!
  } finally {
    image.close()
  }
}
