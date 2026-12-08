import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { knownAppError } from '../../shared/errors'
import { REMOTE_BOT_FILE_BYTES, REMOTE_BOT_FILE_PAGE_BYTES } from '../../shared/bots/personal/remoteFiles'
import type { AssetPiece } from './assetPieces'

/**
 * Files of another computer's thread, copied whole to this computer to be played or opened here: those kept in its
 * attachment folder (`<temp>/mousse-attachments/<threadId>/…` there; `thread.attachedFile`, never SVG), and those a
 * reply hands the person (`files_attach`; `thread.handedFile`, kept by `handedFileKey`). Each is read once from the
 * thread's computer, a page at a time, at most 25 MiB, and kept under `folder`. A copy is reused only while the
 * file there has the same size and write time; a file that changed is read again, and a thread's computer too old to
 * say the write time has its file read again on every open. Thumbnails use a copy already kept and never read one.
 */

/** One page of a file, as the thread's computer answers it (`thread.attachedFile`, or a `thread.handedFile` piece). */
export interface AttachedFilePage {
  name: string
  mime: string
  size: number
  offset: number
  dataB64: string
  /** When the file was written there; absent from an older computer. */
  mtimeMs?: number
  /** A handed file only: it is no longer as it was handed. */
  changed?: boolean
}

/** The copy of a file on this computer. */
export interface RemoteAttachmentCopy {
  path: string
  /** The file's name, as it was attached. */
  name: string
  size: number
  mimeType: string
  /** When the file there was written, for the version this copy is of. */
  mtimeMs?: number
  /** A handed file only: the version this copy is of is no longer the one handed. */
  changed?: boolean
}

const HANDED_FILE_KEY = 'handed-file:'

/**
 * What the copy of a file a reply hands over is kept by, in place of an attachment's path. An attachment's path is
 * absolute, so it never reads as one of these.
 */
export function handedFileKey(messageId: string, fileId: string): string {
  return `${HANDED_FILE_KEY}${JSON.stringify([messageId, fileId])}`
}

/** The reply and file a `handedFileKey` names; undefined for an attachment's path. */
export function parseHandedFileKey(key: string): { messageId: string; fileId: string } | undefined {
  if (!key.startsWith(HANDED_FILE_KEY)) return undefined
  try {
    const [messageId, fileId] = JSON.parse(key.slice(HANDED_FILE_KEY.length)) as unknown[]
    return typeof messageId === 'string' && typeof fileId === 'string' ? { messageId, fileId } : undefined
  } catch {
    return undefined
  }
}

/** A `thread.handedFile` piece as a page of the copy: it carries no name, so the file's id stands for one. */
export function handedFilePage(piece: AssetPiece & { offset?: number; changed?: boolean }, fileId: string, offset: number): AttachedFilePage {
  return {
    name: fileId, mime: piece.mimeType, size: piece.size, offset: typeof piece.offset === 'number' ? piece.offset : offset, dataB64: piece.data,
    ...(typeof piece.mtimeMs === 'number' ? { mtimeMs: piece.mtimeMs } : {}),
    ...(typeof piece.changed === 'boolean' ? { changed: piece.changed } : {})
  }
}

/** The bytes the copies may take, all together; past it, the least recently used go. */
export const REMOTE_ATTACHMENTS_BYTES = 512 * 1024 * 1024
/** Pages of one file asked for at once. */
export const REMOTE_ATTACHMENT_PAGES_AT_ONCE = 4
/**
 * Waits before a page refused as busy is asked for again. A copy is hundreds of pages, and one busy answer (this
 * computer's link queue full for a moment, or the other computer's two large reads still finishing) is no reason to
 * fail it: the page goes again after each wait, and fails only when the last one is refused too.
 */
export const REMOTE_ATTACHMENT_BUSY_WAITS_MS: readonly number[] = [250, 500, 1000, 2000, 4000, 4000]

const META = 'meta.json'

interface Meta {
  file: string
  name: string
  size: number
  mimeType: string
  mtimeMs?: number
  changed?: boolean
}

