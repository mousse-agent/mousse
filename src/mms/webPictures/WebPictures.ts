import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { imageTypeOfBytes } from '../../shared/replyImages'
import type { PictureInfo } from '../../shared/pictureInfo'
import { pictureInfos as sharedPictureInfos, type PictureInfos } from '../pictures/PictureInfos'
import { publicImageFetch, WebPictureError, webPictureUrl, type WebPicture, type WebPictureFailure } from '../net-public/publicImageFetch'

/**
 * The pictures from the web that replies show, each fetched once by this computer's service and kept here, so a
 * window never asks the web for a picture itself (it shows the bytes it is handed) and a chat opened again, or after a
 * restart, shows its pictures without asking the web again. The only owner of these copies and the only caller of
 * `publicImageFetch`.
 *
 * Copies are kept per chat (a bot's chat or a thread), never shared between chats: dropping a chat's pictures is one
 * folder, and a copy can never be served to a chat that did not show it. Callers prove first that a message of that
 * chat shows the address as a picture (`webPictureShown`); this class trusts the scope it is handed.
 *
 * The copies take at most `maxBytes` and `maxFiles` in all; past either, the least recently shown go. A failed read is
 * remembered for a while, so a chat opened again does not ask a dead address again and again. Nothing runs at start:
 * what is kept is listed the first time a picture is asked for.
 */

/** The bytes all kept web pictures may take together. */
export const WEB_PICTURES_BYTES = 256 * 1024 * 1024
/** How many web pictures are kept at most. */
export const WEB_PICTURES_COUNT = 2000
/** How long a failed read is answered from memory before the address is asked again. */
export const WEB_PICTURE_FAILURE_MS = 10 * 60_000
/** Reads from the web at once; the rest wait. */
export const WEB_PICTURE_READS = 4

export type WebPictureScope = { kind: 'bot' | 'thread'; id: string }

/** A kept picture: where it is on this computer, how large, and its type by its bytes. */
export interface KeptWebPicture {
  path: string
  size: number
  mimeType: string
}

export interface WebPicturesOptions {
  /** Where the copies are kept: `<profileHome>/web-pictures`. */
  folder: string
  /** Reads a picture from the web. Default `publicImageFetch`. */
  fetch?: (url: string, signal: AbortSignal) => Promise<WebPicture>
  maxBytes?: number
  maxFiles?: number
  reads?: number
  failureMs?: number
  now?: () => number
  /** Describes kept copies (`PictureInfo`). Default the process's one cache. */
  infos?: PictureInfos
}

const TEMP = '.tmp-'
const hash = (value: string, length: number) => createHash('sha256').update(value).digest('hex').slice(0, length)
const scopeKey = (scope: WebPictureScope) => `${scope.kind}\n${scope.id}`

export class WebPictures {
  private readonly loading = new Map<string, Promise<KeptWebPicture>>()
  private readonly failed = new Map<string, { code: WebPictureFailure; message: string; at: number }>()
  /** Bumped when a chat's pictures are dropped: a read begun before keeps nothing. */
  private readonly drops = new Map<string, number>()
  /** Chats whose folder is being removed: a read for one waits, so its copy is not removed with it. */
  private readonly removing = new Map<string, Promise<void>>()
  private readonly running = new Map<string, Set<AbortController>>()
  private listed?: Promise<Map<string, { size: number; used: number }>>
  private active = 0
  private readonly waiting: Array<() => void> = []
  private last = 0
  private readonly temp = `${TEMP}${randomUUID().slice(0, 8)}-`

  constructor(private readonly options: WebPicturesOptions) {}

  private folderOf(scope: WebPictureScope): string {
    return join(this.options.folder, scope.kind, hash(scope.id, 24))
  }

  private now(): number {
    this.last = Math.max((this.options.now ?? Date.now)(), this.last + 1)
    return this.last
  }

