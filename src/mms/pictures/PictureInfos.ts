import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { PICTURE_HEAD_BYTES, pictureInfoOfBytes, type PictureInfo } from '../../shared/pictureInfo'

/**
 * What the pictures this computer's messages show are (`PictureInfo`): each file's shown size, whether it moves, and
 * its content hash, read once per version of the file and kept in memory. A version is the file's size, write time and
 * identity: a picture written again at the same path is read again, so a message never describes bytes the file no
 * longer has. Callers decide which paths may be described (a bot's files folder, a reply's own picture); this class
 * reads what it is handed.
 *
 * Reading a file's start is cheap and done at once; its hash reads the whole file (at most `maxHashBytes`), a few at a
 * time (`reads`). Nothing runs at start, and nothing is written to disk.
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
    return info ? { width: info.width, height: info.height, ...(info.animated ? { animated: true as const } : {}) } : undefined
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
    const hash = await this.hash(path)
    // Written again while it was hashed: the hash may be of neither version.
    const now = await stat(path).then(stampOf, () => undefined)
    return hash && now === stamp ? { ...info, hash } : info
  }

  private async hash(path: string): Promise<string | undefined> {
    const limit = this.options.reads ?? PICTURE_INFO_READS
    if (this.active >= limit) await new Promise<void>((go) => this.waiting.push(go))
    this.active += 1
    try {
      const digest = createHash('sha256')
      await new Promise<void>((resolve, reject) => {
        createReadStream(path).on('data', (chunk) => digest.update(chunk)).on('end', resolve).on('error', reject)
      })
      this.hashed += 1
      return digest.digest('hex')
    } catch {
      return undefined
    } finally {
      this.active -= 1
      this.waiting.shift()?.()
    }
  }
}

/** The one description cache of this process: pictures are files, whichever profile's message shows them. */
export const pictureInfos = new PictureInfos()
