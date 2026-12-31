import { lstat, realpath, type FileHandle } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { FILES_REMOVED_MARK, fileRemovedText } from '../../shared/bridge/threadFiles'
import { handedFileGoneText, HANDED_FILE_LARGE_PIECE_BYTES, HANDED_FILE_PREVIEW_BYTES, SHOWN_FILES_FOLDER, type FileRecord, type HandedFile, type HandedFileNow } from '../../shared/handedFiles'
import { sniffImage } from '../bridge/remote/botFiles'
import type { PathGuard } from '../files/pathGuard'
import { PathContainmentError } from '../files/realPath'
import { DomainRpcError } from '../protocol/domainRegistry'
import { keptFile, openPlain } from '../threadFiles/keepCopy'

/**
 * Reading a file a reply hands the person (`thread.handedFile`, docs/plans/handed-files.md), or a picture it shows by its
 * path (`thread.replyImage`), only by its record. The file
 * is read where it was handed while it is unchanged there, but for the person's own saves; once it changed, is gone, or
 * its path leads elsewhere (`realPath`), the copy kept with the thread is read instead. One with no copy is read as it is
 * now, or said to be gone.
 */

/** One piece of a handed file, as `thread.handedFile` answers it. */
export interface HandedFilePiece {
  /** A PNG, JPEG, GIF or WebP, or a PDF, by its first bytes; anything else is `application/octet-stream`. */
  mimeType: string
  size: number
  mtimeMs: number
  offset: number
  /** Base64 bytes of this piece. */
  data: string
}

/** Whether the copy of a file that is gone was removed to free space (`archivedFiles.ts`). */
const wasRemoved = async (file: FileRecord, threadDir: string): Promise<boolean> =>
  Boolean(file.kept && await keptFile(threadDir, [SHOWN_FILES_FOLDER, FILES_REMOVED_MARK]))

const gone = async (file: FileRecord, threadDir: string): Promise<DomainRpcError> => await wasRemoved(file, threadDir)
  ? new DomainRpcError('file_gone', fileRemovedText(file.name), { reason: 'removed' })
  : new DomainRpcError('file_gone', handedFileGoneText(`${file.name} is no longer there.`, file.size), { reason: 'gone' })

/** Where the record's path leads now, when that is still where it led when the file was handed. */
async function located(file: FileRecord): Promise<string | undefined> {
  let real: string
  try {
    real = await realpath(file.path)
  } catch {
    return undefined
  }
  return file.realPath && real !== file.realPath ? undefined : real
}

/** Whether the file is still a version of the record: the one handed over, or the person's own last save. */
const unchanged = (file: FileRecord, size: number, mtime: Date): boolean =>
  [file, file.edited].some((version) => version?.size === size && version.modifiedAt === mtime.toISOString())

/**
 * Why `guard` (another computer's) refuses the file at `path`, when it is a place that computer may never read (a
 * credentials folder of this one); undefined otherwise. Asked of the path as the record spells it and as it leads now,
 * whether or not a file is there, so a refusal says nothing of whether the file exists or changed.
 */
function protectedFrom(guard: PathGuard | undefined, path: string): PathContainmentError | undefined {
  if (!guard) return undefined
  try {
    guard.resolve(dirname(path), basename(path), 'read')
    return undefined
  } catch (error) {
    return error instanceof PathContainmentError && error.code === 'path_protected' ? error : undefined
  }
}

/** A handed file, open to be read. `mtime` is when the version it holds was written. */
interface OpenedFile {
  path: string
  handle: FileHandle
  size: number
  mtime: Date
}

/**
 * Opens the file at its real path only as that plain file: not through a link put at the name since it was located
 * (`O_NOFOLLOW` where the system has it), and only when the open file is the one at the name.
 */
async function openReal(real: string): Promise<OpenedFile | undefined> {
  let handle: FileHandle
  try {
    handle = await openPlain(real)
  } catch {
    return undefined
  }
  try {
    // Inode numbers in full (bigint); the write time as the record took it, from a plain stat, which rounds it the same way.
    const [opened, named, now] = await Promise.all([handle.stat({ bigint: true }), lstat(real, { bigint: true }), handle.stat()])
    if (!opened.isFile() || !named.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) {
      await handle.close()
      return undefined
    }
    return { path: real, handle, size: now.size, mtime: now.mtime }
  } catch {
    await handle.close().catch(() => undefined)
    return undefined
  }
}

/** Opens the copy `kept` in the thread's folder, when no folder on the way there is a link to elsewhere. */
async function openCopy(threadDir: string, kept: string): Promise<OpenedFile | undefined> {
  const path = await keptFile(threadDir, [SHOWN_FILES_FOLDER, ...kept.split('/')])
  return path ? openReal(path) : undefined
}

