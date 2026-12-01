import { useState } from 'react'
import type { PictureInfo } from '../../../shared/pictureInfo'

export type PictureShape = Pick<PictureInfo, 'width' | 'height'>

/**
 * The shape a picture's box keeps while it stays drawn: what its message said of it when the box first drew (`id`
 * names the picture), or none, for the fixed box. A description that comes later (a chat's next list, after a
 * stream's first page said nothing) never resizes a box already on screen, so the words around it never move; a box
 * drawn again later takes the shape then known. The rest of what the message says (its colour) is read as it is now.
 */
export function useHeldShape(id: string, info: PictureInfo | undefined): PictureShape | undefined {
  const shapeOf = (): PictureShape | undefined => (info ? { width: info.width, height: info.height } : undefined)
  const [held, setHeld] = useState(() => ({ id, shape: shapeOf() }))
  if (held.id === id) return held.shape
  // Another picture in the same place: its own shape.
  const next = { id, shape: shapeOf() }
  setHeld(next)
  return next.shape
}
