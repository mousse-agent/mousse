import { createHash, randomUUID } from 'node:crypto'
import { constants, statfsSync } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { MAX_STAGED_FILE_BYTES } from '../../shared/attachedFilesMarker'
import { attachmentFileName } from '../../shared/bots/personal/attachments'
import { ROUTED_STAGE_DISK_RESERVE_BYTES } from '../../shared/bridge/routed'
import { THREAD_ATTACHMENTS_FOLDER, THREAD_ATTACHMENTS_THREAD, THREAD_SENT_FILES_FOLDER } from '../../shared/bridge/threadFiles'
import { fsyncDirectorySync } from '../data/AtomicFs'
import { isInsidePath } from '../files/pathGuard'
import { sensitiveFolderContaining } from '../files/sensitiveFolders'
import { DomainRpcError } from '../protocol/domainRegistry'

/**
 * The files of a thread's messages, kept in its own folder: `<thread folder>/sent-files/mousse-attachments/<threadId>/
 * <hash>-<name>`. They go wherever the thread's folder goes (trash, restore, delete), so nothing has to know who uses
 * them and nothing cleans them up. This is the one place that copies a file into a thread.
 */

/** How much of a file is held in memory while it is copied. */
const PIECE_BYTES = 1024 * 1024
/** A file that keeps changing is read this many times; the last reading is kept (a log still being written). */
const READS = 3

/** Where a thread's files are, by its folder. The folder may not be there yet. */
export function threadFilesFolder(threadId: string, threadDir: string): string {
  if (!THREAD_ATTACHMENTS_THREAD.test(threadId)) throw new DomainRpcError('invalid_params', 'That thread takes no files.')
  return join(threadDir, THREAD_SENT_FILES_FOLDER, THREAD_ATTACHMENTS_FOLDER, threadId)
}

/**
 * That folder, made when it is not there. Each folder is made in the one before it, so the folder of a thread deleted
 * meanwhile is never made again, and one that is a link is refused: the files would go elsewhere.
 */
export async function makeThreadFilesFolder(threadId: string, threadDir: string): Promise<string> {
  const target = threadFilesFolder(threadId, threadDir)
  let folder = threadDir
  for (const name of [THREAD_SENT_FILES_FOLDER, THREAD_ATTACHMENTS_FOLDER, threadId]) {
    folder = join(folder, name)
    await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(folder)).isDirectory()) throw new Error('not a folder')
  }
  return target
}

/** Bytes free on the disk of `folder`; undefined when unreadable. */
export function diskFree(folder: string): number | undefined {
  try {
    const disk = statfsSync(folder)
    return disk.bavail * disk.bsize
  } catch {
    return undefined
  }
}

/** Whether the disk of `folder` keeps its reserve after `bytes` more. */
export const hasRoom = (folder: string, bytes: number): boolean => (diskFree(folder) ?? Infinity) - bytes >= ROUTED_STAGE_DISK_RESERVE_BYTES

async function* piecesOf(file: FileHandle, size: number): AsyncGenerator<Buffer> {
  for (let at = 0; at < size; ) {
    const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(PIECE_BYTES, size - at)), 0, undefined, at)
    if (!bytesRead) return
    yield buffer.subarray(0, bytesRead)
    at += bytesRead
  }
}

async function hashOf(path: string): Promise<string | undefined> {
  const file = await open(path, 'r').catch(() => undefined)
  if (!file) return undefined
  try {
    const hash = createHash('sha256')
    for await (const piece of piecesOf(file, (await file.stat()).size)) hash.update(piece)
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

/**
 * Writes `pieces` into `folder` as `<hash>-<name>`, readable by this user only, and returns where. On the disk before it
 * has its name, so a crash leaves at most a stray part. The name comes from the bytes: the same file sent again is the
 * copy already there (`made` false). A copy changed since (an agent edited it) is left alone, and the file gets a name of
 * its own.
 */
export async function keepCopy(folder: string, name: string, pieces: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<{ path: string; made: boolean }> {
  const part = join(folder, `.${randomUUID()}.part`)
  try {
    const hash = createHash('sha256')
    const file = await open(part, 'wx', 0o600)
    try {
      for await (const piece of pieces) {
        hash.update(piece)
        await file.writeFile(piece)
      }
      await file.sync()
    } finally {
      await file.close()
    }
    const digest = hash.digest('hex')
    let path = join(folder, `${digest.slice(0, 8)}-${name}`)
    if (await lstat(path).catch(() => undefined)) {
      if (await hashOf(path) === digest) {
        await rm(part, { force: true })
        return { path, made: false }
      }
      path = join(folder, `${randomUUID().slice(0, 8)}-${name}`)
    }
    await rename(part, path)
    fsyncDirectorySync(folder)
    return { path, made: true }
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Keeps an open file as it is now; undefined when it changed while it was read, unless this is the `last` reading. */
async function keepOpenFile(folder: string, name: string, file: FileHandle, last: boolean): Promise<string | undefined> {
  const before = await file.stat({ bigint: true })
  const { path, made } = await keepCopy(folder, name, piecesOf(file, Number(before.size)))
  const after = await file.stat({ bigint: true })
  if (last || (after.size === before.size && after.mtimeNs === before.mtimeNs)) return path
  if (made) await rm(path, { force: true })
  return undefined
}

/**
 * The path a message names for a file a person attached in a window here: a copy kept with the thread, so the file stays
 * when the original is moved, changed or cleaned away, and the thread's other devices can open it. These keep their own
 * path: a file in the folder the thread works in (`workspace`), which its agent is to change; one in a folder of sign-ins
 * and keys; one over `MAX_STAGED_FILE_BYTES`, or that would leave the disk under its reserve; anything that is not a
 * regular file; and one that can't be copied, so the message still goes. A file that is gone is refused.
 */
export async function keepAttachedFile(from: { threadId: string; threadDir: string; path: string; workspace?: string }): Promise<string> {
  const { threadId, threadDir, path } = from
  if (!THREAD_ATTACHMENTS_THREAD.test(threadId)) return path
  let file: FileHandle | undefined
  try {
    // Links are followed once, here: from now on it is this file, and what is copied is what was opened.
    const real = await realpath(path)
    for (const folder of [threadFilesFolder(threadId, threadDir), from.workspace])
      if (folder && isInsidePath(real, await realpath(folder).catch(() => folder))) return path
    if (sensitiveFolderContaining(real)) return path
    if (!(await lstat(real)).isFile()) return path
    file = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_STAGED_FILE_BYTES || !hasRoom(threadDir, info.size)) return path
    const folder = await makeThreadFilesFolder(threadId, threadDir)
    for (let read = 1; ; read += 1) {
      const kept = await keepOpenFile(folder, attachmentFileName(basename(path)), file, read === READS)
      if (kept) return kept
    }
  } catch (error) {
    if (!(await lstat(threadDir).catch(() => undefined))) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
    const code = (error as NodeJS.ErrnoException).code
    if (!file && (code === 'ENOENT' || code === 'ENOTDIR')) throw new DomainRpcError('file_not_found', `${basename(path)} is no longer on this computer.`)
    return path
  } finally {
    await file?.close()
  }
}
