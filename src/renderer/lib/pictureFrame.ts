import type { CSSProperties } from 'react'
import { pictureBox, type PictureBounds, type PictureInfo } from '../../shared/pictureInfo'

/** A picture up to this tall is an icon or a badge: it stays in its line of words, at its own size. */
export const IN_LINE_PICTURE_HEIGHT = 48

/** Addresses that usually are a badge or an icon: one from the web whose size is not known waits in its line. */
export const LIKELY_IN_LINE = /\.svg\b|badge|shields\.io|favicon|\bicons?\b/i

export interface PictureFrame {
  className: string
  style?: CSSProperties
}

/**
 * The box of a picture in a reply, in a thread and in a bot's chat (`.an-md-picture`, `.bot-image.is-inline`): a line of
 * its own in the picture's shape within `bounds`, or a tiny one's place in its line. `name` alone, the fixed box, while
 * its size is not known.
 */
export function pictureFrame(name: string, size: Pick<PictureInfo, 'width' | 'height'> | undefined, bounds: PictureBounds): PictureFrame {
  if (!size) return { className: name }
  const inLine = size.height <= IN_LINE_PICTURE_HEIGHT
  const box = pictureBox(size, inLine ? { ...bounds, minSide: 1 } : bounds)
  return { className: `${name} is-sized${inLine ? ' is-in-line' : ''}`, style: { width: box.width, aspectRatio: `${box.width} / ${box.height}` } }
}
