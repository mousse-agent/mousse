import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { knownAppError } from '../../shared/errors'
import type { AssetPiece } from './assetPieces'

/**
 * Files kept in the attachment folder of another computer's thread (`<temp>/mousse-attachments/<threadId>/…` there),
 * copied whole to this computer to be played or opened here. Each is read once from the thread's computer, a page at
 * a time (`thread.attachedFile`, at most 25 MiB, never SVG), and kept under `folder`. A copy is reused only while the
 * file there has the same size and write time; a file that changed is read again, and a thread's computer too old to
 * say the write time has its file read again on every open. Thumbnails use a copy already kept and never read one.
 */

/** One `thread.attachedFile` page, as the thread's computer answers it. */
export interface AttachedFilePage {
  name: string
  mime: string
  size: number
  offset: number
  dataB64: string
  /** When the file was written there; absent from an older computer. */
  mtimeMs?: number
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
}

/** The bytes the copies may take, all together; past it, the least recently used go. */
export const REMOTE_ATTACHMENTS_BYTES = 512 * 1024 * 1024
/** Pages of one file asked for at once. */
export const REMOTE_ATTACHMENT_PAGES_AT_ONCE = 4

const META = 'meta.json'

interface Meta {
  file: string
  name: string
  size: number
  mimeType: string
  mtimeMs?: number
}

export interface RemoteAttachmentsOptions {
  /** Where the copies are kept, one folder per file. */
  folder: string
  /** Reads one page of `path` in thread `threadId` (qualified) from its computer. */
  read(threadId: string, path: string, offset: number): Promise<AttachedFilePage>
  maxBytes?: number
  pagesAtOnce?: number
}

const unreadable = () => knownAppError({ code: 'bad_reply', message: 'The other computer sent an unreadable file.' }, { category: 'unavailable', retryable: true })
const changed = () => knownAppError({ code: 'file_changed', message: 'The file changed while it was being copied. Try again.' }, { category: 'unavailable', retryable: true })

function asPage(value: unknown, offset: number): AttachedFilePage & { bytes: Buffer } {
  const page = value as Partial<AttachedFilePage> | null
  if (
    !page || typeof page.name !== 'string' || typeof page.mime !== 'string' || !Number.isSafeInteger(page.size) ||
    page.size! < 0 || page.offset !== offset || typeof page.dataB64 !== 'string' ||
    (page.mtimeMs !== undefined && typeof page.mtimeMs !== 'number')
  ) throw unreadable()
  return { ...(page as AttachedFilePage), bytes: Buffer.from(page.dataB64, 'base64') }
}

function asMeta(value: unknown): Meta | undefined {
  const meta = value as Partial<Meta> | null
  if (!meta || typeof meta.file !== 'string' || !/^data-[0-9a-f-]+$/.test(meta.file) || typeof meta.name !== 'string' ||
    !Number.isSafeInteger(meta.size) || typeof meta.mimeType !== 'string' ||
    (meta.mtimeMs !== undefined && typeof meta.mtimeMs !== 'number')) return undefined
  return meta as Meta
}

export class RemoteAttachments {
  private readonly loading = new Map<string, Promise<RemoteAttachmentCopy>>()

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
      return { path, name: meta.name, size: meta.size, mimeType: meta.mimeType, ...(meta.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}) }
    } catch {
      return undefined
    }
  }

  /** The copy kept here, as it is, without asking the thread's computer; undefined when none is. */
  cached(scope: string, threadId: string, path: string): Promise<RemoteAttachmentCopy | undefined> {
    return this.kept(this.placeOf(scope, threadId, path))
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

  private async load(place: string, threadId: string, path: string): Promise<RemoteAttachmentCopy> {
    const first = asPage(await this.options.read(threadId, path, 0), 0)
    const kept = await this.kept(place)
    if (kept && typeof first.mtimeMs === 'number' && kept.mtimeMs === first.mtimeMs && kept.size === first.size) {
      const now = new Date()
      await utimes(kept.path, now, now).catch(() => undefined)
      return kept
    }
    const size = first.size
    const pageBytes = first.bytes.length
    if (first.bytes.length > size || (size > 0 && pageBytes === 0)) throw unreadable()
    await mkdir(place, { recursive: true, mode: 0o700 })
    const file = `data-${randomUUID()}`
    const target = join(place, file)
    const handle = await open(target, 'wx', 0o600)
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
            const page = asPage(await this.options.read(threadId, path, offset), offset)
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
      const meta: Meta = { file, name: first.name, size, mimeType: first.mime, ...(first.mtimeMs !== undefined ? { mtimeMs: first.mtimeMs } : {}) }
      const metaTemp = join(place, `${META}.${randomUUID()}`)
      await writeFile(metaTemp, JSON.stringify(meta), { mode: 0o600 })
      await rename(metaTemp, join(place, META))
      done = true
      // The copy it replaces; one still open to a player goes with the next prune.
      if (kept && kept.path !== target) await rm(kept.path, { force: true }).catch(() => undefined)
      await this.prune(place).catch(() => undefined)
      return { path: target, name: meta.name, size, mimeType: meta.mimeType, ...(meta.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}) }
    } finally {
      if (!done) {
        await handle.close().catch(() => undefined)
        await rm(target, { force: true }).catch(() => undefined)
      }
    }
  }

  /** Removes the least recently used copies past `maxBytes`, never the one at `keep`; and files no copy names. */
  private async prune(keep: string): Promise<void> {
    const entries: Array<{ place: string; size: number; used: number }> = []
    for (const name of await readdir(this.options.folder)) {
      const place = join(this.options.folder, name)
      const copy = await this.kept(place)
      if (!copy) continue
      for (const other of await readdir(place).catch(() => [] as string[])) {
        if (other !== META && join(place, other) !== copy.path) await rm(join(place, other), { force: true }).catch(() => undefined)
      }
      const used = (await stat(copy.path).catch(() => undefined))?.mtimeMs ?? 0
      entries.push({ place, size: copy.size, used })
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0)
    const max = this.options.maxBytes ?? REMOTE_ATTACHMENTS_BYTES
    for (const entry of entries.sort((a, b) => a.used - b.used)) {
      if (total <= max) break
      if (entry.place === keep) continue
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
