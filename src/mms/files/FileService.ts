import { createHash } from 'node:crypto'
import { constants, realpath } from 'node:fs'
import { promisify } from 'node:util'
import { open, readdir, readFile, stat, lstat, type FileHandle } from 'fs/promises'
import { posix } from 'path'
import type { FileAsset, FileEntry, FileText } from '../../shared/types'
import { MAX_ASSET_BYTES, MAX_VIDEO_ASSET_BYTES } from '../../shared/fileAssets'
import { ROUTED_STAGE_ITEM_BYTES } from '../../shared/bridge/routed'
import { countLineEdits } from '../../shared/lineEditStats'
import { DomainRpcError } from '../protocol/domainRegistry'
import { SKIP_DIR_NAMES, lexicalGuard, type PathGuard } from './pathGuard'
import { OTHER_NAMES, PathContainmentError } from './routedGuard'

const nativeRealpath = promisify(realpath.native)

async function fileIdentity(path: string, include: boolean): Promise<{ canonicalPath?: string }> {
  if (!include) return {}
  const canonicalPath = await nativeRealpath(path).catch(() => undefined)
  return canonicalPath ? { canonicalPath } : {}
}

const MAX_READ_BYTES = 512 * 1024
/**
 * Lines changed are counted exactly (line by line) when both versions are this large or smaller. A larger save
 * (up to 25 MiB from another computer) counts only the difference in the number of lines.
 */
const EXACT_COUNT_BYTES = 2 * 1024 * 1024

/** The last save asked for, by file, over every profile. */
const saves = new Map<string, Promise<void>>()

/** What a file held when it was read; a save sends it back (`FileService.saveFile`). */
function fileRevision(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function countNewlines(bytes: Uint8Array): number {
  let count = 0
  for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) count += 1
  return count
}

function countedLineEdits(old: Buffer, bytes: Buffer, content: string): number {
  if (old.length <= EXACT_COUNT_BYTES && bytes.length <= EXACT_COUNT_BYTES) return countLineEdits(old.toString('utf8'), content)
  return Math.abs(countNewlines(old) - countNewlines(bytes))
}

const ASSET_MIME_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  avif: 'image/avif', mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg',
  mov: 'video/quicktime', m4v: 'video/x-m4v',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg'
}

/** Writes every byte of `bytes` at the start of the file. */
async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  for (let written = 0; written < bytes.length;) {
    written += (await handle.write(bytes, written, bytes.length - written, written)).bytesWritten
  }
}

/**
 * Every call takes the guard of its caller (the default is a window of this computer): the guard
 * says which file a path names and whether this caller may read or change it.
 */
