import { constants } from 'node:fs'
import { lstat, open, realpath, stat, type FileHandle } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { HANDED_FILE_LARGE_PIECE_BYTES, HANDED_FILE_PREVIEW_BYTES, type HandedFile, type HandedFileState } from '../../shared/handedFiles'
import { sniffImage } from '../bridge/remote/botFiles'
import type { PathGuard } from '../files/pathGuard'
import { PathContainmentError } from '../files/realPath'
import { DomainRpcError } from '../protocol/domainRegistry'

/**
 * Reading a file a reply hands the person (`thread.handedFile`, docs/plans/handed-files.md), only by its record: the
 * record's path must still lead where it led when the file was handed (`realPath`), so a link put in its place is not
 * followed; a file that changed since is still read and said to have changed; a file that is gone is said to be gone.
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
  /** Its size or write time differ from the record's. */
  changed: boolean
}

const gone = (file: HandedFile): DomainRpcError =>
  new DomainRpcError('file_gone', `${file.name} is no longer there.`, { reason: 'gone' })

/** Where the record's path leads now, when that is still where it led when the file was handed. */
async function located(file: HandedFile): Promise<string | undefined> {
  let real: string
  try {
    real = await realpath(file.path)
  } catch {
    return undefined
  }
  return file.realPath && real !== file.realPath ? undefined : real
}

const changedSince = (file: HandedFile, size: number, mtime: Date): boolean =>
  size !== file.size || mtime.toISOString() !== file.modifiedAt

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

/**
 * What the file a record names is now (`HandedFileState`). For another computer (`guard`), a file in a place it may
 * never read is `unavailable`, whatever is there. Never throws.
 */
export async function handedFileState(file: HandedFile, guard?: PathGuard): Promise<HandedFileState> {
  if (protectedFrom(guard, file.path)) return 'unavailable'
  const real = await located(file)
  if (!real) return 'gone'
  if (protectedFrom(guard, real)) return 'unavailable'
  try {
    const now = await stat(real)
    if (!now.isFile()) return 'gone'
    return changedSince(file, now.size, now.mtime) ? 'changed' : 'ready'
  } catch {
    return 'gone'
  }
}

/**
 * Opens the file at its real path only as that plain file: not through a link put at the name since it was located
 * (`O_NOFOLLOW` where the system has it), and only when the open file is the one at the name.
 */
async function openReal(real: string): Promise<{ handle: FileHandle; size: number; mtime: Date } | undefined> {
  let handle: FileHandle
  try {
    handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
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
    return { handle, size: now.size, mtime: now.mtime }
  } catch {
    await handle.close().catch(() => undefined)
    return undefined
  }
}

const isPdf = (head: Buffer): boolean => head.subarray(0, 5).toString('latin1') === '%PDF-'

/**
 * `length` bytes from `offset` of the file a record names. A file over `HANDED_FILE_PREVIEW_BYTES` is read only in
 * pieces of at most `HANDED_FILE_LARGE_PIECE_BYTES`, as Save as… asks for them; a whole-file preview of one is refused,
 * as it is from a window from before Save as… read in pieces. A file written to while the piece is read is refused, so
 * a piece never carries bytes of one version under the size and write time of another. `guard`, for a call from
 * another computer, refuses what that computer may not read even so (a credentials folder of this one), and a record
 * from before `realPath` was kept, whose path can't be told from one a link now leads elsewhere.
 */
export async function readHandedFilePiece(file: HandedFile, offset: number, length: number, guard?: PathGuard): Promise<HandedFilePiece> {
  if (guard && !file.realPath)
    throw new DomainRpcError('file_refused', `${file.name} was handed over before Mousse kept where its path leads, so it opens only on its own computer.`, { reason: 'unchecked' })
  const refused = protectedFrom(guard, file.path)
  if (refused) throw refused
  const real = await located(file)
  if (!real) throw gone(file)
  guard?.resolve(dirname(real), basename(real), 'read')
  const opened = await openReal(real)
  if (!opened) throw gone(file)
  const { handle, size, mtime } = opened
  try {
    if (size > HANDED_FILE_PREVIEW_BYTES && length > HANDED_FILE_LARGE_PIECE_BYTES)
      throw new DomainRpcError('file_too_large', `${file.name} is too large to open from another computer.`, { size, limit: HANDED_FILE_PREVIEW_BYTES })
    if (offset > size) throw new DomainRpcError('invalid_params', 'offset is outside the file.')
    const head = Buffer.alloc(Math.min(16, size))
    if (head.length) await handle.read(head, 0, head.length, 0)
    const part = Buffer.alloc(Math.max(0, Math.min(length, size - offset)))
    const { bytesRead } = part.length ? await handle.read(part, 0, part.length, offset) : { bytesRead: 0 }
    const after = await handle.stat()
    if (after.size !== size || after.mtime.getTime() !== mtime.getTime())
      throw new DomainRpcError('file_changed', `${file.name} changed while it was read. Try again.`, { reason: 'changed' })
    return {
      mimeType: sniffImage(head) ?? (isPdf(head) ? 'application/pdf' : 'application/octet-stream'),
      size,
      mtimeMs: mtime.getTime(),
      offset,
      data: part.subarray(0, bytesRead).toString('base64'),
      // Changed before this read, since it was handed: still read, and said so.
      changed: changedSince(file, size, mtime)
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