export interface RemoteAttachmentsOptions {
  /** Where the copies are kept, one folder per file. */
  folder: string
  /** Reads one page of `path` (an attachment's path or a `handedFileKey`) in thread `threadId` (qualified) from its computer. */
  read(threadId: string, path: string, offset: number): Promise<AttachedFilePage>
  maxBytes?: number
  pagesAtOnce?: number
  /** The bytes of each page but the last, as the thread's computer sends them. Default `REMOTE_BOT_FILE_PAGE_BYTES`. */
  pageBytes?: number
  /** Waits before a page refused as busy goes again. Default `REMOTE_ATTACHMENT_BUSY_WAITS_MS`. */
  busyWaitsMs?: readonly number[]
}

/** A copy in use: it stays until `release` (a newer copy and the size limit wait for it). */
export interface HeldCopy {
  copy: RemoteAttachmentCopy
  release(): void
}

const unreadable = () => knownAppError({ code: 'bad_reply', message: 'The other computer sent an unreadable file.' }, { category: 'unavailable', retryable: true })
const changed = () => knownAppError({ code: 'file_changed', message: 'The file changed while it was being copied. Try again.' }, { category: 'unavailable', retryable: true })

const isBusy = (error: unknown): boolean =>
  Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'rate_limited')

function asPage(value: unknown, offset: number): AttachedFilePage & { bytes: Buffer } {
  const page = value as Partial<AttachedFilePage> | null
  if (
    !page || typeof page.name !== 'string' || typeof page.mime !== 'string' || !Number.isSafeInteger(page.size) ||
    page.size! < 0 || page.offset !== offset || typeof page.dataB64 !== 'string' ||
    (page.mtimeMs !== undefined && typeof page.mtimeMs !== 'number') ||
    (page.changed !== undefined && typeof page.changed !== 'boolean')
  ) throw unreadable()
  return { ...(page as AttachedFilePage), bytes: Buffer.from(page.dataB64, 'base64') }
}

function asMeta(value: unknown): Meta | undefined {
  const meta = value as Partial<Meta> | null
  if (!meta || typeof meta.file !== 'string' || !/^data-[0-9a-f-]+$/.test(meta.file) || typeof meta.name !== 'string' ||
    !Number.isSafeInteger(meta.size) || typeof meta.mimeType !== 'string' ||
    (meta.mtimeMs !== undefined && typeof meta.mtimeMs !== 'number') ||
    (meta.changed !== undefined && typeof meta.changed !== 'boolean')) return undefined
  return meta as Meta
}

/** What a copy says of its version: when the file was written there and, for a handed file, whether it changed since. */
const versionOf = (from: { mtimeMs?: number; changed?: boolean }): { mtimeMs?: number; changed?: boolean } => ({
  ...(from.mtimeMs !== undefined ? { mtimeMs: from.mtimeMs } : {}),
  ...(from.changed !== undefined ? { changed: from.changed } : {})
})