  /**
   * The kept copy of `address` for `scope`, read from the web when there is none. Throws a `WebPictureError` when the
   * picture can't be read; the same error comes back from memory for `failureMs`.
   */
  async get(scope: WebPictureScope, address: string): Promise<KeptWebPicture> {
    const url = webPictureUrl(address).href
    const path = join(this.folderOf(scope), hash(url, 32))
    const known = this.loading.get(path)
    if (known) return known
    const work = this.load(scope, url, path).finally(() => {
      if (this.loading.get(path) === work) this.loading.delete(path)
    })
    this.loading.set(path, work)
    return work
  }

  /**
   * The kept copy of `address` for `scope` described (`PictureInfo`), or undefined when there is none: a picture never
   * read is not fetched for this, and one that failed is not asked again.
   */
  async infoOf(scope: WebPictureScope, address: string): Promise<PictureInfo | undefined> {
    let url: string
    try {
      url = webPictureUrl(address).href
    } catch {
      return undefined
    }
    const path = join(this.folderOf(scope), hash(url, 32))
    if (this.loading.has(path) || !(await this.kept()).has(path)) return undefined
    return (this.options.infos ?? sharedPictureInfos).of(path)
  }

  /** The kept copy described, for the first piece a window or another computer reads. */
  describe(kept: KeptWebPicture): Promise<PictureInfo | undefined> {
    return (this.options.infos ?? sharedPictureInfos).of(kept.path)
  }

  /** One piece of a kept copy, for a window or another computer. */
  async readPiece(kept: KeptWebPicture, offset: number, length: number): Promise<{ data: Buffer; size: number; mimeType: string }> {
    const handle = await open(kept.path, 'r')
    try {
      const size = (await handle.stat()).size
      const data = Buffer.alloc(Math.max(0, Math.min(length, size - offset)))
      if (data.length) await handle.read(data, 0, data.length, offset)
      return { data, size, mimeType: kept.mimeType }
    } finally {
      await handle.close()
    }
  }

  /** A chat cleared, a bot forgotten or a thread deleted: its pictures go, and reads under way for it keep nothing. */
  drop(scope: WebPictureScope): Promise<void> {
    const key = scopeKey(scope)
    const removed = Promise.all([this.removing.get(key), this.remove(scope, key)]).then(() => {
      if (this.removing.get(key) === removed) this.removing.delete(key)
    })
    this.removing.set(key, removed)
    return removed
  }

  private async remove(scope: WebPictureScope, key: string): Promise<void> {
    this.drops.set(key, (this.drops.get(key) ?? 0) + 1)
    for (const stop of this.running.get(key) ?? []) stop.abort()
    const folder = this.folderOf(scope)
    const inside = (path: string) => path.startsWith(folder + sep)
    for (const failure of [...this.failed.keys()]) if (inside(failure)) this.failed.delete(failure)
    const kept = await this.kept()
    for (const path of [...kept.keys()]) if (inside(path)) kept.delete(path)
    await rm(folder, { recursive: true, force: true }).catch(() => undefined)
  }