export class FileService {
  async listDir(root: string, dirPath = '', guard: PathGuard = lexicalGuard): Promise<FileEntry[]> {
    const dir = guard.resolve(root, dirPath, 'read')
    const entries = await readdir(dir.absolute, { withFileTypes: true })
    const result: FileEntry[] = []

    for (const entry of entries) {
      if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue
      result.push({
        name: entry.name,
        path: posix.join(dir.relative, entry.name),
        kind: entry.isDirectory() ? 'directory' : 'file'
      })
    }

    result.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })

    return result
  }

  async readFile(root: string, filePath: string, guard: PathGuard = lexicalGuard): Promise<string> {
    return (await this.readFileDetails(root, filePath, guard)).content
  }

  async readFileDetails(root: string, filePath: string, guard: PathGuard, includeCanonicalPath = false): Promise<Omit<FileText, 'folder'>> {
    const { absolute } = guard.resolve(root, filePath, 'read')
    const info = await stat(absolute)
    if (!info.isFile()) throw new Error('Not a file')
    if (info.size > MAX_READ_BYTES) {
      throw new Error(`File exceeds ${MAX_READ_BYTES / 1024}KB limit`)
    }
    const bytes = await readFile(absolute)
    return { content: bytes.toString('utf8'), revision: fileRevision(bytes), ...await fileIdentity(absolute, includeCanonicalPath) }
  }

  /** The asset's file, once the root guard, the size limit and the preview types have passed. */
  private async assetFile(root: string, filePath: string, guard: PathGuard, allowLargeVideo = false): Promise<{ absPath: string; mimeType: string; size: number; mtimeMs: number }> {
    const { absolute: absPath } = guard.resolve(root, filePath, 'read')
    const info = await stat(absPath)
    if (!info.isFile()) throw new Error('Not a file')
    const extension = filePath.split('.').pop()?.toLowerCase() ?? ''
    const mimeType = ASSET_MIME_TYPES[extension]
    if (!mimeType) throw new Error('This file type does not support binary preview')
    const maxBytes = allowLargeVideo && (mimeType.startsWith('video/') || mimeType.startsWith('audio/')) ? MAX_VIDEO_ASSET_BYTES : MAX_ASSET_BYTES
    if (info.size > maxBytes) {
      const limitLabel = maxBytes >= 1024 * 1024 * 1024
        ? `${maxBytes / 1024 / 1024 / 1024}GB`
        : `${maxBytes / 1024 / 1024}MB`
      throw new Error(`Preview exceeds ${limitLabel} limit`)
    }
    return { absPath, mimeType, size: info.size, mtimeMs: info.mtimeMs }
  }

  async readAsset(root: string, filePath: string, guard: PathGuard = lexicalGuard): Promise<FileAsset> {
    const { absPath, mimeType, size, mtimeMs } = await this.assetFile(root, filePath, guard, false)
    const data = await readFile(absPath)
    return { data: new Uint8Array(data), mimeType, size, mtimeMs }
  }

  /**
   * `length` bytes of the asset from `offset`, so a preview of any size travels in pieces that fit a
   * daemon message. `size` is the whole file's; a piece past its end is empty.
   */
  async readAssetRange(root: string, filePath: string, offset: number, length: number, guard: PathGuard = lexicalGuard, includeCanonicalPath = false): Promise<FileAsset> {
    const { absPath, mimeType, size, mtimeMs } = await this.assetFile(root, filePath, guard, true)
    const wanted = Math.max(0, Math.min(length, size - offset))
    const buffer = Buffer.alloc(wanted)
    const handle = await open(absPath, 'r')
    try {
      const { bytesRead } = wanted > 0 ? await handle.read(buffer, 0, wanted, offset) : { bytesRead: 0 }
      return { data: new Uint8Array(buffer.subarray(0, bytesRead)), mimeType, size, mtimeMs, ...await fileIdentity(absPath, includeCanonicalPath) }
    } finally {
      await handle.close()
    }
  }

  /**
   * Saves an opened file. Nothing is written unless the file still holds what `revision` says the caller read (or already
   * holds `content`: a save whose answer was lost). For another computer (`guard.contained`) the opened file must also be
   * the one the guard resolved, not a link put there since, with a name of its own. Saves to one file take turns, so a
   * second one sees what the first wrote.
   */
  async saveFile(root: string, filePath: string, content: string, revision: string, guard: PathGuard = lexicalGuard): Promise<{ revision: string; lineEdits: number }> {
    const { absolute } = guard.resolve(root, filePath, 'write')
    // One file reached by two paths (a linked folder) is one turn.
    const file = await nativeRealpath(absolute).catch(() => absolute)
    const saved = (saves.get(file) ?? Promise.resolve()).then(() => this.saveNow(absolute, content, revision, guard))
    const settled = saved.then(() => undefined, () => undefined)
    saves.set(file, settled)
    void settled.then(() => { if (saves.get(file) === settled) saves.delete(file) })
    return saved
  }

  private async saveNow(absolute: string, content: string, revision: string, guard: PathGuard): Promise<{ revision: string; lineEdits: number }> {
    const swapped = (): PathContainmentError =>
      new PathContainmentError('path_outside_folder', 'That path changed while it was being saved, so nothing was written.')
    let handle: FileHandle
    try {
      handle = await open(absolute, constants.O_RDWR | (guard.contained ? constants.O_NOFOLLOW ?? 0 : 0))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') throw new DomainRpcError('file_changed', 'This file is no longer on disk.')
      // A link at the name is refused by the open itself (`O_NOFOLLOW`) where the system has it.
      if (code === 'ELOOP' && guard.contained) throw swapped()
      throw error
    }
    try {
      const opened = await handle.stat({ bigint: true })
      if (guard.contained) {
        const named = await lstat(absolute, { bigint: true })
        if (!named.isFile() || named.ino !== opened.ino || named.dev !== opened.dev) throw swapped()
        if (opened.nlink > 1n) throw new PathContainmentError('path_protected', OTHER_NAMES)
      }
      const changed = (): DomainRpcError => new DomainRpcError('file_changed', 'This file changed on disk.')
      // Larger than any save: not the file that was opened, and not worth reading.
      if (opened.size > BigInt(ROUTED_STAGE_ITEM_BYTES)) throw changed()
      const old = await handle.readFile()
      const bytes = Buffer.from(content, 'utf8')
      if (fileRevision(old) !== revision && !old.equals(bytes)) throw changed()
      const lineEdits = countedLineEdits(old, bytes, content)
      await handle.truncate(0)
      await writeAll(handle, bytes)
      return { revision: fileRevision(bytes), lineEdits }
    } finally {
      await handle.close()
    }
  }
}
