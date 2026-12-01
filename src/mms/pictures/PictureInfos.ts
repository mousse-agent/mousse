import { createHash } from 'node:crypto'
import { open, type FileHandle } from 'node:fs/promises'
import { PICTURE_HEAD_BYTES, pictureInfoOfBytes, type PictureInfo } from '../../shared/pictureInfo'
import { PICTURE_MAX_PIXELS, pictureColour } from './pictureCodec'
import { PictureThumbs } from './PictureThumbs'
import { readOpened } from './readOpened'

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
   * file's start and its version are read each time; its bytes only when this version was not read before. For a file
   * this computer's own window shows: the path is opened as it is, links followed.
   */
  async of(path: string): Promise<PictureInfo | undefined> {
    let handle: FileHandle
    try {
      handle = await open(path, 'r')
    } catch {
      return undefined
    }
    try {
      return await this.ofOpened(path, handle)
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  /**
   * The picture in `handle`, a file its caller opened and checked (`openInside` for another device: never a link out or
   * a file with other names), kept as `key`. Only the open file is read, never a path, so what is described is what the
   * check let through. The handle stays the caller's, open until this answers.
   */
  async ofOpened(key: string, handle: FileHandle): Promise<PictureInfo | undefined> {
    let file
    try {
      file = await handle.stat()
    } catch {
      return undefined
    }
    if (!file.isFile()) return undefined
    const stamp = stampOf(file)
    const known = this.versions.get(key)
    if (known?.stamp === stamp) {
      this.touch(key, known)
      return known.work ?? known.info
    }
    const version: Version = { stamp }
    version.work = this.read(handle, file.size, stamp, version).then((info) => {
      version.info = info
      version.work = undefined
      return info
    }, () => {
      if (this.versions.get(key) === version) this.versions.delete(key)
      return undefined
    })
    this.touch(key, version)
    return version.work
  }

  /** Forgets `key`: a file no longer there, or no longer let through, is not described from memory either (`peek`). */
  forget(key: string): void {
    this.versions.delete(key)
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

  private async read(handle: FileHandle, size: number, stamp: string, version: Version): Promise<PictureInfo | undefined> {
    const bytes = Buffer.alloc(Math.min(size, PICTURE_HEAD_BYTES))
    const { bytesRead } = bytes.length ? await handle.read(bytes, 0, bytes.length, 0) : { bytesRead: 0 }
    const head = pictureInfoOfBytes(bytes.subarray(0, bytesRead))
    if (!head) return undefined
    const info: PictureInfo = { width: head.width, height: head.height, ...(head.animated ? { animated: true as const } : {}) }
    version.head = info
    if (size > (this.options.maxHashBytes ?? PICTURE_INFO_HASH_BYTES)) return info
    const { hash, colour } = await this.whole(handle, size, head.width * head.height <= PICTURE_MAX_PIXELS)
    // Written again while it was read: the hash and colour may be of neither version.
    const now = await handle.stat().then(stampOf, () => undefined)
    if (now !== stamp) return info
    return { ...info, ...(hash ? { hash } : {}), ...(colour ? { color: colour } : {}) }
  }

  /**
   * The whole file read once: its hash, and its colour when it is not too large to draw. The colour is read from those
   * same bytes, and only when they are still a PNG, JPEG, GIF or WebP, so a file swapped for another meanwhile (an SVG)
   * is never drawn.
   */
  private async whole(handle: FileHandle, size: number, draw: boolean): Promise<{ hash?: string; colour?: string }> {
    const limit = this.options.reads ?? PICTURE_INFO_READS
    if (this.active >= limit) await new Promise<void>((go) => this.waiting.push(go))
    this.active += 1
    try {
      const bytes = await readOpened(handle, size)
      // Not read whole: described by its size alone.
      if (!bytes) return {}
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
