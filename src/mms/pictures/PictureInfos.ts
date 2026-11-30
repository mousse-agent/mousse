import { createHash } from 'node:crypto'
import { open, readFile, stat } from 'node:fs/promises'
import { PICTURE_HEAD_BYTES, pictureInfoOfBytes, type PictureInfo } from '../../shared/pictureInfo'
import { PICTURE_MAX_PIXELS, pictureColour } from './pictureCodec'
import { PictureThumbs } from './PictureThumbs'

/**
 * What the pictures this computer's messages show are (`PictureInfo`): each file's shown size, whether it moves, its
 * content hash and its one colour (`pictureColour`), read once per version of the file and kept in memory. A version is the file's size, write time and
 * identity: a picture written again at the same path is read again, so a message never describes bytes the file no
 * longer has. Callers decide which paths may be described (a bot's files folder, a reply's own picture); this class
 * reads what it is handed.
 *
 * Reading a file's start is cheap and done at once; its hash and colour read the whole file (at most `maxHashBytes`,
 * and `PICTURE_MAX_PIXELS` for the colour), a few at a time (`reads`). Nothing runs at start, and nothing is written to
 * disk.
 */

/** Versions kept in memory; past it, the least recently asked go. */
export const PICTURE_INFOS_KEPT = 2000
/** Files hashed at once; the rest wait. */
export const PICTURE_INFO_READS = 2
/** The largest file hashed: a larger one is described without a hash. */
export const PICTURE_INFO_HASH_BYTES = 25 * 1024 * 1024

export interface PictureInfosOptions {
  kept?: number
  reads?: number
  maxHashBytes?: number
  /** Reads a picture's colour from its bytes. Default `pictureColour` (Sharp). */
  colour?: (bytes: Buffer) => Promise<string | undefined>
}

interface Version {
  stamp: string
  info?: PictureInfo
  /** Its size and motion, known before its hash. */
  head?: PictureInfo
  /** The read under way, for callers that came while it was read. */
  work?: Promise<PictureInfo | undefined>
}

const stampOf = (file: { size: number; mtimeMs: number; ino: number; dev: number }) => `${file.size}:${file.mtimeMs}:${file.ino}:${file.dev}`

export class PictureInfos {
  private readonly versions = new Map<string, Version>()
  private active = 0
  private readonly waiting: Array<() => void> = []
  /** Whole files read so far (tests count them). */
  hashed = 0

  constructor(private readonly options: PictureInfosOptions = {}) {}

  /**
   * The picture at `path` as it is now, or undefined when it is not a PNG, JPEG, GIF or WebP (or can't be read). The
   * file's start and its version are read each time; its bytes only when this version was not read before.
   */
  async of(path: string): Promise<PictureInfo | undefined> {
    let file
    try {
      file = await stat(path)
    } catch {
      return undefined
    }
    if (!file.isFile()) return undefined
    const stamp = stampOf(file)
    const known = this.versions.get(path)
    if (known?.stamp === stamp) {
      this.touch(path, known)
      return known.work ?? known.info
    }
    const version: Version = { stamp }
    version.work = this.read(path, file.size, stamp, version).then((info) => {
      version.info = info
      version.work = undefined
      return info
    }, () => {
      if (this.versions.get(path) === version) this.versions.delete(path)
      return undefined
    })
    this.touch(path, version)
    return version.work
  }

  /**
   * The size and motion of `path` as last read, without waiting and without a hash: `of` may not have found yet whether
   * the file changed, and a size that is off only shapes a box, where a hash that is off would show old bytes.
   */
  peek(path: string): PictureInfo | undefined {
    const known = this.versions.get(path)
    const info = known?.info ?? known?.head
    return info ? { width: info.width, height: info.height, ...(info.animated ? { animated: true as const } : {}), ...(info.color ? { color: info.color } : {}) } : undefined
  }

  private touch(path: string, version: Version): void {
    this.versions.delete(path)
    this.versions.set(path, version)
    const kept = this.options.kept ?? PICTURE_INFOS_KEPT
    while (this.versions.size > kept) this.versions.delete(this.versions.keys().next().value!)
  }

  private async read(path: string, size: number, stamp: string, version: Version): Promise<PictureInfo | undefined> {
    const handle = await open(path, 'r')
    let head
    try {
      const bytes = Buffer.alloc(Math.min(size, PICTURE_HEAD_BYTES))
      const { bytesRead } = bytes.length ? await handle.read(bytes, 0, bytes.length, 0) : { bytesRead: 0 }
      head = pictureInfoOfBytes(bytes.subarray(0, bytesRead))
    } finally {
      await handle.close()
    }
    if (!head) return undefined
    const info: PictureInfo = { width: head.width, height: head.height, ...(head.animated ? { animated: true as const } : {}) }
    version.head = info
    if (size > (this.options.maxHashBytes ?? PICTURE_INFO_HASH_BYTES)) return info
    const { hash, colour } = await this.whole(path, head.width * head.height <= PICTURE_MAX_PIXELS)
    // Written again while it was read: the hash and colour may be of neither version.
    const now = await stat(path).then(stampOf, () => undefined)
    if (now !== stamp) return info
    return { ...info, ...(hash ? { hash } : {}), ...(colour ? { color: colour } : {}) }
  }

  /**
   * The whole file read once: its hash, and its colour when it is not too large to draw. The colour is read from those
   * same bytes, and only when they are still a PNG, JPEG, GIF or WebP, so a file swapped for another meanwhile (an SVG)
   * is never drawn.
   */
  private async whole(path: string, draw: boolean): Promise<{ hash?: string; colour?: string }> {
    const limit = this.options.reads ?? PICTURE_INFO_READS
    if (this.active >= limit) await new Promise<void>((go) => this.waiting.push(go))
    this.active += 1
    try {
      let bytes: Buffer
      try {
        bytes = await readFile(path)
      } catch {
        // No hash: the picture is described by its size alone.
        return {}
      }
      this.hashed += 1
      const hash = createHash('sha256').update(bytes).digest('hex')
      const colour = draw && pictureInfoOfBytes(bytes.subarray(0, PICTURE_HEAD_BYTES)) ? await (this.options.colour ?? pictureColour)(bytes).catch(() => undefined) : undefined
      return { hash, ...(colour ? { colour } : {}) }
    } finally {
      this.active -= 1
      this.waiting.shift()?.()
    }
  }
}

/** The one description cache of this process: pictures are files, whichever profile's message shows them. */
export const pictureInfos = new PictureInfos()
/** The pictures drawn smaller for other computers' windows, from the same descriptions. */
export const pictureThumbs = new PictureThumbs(pictureInfos)
