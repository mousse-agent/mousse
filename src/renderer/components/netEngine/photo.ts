/** What the file picker for somebody's picture offers: what a browser can read, and Mousse ID keeps. */
export const PHOTO_TYPES = 'image/png,image/jpeg,image/webp'

/** The middle square of a photo as WebP in base64, with sides of `most` pixels at most. Throws when the file is no picture. */
export async function squarePhoto(file: Blob, most: number, quality: number): Promise<string> {
  const image = await createImageBitmap(file, { imageOrientation: 'from-image' })
  try {
    const cut = Math.min(image.width, image.height)
    const side = Math.min(cut, most)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = side
    const context = canvas.getContext('2d')!
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, (image.width - cut) / 2, (image.height - cut) / 2, cut, cut, 0, 0, side, side)
    return canvas.toDataURL('image/webp', quality).split(',')[1]!
  } finally {
    image.close()
  }
}