export class RemoteAttachments {
  private readonly loading = new Map<string, Promise<RemoteAttachmentCopy>>()
  /** Copies in use, by path, with how many uses: never removed until the last one lets go (`use`). */
  private readonly pinned = new Map<string, number>()
  /**
   * Taken by whatever removes copies (`prune`), starts writing one (`load`) or starts using one (`use`), one at a time:
   * a copy is never removed between being chosen and being held, nor a file between being made and being named.
   */
  private lock: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: RemoteAttachmentsOptions) {}

  /** The folder of the copy of `path` in thread `threadId`, for profile `scope`. */
  private placeOf(scope: string, threadId: string, path: string): string {
    return join(this.options.folder, createHash('sha256').update(`${scope}\n${threadId}\n${path}`).digest('hex').slice(0, 32))
  }

  private async kept(place: string): Promise<RemoteAttachmentCopy | undefined> {
    try {
      const meta = asMeta(JSON.parse(await readFile(join(place, META), 'utf8')))
      if (!meta) return undefined
      const path = join(place, meta.file)
      if ((await stat(path)).size !== meta.size) return undefined
      return { path, name: meta.name, size: meta.size, mimeType: meta.mimeType, ...versionOf(meta) }
    } catch {
      return undefined
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lock.then(work, work)
    this.lock = run.catch(() => undefined)
    return run
  }

  /** Holds the copy at `path`; the returned let-go does nothing a second time. Called only under the lock. */
  private pin(path: string): () => void {
    this.pinned.set(path, (this.pinned.get(path) ?? 0) + 1)
    let held = true
    return () => {
      if (!held) return
      held = false
      const left = (this.pinned.get(path) ?? 1) - 1
      if (left > 0) this.pinned.set(path, left)
      else this.pinned.delete(path)
    }
  }

  /** The copy kept here, as it is, without asking the thread's computer; undefined when none is. */
  cached(scope: string, threadId: string, path: string): Promise<RemoteAttachmentCopy | undefined> {
    return this.kept(this.placeOf(scope, threadId, path))
  }

  /**
   * The copy of the file, held until `release`: while held, a newer copy or the size limit does not remove it.
   * `cachedOnly`: only a copy already here (undefined when none is), never read from the thread's computer.
   */
  async use(scope: string, threadId: string, path: string, cachedOnly = false): Promise<HeldCopy | undefined> {
    const place = this.placeOf(scope, threadId, path)
    // A fresh copy can be removed by the size limit before it is held; it is read once more then.
    for (let attempt = 0; attempt < 2; attempt++) {
      const fetched = cachedOnly ? undefined : await this.fetch(scope, threadId, path)
      const held = await this.exclusive(async () => {
        const copy = fetched
          ? (await stat(fetched.path).then((info) => info.size === fetched.size, () => false)) ? fetched : undefined
          : await this.kept(place)
        return copy ? { copy, release: this.pin(copy.path) } : undefined
      })
      if (held || cachedOnly) return held
    }
    throw changed()
  }

  /** The copy of the file as it is now on the thread's computer: the one kept here while it is that version, else read again. */
  fetch(scope: string, threadId: string, path: string): Promise<RemoteAttachmentCopy> {
    const place = this.placeOf(scope, threadId, path)
    const known = this.loading.get(place)
    if (known) return known
    const work = this.load(place, threadId, path).finally(() => {
      if (this.loading.get(place) === work) this.loading.delete(place)
    })
    this.loading.set(place, work)
    return work
  }

  /** One page, asked for again while it is refused as busy (`busyWaitsMs`). Reading a page changes nothing there. */
  private async page(threadId: string, path: string, offset: number): Promise<AttachedFilePage & { bytes: Buffer }> {
    for (const wait of [...(this.options.busyWaitsMs ?? REMOTE_ATTACHMENT_BUSY_WAITS_MS), undefined]) {
      try {
        return asPage(await this.options.read(threadId, path, offset), offset)
      } catch (error) {
        if (wait === undefined || !isBusy(error)) throw error
        await new Promise((resolve) => setTimeout(resolve, wait))
      }
    }
    throw new Error('unreachable')
  }

  private async load(place: string, threadId: string, path: string): Promise<RemoteAttachmentCopy> {
    const first = await this.page(threadId, path, 0)
    // The thread's computer refuses a larger file; one that says otherwise is not believed.
    if (first.size > REMOTE_BOT_FILE_BYTES)
      throw knownAppError({ code: 'file_too_large', message: `${first.name} is too large to open here.` }, { category: 'invalid', retryable: false })
    const size = first.size
    const pageBytes = this.options.pageBytes ?? REMOTE_BOT_FILE_PAGE_BYTES
    // Every page but the last is whole, so a 25 MiB file is at most a few hundred asks.
    if (first.bytes.length !== Math.min(pageBytes, size)) throw unreadable()
    const file = `data-${randomUUID()}`
    const target = join(place, file)
    const started = await this.exclusive(async () => {
      const kept = await this.kept(place)
      if (kept && typeof first.mtimeMs === 'number' && kept.mtimeMs === first.mtimeMs && kept.size === first.size) {
        const now = new Date()
        await utimes(kept.path, now, now).catch(() => undefined)
        return { reused: kept }
      }
      await mkdir(place, { recursive: true, mode: 0o700 })
      return { reused: undefined, kept, handle: await open(target, 'wx', 0o600) }
    })
    if (started.reused) return started.reused
    const { kept, handle } = started
    let done = false
    try {
      await handle.write(first.bytes, 0, first.bytes.length, 0)
      const offsets: number[] = []
      for (let offset = pageBytes; offset < size; offset += pageBytes) offsets.push(offset)
      let next = 0
      let failed = false
      const worker = async () => {
        try {
          while (!failed && next < offsets.length) {
            const offset = offsets[next++]!
            const page = await this.page(threadId, path, offset)
            // Pages of two versions would make a file that never was.
            if (page.size !== size || page.mtimeMs !== first.mtimeMs || page.bytes.length !== Math.min(pageBytes, size - offset)) throw changed()
            if (!failed) await handle.write(page.bytes, 0, page.bytes.length, offset)
          }
        } catch (error) {
          failed = true
          throw error
        }
      }
      // Every page asked for has settled before the file is closed, whether one failed or not.
      const results = await Promise.allSettled(Array.from({ length: Math.min(this.options.pagesAtOnce ?? REMOTE_ATTACHMENT_PAGES_AT_ONCE, offsets.length) }, worker))
      const failure = results.find((result) => result.status === 'rejected')
      if (failure) throw failure.reason
      await handle.close()
      const meta: Meta = { file, name: first.name, size, mimeType: first.mime, ...versionOf(first) }
      await this.exclusive(async () => {
        const metaTemp = join(place, `${META}.${randomUUID()}`)
        await writeFile(metaTemp, JSON.stringify(meta), { mode: 0o600 })
        await rename(metaTemp, join(place, META))
        done = true
        // The copy it replaces; one still in use goes with a prune after it is let go.
        if (kept && kept.path !== target && !this.pinned.has(kept.path)) await rm(kept.path, { force: true }).catch(() => undefined)
      })
      await this.prune(place).catch(() => undefined)
      return { path: target, name: meta.name, size, mimeType: meta.mimeType, ...versionOf(meta) }
    } finally {
      if (!done) {
        await handle.close().catch(() => undefined)
        await rm(target, { force: true }).catch(() => undefined)
      }
    }
  }

  /**
   * Removes the least recently used copies past `maxBytes`, files no copy names, and folders a copy that never
   * finished left (the app closed during it). Never the copy at `keep`, a place another copy is being read into (its
   * kept copy still counts toward the limit), or a file in use. Runs under the lock, and asks again right before each
   * removal whether a copy is being read into the place: such a read may start at any time, though it writes nothing
   * until the lock is free.
   */
  prune(keep?: string): Promise<void> {
    return this.exclusive(() => this.pruneNow(keep))
  }

  private async pruneNow(keep: string | undefined): Promise<void> {
    const entries: Array<{ place: string; size: number; used: number }> = []
    const pinnedPlaces = () => new Set([...this.pinned.keys()].map((path) => dirname(path)))
    const stays = (place: string) => place === keep || this.loading.has(place) || pinnedPlaces().has(place)
    for (const name of await readdir(this.options.folder)) {
      const place = join(this.options.folder, name)
      const files = await readdir(place).catch(() => undefined)
      if (!files) continue
      const active = () => place !== keep && this.loading.has(place)
      const copy = await this.kept(place)
      if (!copy) {
        if (!active() && !pinnedPlaces().has(place)) await rm(place, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      for (const other of files) {
        const at = join(place, other)
        if (other !== META && at !== copy.path && !active() && !this.pinned.has(at)) await rm(at, { force: true }).catch(() => undefined)
      }
      const used = (await stat(copy.path).catch(() => undefined))?.mtimeMs ?? 0
      entries.push({ place, size: copy.size, used })
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    const max = this.options.maxBytes ?? REMOTE_ATTACHMENTS_BYTES
    for (const entry of entries.sort((a, b) => a.used - b.used)) {
      if (total <= max) break
      if (stays(entry.place)) continue
      await rm(entry.place, { recursive: true, force: true }).catch(() => undefined)
      total -= entry.size
    }
  }
}

const VIDEO_TYPES: Record<string, string> = {
  mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime', m4v: 'video/x-m4v'
}

/** A video's type by its name, as the Files panel streams it; undefined for anything else. */
export function videoTypeOf(name: string): string | undefined {
  return VIDEO_TYPES[/\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? '']
}

/** Reads a piece of a copy kept here, as a media stream asks (`MediaStreamEntry.readPiece`). */
export async function readCopyPiece(copy: RemoteAttachmentCopy, mimeType: string, offset: number, length: number): Promise<AssetPiece> {
  const handle = await open(copy.path, 'r')
  try {
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, copy.size - offset)))
    const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, offset) : { bytesRead: 0 }
    return {
      mimeType,
      size: copy.size,
      ...(copy.mtimeMs !== undefined ? { mtimeMs: copy.mtimeMs } : {}),
      data: buffer.subarray(0, bytesRead).toString('base64')
    }
  } finally {
    await handle.close()
  }
}