  private async load(scope: WebPictureScope, url: string, path: string): Promise<KeptWebPicture> {
    const key = scopeKey(scope)
    await this.removing.get(key)
    const kept = await this.kept()
    const found = kept.get(path)
    if (found) {
      const mimeType = await this.typeOf(path)
      if (mimeType) return this.shown(path, found.size, mimeType)
      kept.delete(path)
    }
    const failure = this.failed.get(path)
    if (failure && this.now() - failure.at < (this.options.failureMs ?? WEB_PICTURE_FAILURE_MS)) throw new WebPictureError(failure.code, failure.message)
    this.failed.delete(path)

    const stamp = this.drops.get(key) ?? 0
    const stop = new AbortController()
    const runs = this.running.get(key) ?? new Set<AbortController>()
    runs.add(stop)
    this.running.set(key, runs)
    const release = await this.enter()
    try {
      let picture: WebPicture
      try {
        picture = await (this.options.fetch ?? ((address, signal) => publicImageFetch(address, { signal })))(url, stop.signal)
      } catch (error) {
        const reason = error instanceof WebPictureError ? error : new WebPictureError('unreachable', 'The picture could not be reached.')
        if ((this.drops.get(key) ?? 0) === stamp) this.failed.set(path, { code: reason.code, message: reason.message, at: this.now() })
        throw reason
      }
      if ((this.drops.get(key) ?? 0) !== stamp) throw new WebPictureError('unreachable', 'The chat was cleared.')
      const folder = this.folderOf(scope)
      await mkdir(folder, { recursive: true, mode: 0o700 })
      const temp = join(folder, `${this.temp}${randomUUID()}`)
      await writeFile(temp, picture.bytes, { mode: 0o600 })
      if ((this.drops.get(key) ?? 0) !== stamp) {
        await rm(temp, { force: true })
        throw new WebPictureError('unreachable', 'The chat was cleared.')
      }
      await rename(temp, path)
      kept.set(path, { size: picture.bytes.length, used: this.now() })
      await this.trim(path)
      return { path, size: picture.bytes.length, mimeType: picture.mimeType }
    } finally {
      release()
      runs.delete(stop)
      if (!runs.size) this.running.delete(key)
    }
  }

  private async typeOf(path: string): Promise<string | undefined> {
    try {
      const handle = await open(path, 'r')
      try {
        const head = Buffer.alloc(16)
        const { bytesRead } = await handle.read(head, 0, head.length, 0)
        return imageTypeOfBytes(head.subarray(0, bytesRead))
      } finally {
        await handle.close()
      }
    } catch {
      return undefined
    }
  }

  private async shown(path: string, size: number, mimeType: string): Promise<KeptWebPicture> {
    const at = this.now()
    ;(await this.kept()).set(path, { size, used: at })
    void utimes(path, at / 1000, at / 1000).catch(() => undefined)
    return { path, size, mimeType }
  }

  private async enter(): Promise<() => void> {
    const limit = this.options.reads ?? WEB_PICTURE_READS
    if (this.active >= limit) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active++
    return () => {
      this.active--
      this.waiting.shift()?.()
    }
  }

  /** The copies kept here, listed from the disk once; copies left half written by an earlier run go. */
  private kept(): Promise<Map<string, { size: number; used: number }>> {
    this.listed ??= (async () => {
      const kept = new Map<string, { size: number; used: number }>()
      const list = (folder: string) => readdir(folder).catch(() => [] as string[])
      for (const kind of await list(this.options.folder)) {
        for (const chat of await list(join(this.options.folder, kind))) {
          const folder = join(this.options.folder, kind, chat)
          for (const entry of await list(folder)) {
            const path = join(folder, entry)
            if (entry.startsWith(TEMP)) {
              if (!entry.startsWith(this.temp)) await rm(path, { force: true }).catch(() => undefined)
              continue
            }
            const found = await stat(path).catch(() => undefined)
            if (found?.isFile()) kept.set(path, { size: found.size, used: found.mtimeMs })
          }
        }
      }
      return kept
    })()
    return this.listed
  }

  /** The least recently shown copies go until the rest fit; `keep` (just written) and copies being read stay. */
  private async trim(keep: string): Promise<void> {
    const kept = await this.kept()
    const maxBytes = this.options.maxBytes ?? WEB_PICTURES_BYTES
    const maxFiles = this.options.maxFiles ?? WEB_PICTURES_COUNT
    let bytes = [...kept.values()].reduce((sum, entry) => sum + entry.size, 0)
    for (const [path, entry] of [...kept.entries()].sort((a, b) => a[1].used - b[1].used)) {
      if (bytes <= maxBytes && kept.size <= maxFiles) break
      if (path === keep || this.loading.has(path)) continue
      kept.delete(path)
      bytes -= entry.size
      await rm(path, { force: true }).catch(() => undefined)
    }
  }
}
