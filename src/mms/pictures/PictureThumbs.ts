import { createHash } from 'node:crypto'
import { open, type FileHandle } from 'node:fs/promises'
import { PICTURE_HEAD_BYTES, pictureInfoOfBytes, thumbnailWidth } from '../../shared/pictureInfo'
import { PICTURE_MAX_PIXELS, thumbnail, type Thumbnail } from './pictureCodec'
import type { PictureInfos } from './PictureInfos'
import { readOpened } from './readOpened'

/**
 * Pictures drawn at the size a chat shows them (`thumbnail`), for another computer's window, which then reads a few
 * dozen kilobytes instead of the whole file and opens the original only when the person opens the picture. One per
 * version of the file (its content hash) and width, kept in memory within `maxBytes`, the least recently read going
 * first, so the pages of one are read from the same bytes. A picture that moves, is not wider than asked, has no hash
 * yet, or would come out barely smaller, is not drawn again: the original is read instead.
 */

/** The bytes the pictures drawn smaller take in memory together. */
export const PICTURE_THUMBS_BYTES = 64 * 1024 * 1024
/** Pictures drawn at once; the rest wait. */
export const PICTURE_THUMB_DRAWS = 2
/** A picture drawn smaller is used only when it is at most this share of the original's bytes. */
const WORTH = 0.8

export interface PictureThumb extends Thumbnail {
  /** The content hash of the original it was drawn from. */
  of: string
}

export class PictureThumbs {
  private readonly kept = new Map<string, PictureThumb | null>()
  private readonly drawing = new Map<string, Promise<PictureThumb | null>>()
  private bytes = 0
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(private readonly infos: PictureInfos, private readonly options: { maxBytes?: number; draws?: number } = {}) {}

  /**
   * The picture at `path` drawn for a box `width` pixels wide (the next of `THUMBNAIL_WIDTHS`), or undefined when the
   * original is what should be read. For a file this computer keeps itself (a picture from the web): the path is opened
   * as it is.
   */
  async of(path: string, width: number, size: number): Promise<PictureThumb | undefined> {
    let handle: FileHandle
    try {
      handle = await open(path, 'r')
    } catch {
      return undefined
    }
    try {
      return await this.ofOpened(path, handle, width, size)
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  /**
   * The picture in `handle` (a file its caller opened and checked, kept as `key` in `PictureInfos`) drawn for a box
   * `width` pixels wide, or undefined. Only the open file is read and drawn, never a path.
   */
  async ofOpened(key: string, handle: FileHandle, width: number, size: number): Promise<PictureThumb | undefined> {
    const info = await this.infos.ofOpened(key, handle)
    const target = thumbnailWidth(width)
    if (!info?.hash || info.animated || info.width <= target || info.width * info.height > PICTURE_MAX_PIXELS) return undefined
    const drawnKey = `${info.hash}:${target}`
    if (this.kept.has(drawnKey)) {
      const known = this.kept.get(drawnKey)!
      this.kept.delete(drawnKey)
      this.kept.set(drawnKey, known)
      return known ?? undefined
    }
    let work = this.drawing.get(drawnKey)
    if (!work) {
      const hash = info.hash
      work = this.draw(handle, target, size, hash).finally(() => this.drawing.delete(drawnKey))
      this.drawing.set(drawnKey, work)
    }
    const drawn = await work
    if (!this.kept.has(drawnKey)) this.keep(drawnKey, drawn)
    return drawn ?? undefined
  }

  /**
   * Draws the bytes in `handle` when they still have `hash`, read once into memory: a file written again meanwhile, or
   * swapped for something that is no PNG, JPEG, GIF or WebP, is never drawn.
   */
  private async draw(handle: FileHandle, width: number, size: number, hash: string): Promise<PictureThumb | null> {
    const limit = this.options.draws ?? PICTURE_THUMB_DRAWS
    if (this.active >= limit) await new Promise<void>((go) => this.waiting.push(go))
    this.active += 1
    try {
      const length = await handle.stat().then((file) => file.size, () => undefined)
      const bytes = length === undefined ? undefined : await readOpened(handle, length)
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== hash || !pictureInfoOfBytes(bytes.subarray(0, PICTURE_HEAD_BYTES))) return null
      const drawn = await thumbnail(bytes, width)
      return drawn && drawn.data.length <= size * WORTH ? { ...drawn, of: hash } : null
    } finally {
      this.active -= 1
      this.waiting.shift()?.()
    }
  }

  private keep(key: string, thumb: PictureThumb | null): void {
    this.kept.set(key, thumb)
    this.bytes += thumb?.data.length ?? 0
    const max = this.options.maxBytes ?? PICTURE_THUMBS_BYTES
    for (const [oldest, entry] of this.kept) {
      if (this.bytes <= max && this.kept.size <= 4000) break
      if (oldest === key) continue
      this.kept.delete(oldest)
      this.bytes -= entry?.data.length ?? 0
    }
  }
}