/**
 * The file a record names, open where it is to be read now (as the top of this file says); undefined when it is gone.
 * `threadDir` is the thread's own folder. For a call from another computer (`guard`), a file in a place that computer may
 * never read is refused, whatever is there and wherever the path leads; such a file has no copy either.
 */
async function openHanded(file: FileRecord, threadDir: string, guard?: PathGuard): Promise<OpenedFile | undefined> {
  const refused = protectedFrom(guard, file.path)
  if (refused) throw refused
  const real = await located(file)
  if (real) guard?.resolve(dirname(real), basename(real), 'read')
  const original = real ? await openReal(real) : undefined
  if (original && unchanged(file, original.size, original.mtime)) return original
  // Said to be written when the original was, which its bytes are of: a read under way goes on from the copy.
  const copy = file.kept ? await openCopy(threadDir, file.kept) : undefined
  if (copy?.size === file.size) {
    await original?.handle.close().catch(() => undefined)
    return { ...copy, mtime: new Date(file.modifiedAt) }
  }
  await copy?.handle.close().catch(() => undefined)
  return original
}

/** What the file a record names is now (`HandedFileState`), and where it opens on this computer. Never throws. */
export async function handedFileNow(file: HandedFile, threadDir: string, guard?: PathGuard): Promise<HandedFileNow> {
  try {
    const opened = await openHanded(file, threadDir, guard)
    if (!opened) return { id: file.id, state: 'gone', ...(await wasRemoved(file, threadDir) ? { removed: true as const } : {}) }
    await opened.handle.close()
    // The path as it was handed while it still leads to the file, so an edit saves there as the person knows it.
    return { id: file.id, state: 'ready', ...(guard ? {} : { path: opened.path === file.realPath ? file.path : opened.path }) }
  } catch (error) {
    return { id: file.id, state: error instanceof PathContainmentError ? 'unavailable' : 'gone' }
  }
}

const isPdf = (head: Buffer): boolean => head.subarray(0, 5).toString('latin1') === '%PDF-'

/**
 * `length` bytes from `offset` of the file a record names. A file over `HANDED_FILE_PREVIEW_BYTES` is read only in
 * pieces of at most `HANDED_FILE_LARGE_PIECE_BYTES`, as Save as… asks for them; a whole-file preview of one is refused,
 * as it is from a window from before Save as… read in pieces. A file written to while the piece is read is refused, so
 * a piece never carries bytes of one version under the size and write time of another. `guard`, for a call from
 * another computer, refuses what that computer may not read even so (`openHanded`), and a record from before `realPath`
 * was kept, whose path can't be told from one a link now leads elsewhere.
 */
export async function readHandedFilePiece(file: FileRecord, threadDir: string, offset: number, length: number, guard?: PathGuard): Promise<HandedFilePiece> {
  if (guard && !file.realPath)
    throw new DomainRpcError('file_refused', `${file.name} was handed over before Mousse kept where its path leads, so it opens only on its own computer.`, { reason: 'unchecked' })
  const opened = await openHanded(file, threadDir, guard)
  if (!opened) throw await gone(file, threadDir)
  const { handle, size, mtime } = opened
  try {
    if (size > HANDED_FILE_PREVIEW_BYTES && length > HANDED_FILE_LARGE_PIECE_BYTES)
      throw new DomainRpcError('file_too_large', `${file.name} is too large to open from another computer.`, { size, limit: HANDED_FILE_PREVIEW_BYTES })
    if (offset > size) throw new DomainRpcError('invalid_params', 'offset is outside the file.')
    const before = await handle.stat({ bigint: true })
    const head = Buffer.alloc(Math.min(16, size))
    if (head.length) await handle.read(head, 0, head.length, 0)
    const part = Buffer.alloc(Math.max(0, Math.min(length, size - offset)))
    const { bytesRead } = part.length ? await handle.read(part, 0, part.length, offset) : { bytesRead: 0 }
    const after = await handle.stat({ bigint: true })
    if (Number(after.size) !== size || after.mtimeNs !== before.mtimeNs)
      throw new DomainRpcError('file_changed', `${file.name} changed while it was read. Try again.`, { reason: 'changed' })
    return {
      mimeType: sniffImage(head) ?? (isPdf(head) ? 'application/pdf' : 'application/octet-stream'),
      size,
      mtimeMs: mtime.getTime(),
      offset,
      data: part.subarray(0, bytesRead).toString('base64')
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
