import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { lstatSync, realpath } from 'node:fs'
import { promisify } from 'node:util'
import { open, readdir, readFile, stat, lstat } from 'fs/promises'
import { posix } from 'path'
import type { FileAsset, FileEntry, FileText } from '../../shared/types'
import { FILE_TEXT_DEFAULT_BYTES, MAX_ASSET_BYTES, MAX_VIDEO_ASSET_BYTES } from '../../shared/fileAssets'
import { ROUTED_STAGE_ITEM_BYTES } from '../../shared/bridge/routed'
import { countLineEdits } from '../../shared/lineEditStats'
import { atomicWriteFileAsync } from '../data/AtomicFs'
import { DomainRpcError } from '../protocol/domainRegistry'
import { SKIP_DIR_NAMES, lexicalGuard, type PathGuard } from './pathGuard'
import { PathContainmentError } from './realPath'

const nativeRealpath = promisify(realpath.native)

async function fileIdentity(path: string, include: boolean): Promise<{ canonicalPath?: string }> {
  if (!include) return {}
  const canonicalPath = await nativeRealpath(path).catch(() => undefined)
  return canonicalPath ? { canonicalPath } : {}
}

/**
 * Lines changed are counted exactly (line by line) when both versions are this large or smaller. A larger save
 * (up to 25 MiB from another computer) counts only the difference in the number of lines.
 */
const EXACT_COUNT_BYTES = 2 * 1024 * 1024

/** The mark some editors put before UTF-8 text. It is not part of the text: a read leaves it out and a save puts it back. */
const BOM = Buffer.from('\uFEFF', 'utf8')

/** What stays the same as long as nothing wrote to a file or put another in its place. */
const SAME_FILE = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const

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

function countedLineEdits(old: Buffer, bytes: Buffer): number {
  if (old.length <= EXACT_COUNT_BYTES && bytes.length <= EXACT_COUNT_BYTES) return countLineEdits(old.toString('utf8'), bytes.toString('utf8'))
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

  /**
   * `maxBytes`: the largest text the caller takes; a binary file never comes past the default. `known`: the revision it
   * has already, whose text is left out (`unchanged`) while the file still holds it.
   */
  async readFileDetails(root: string, filePath: string, guard: PathGuard, { includeCanonicalPath = false, maxBytes = FILE_TEXT_DEFAULT_BYTES, known }: { includeCanonicalPath?: boolean; maxBytes?: number; known?: string } = {}): Promise<Omit<FileText, 'folder'>> {
    const { absolute } = guard.resolve(root, filePath, 'read')
    const info = await stat(absolute)
    if (!info.isFile()) throw new Error('Not a file')
    const tooLarge = (limit: number) => new Error(`File exceeds ${limit < 1024 * 1024 ? `${limit / 1024}KB` : `${limit / 1024 / 1024}MB`} limit`)
    if (info.size > maxBytes) throw tooLarge(maxBytes)
    const bytes = await readFile(absolute)
    const revision = fileRevision(bytes)
    if (revision === known) return { content: '', unchanged: true, revision }
    if (bytes.length > FILE_TEXT_DEFAULT_BYTES && bytes.includes(0)) throw tooLarge(FILE_TEXT_DEFAULT_BYTES)
    return { content: new TextDecoder().decode(bytes), ...(isUtf8(bytes) ? {} : { notUtf8: true }), revision, ...await fileIdentity(absolute, includeCanonicalPath) }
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
   * Saves an opened file: the new text goes to a file of its own beside it, which then takes its name, so the file is
   * never half written. Nothing is written unless the file still holds what `revision` says the caller read; when it
   * already holds `content` (the answer to an earlier save was lost) it is saved. For another computer
   * (`guard.contained`) the path must still name the file the guard resolved, not a link put there since. Saves to one
   * file take turns, so a second one sees what the first wrote.
   */
  async saveFile(root: string, filePath: string, content: string, revision: string, guard: PathGuard = lexicalGuard): Promise<{ revision: string; lineEdits: number }> {
    const { absolute } = guard.resolve(root, filePath, 'write')
    // The file itself, where a link leads: one file reached by two paths is one turn, and the link stays a link.
    const file = await nativeRealpath(absolute).catch(() => absolute)
    if (guard.contained && file !== absolute)
      throw new PathContainmentError('path_outside_folder', 'That path changed while it was being saved, so nothing was written.')
    const saved = (saves.get(file) ?? Promise.resolve()).then(() => this.saveNow(file, content, revision))
    const settled = saved.then(() => undefined, () => undefined)
    saves.set(file, settled)
    void settled.then(() => { if (saves.get(file) === settled) saves.delete(file) })
    return saved
  }

  private async saveNow(file: string, content: string, revision: string): Promise<{ revision: string; lineEdits: number }> {
    const changed = (): DomainRpcError => new DomainRpcError('file_changed', 'This file changed on disk.')
    const opened = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT' ? new DomainRpcError('file_changed', 'This file is no longer on disk.') : error
    })
    // Not a plain file, or larger than any save: not the file that was opened, and not worth reading.
    if (!opened.isFile() || opened.size > BigInt(ROUTED_STAGE_ITEM_BYTES)) throw changed()
    // Opened for writing too: a file this person may not write is refused, though its folder would let it be replaced.
    const handle = await open(file, 'r+')
    const old = await handle.readFile().finally(() => handle.close())
    const bytes = Buffer.from((old.subarray(0, BOM.length).equals(BOM) ? '\uFEFF' : '') + content, 'utf8')
    if (old.equals(bytes)) return { revision: fileRevision(bytes), lineEdits: 0 }
    if (fileRevision(old) !== revision) throw changed()
    const lineEdits = countedLineEdits(old, bytes)
    await atomicWriteFileAsync(file, bytes, {
      mode: Number(opened.mode & 0o7777n),
      owner: { uid: Number(opened.uid), gid: Number(opened.gid) },
      shouldCommit: () => {
        const now = lstatSync(file, { bigint: true, throwIfNoEntry: false })
        if (!now || SAME_FILE.some((key) => now[key] !== opened[key])) throw changed()
        return true
      }
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.syscall === 'open' && ['EACCES', 'EPERM', 'EROFS'].includes(error.code ?? ''))
        throw new DomainRpcError('file_unavailable', 'Mousse may not make files in this folder, and a save needs to. Nothing was written.')
      throw error
    })
    return { revision: fileRevision(bytes), lineEdits }
  }
}
