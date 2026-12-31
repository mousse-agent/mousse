import { randomUUID } from 'node:crypto'
import { realpath, stat, type FileHandle } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import {
  handedFileType,
  MAX_HANDED_FILE_CAPTION_CHARS,
  MAX_HANDED_FILE_NAME_CHARS,
  MAX_HANDED_FILE_PATH_CHARS,
  MAX_HANDED_FILES,
  type FileRecord,
  type HandedFile
} from '../../shared/handedFiles'
import { keepShownFile, openPlain } from '../threadFiles/keepCopy'

/**
 * The check behind `files_attach` (docs/plans/handed-files.md): each file the model names is opened for reading, must be
 * a regular file, and must fit on the reply. What passes is copied into the thread's folder and becomes a record; what
 * doesn't is named with its reason, so the model is never told the person sees a file they don't. The answer comes once
 * the copies are on disk, so the model may delete its file, or its worktree, right after.
 */

export interface HandedFilesAnswer {
  attached: Array<{ id: string; name: string; size: number }>
  refused: Array<{ path: string; reason: string }>
}

export class HandedFilesArgumentsError extends Error {}

/** The line the model reads with what was attached: where the files show, and not to paste their paths. */
export const HANDED_FILES_SHOWN_TEXT = 'Shown to the person under your reply. Refer to them by name; don\'t paste their paths.'

/** How many first bytes tell a file's type. */
const HEAD_BYTES = 16

export interface Wanted { path: string; name?: string; caption?: string }

export function wantedFiles(args: Record<string, unknown>): Wanted[] {
  const files = args.files
  if (!Array.isArray(files) || files.length === 0) throw new HandedFilesArgumentsError('files must list one or more files, each with its path.')
  if (files.length > MAX_HANDED_FILES) throw new HandedFilesArgumentsError(`A reply holds at most ${MAX_HANDED_FILES} files.`)
  return files.map((file): Wanted => {
    if (typeof file !== 'object' || file === null) throw new HandedFilesArgumentsError('Each file is an object with its path.')
    const { path, name, caption } = file as Record<string, unknown>
    if (typeof path !== 'string' || !path.trim()) throw new HandedFilesArgumentsError('Each file needs its path.')
    if (path.length > MAX_HANDED_FILE_PATH_CHARS) throw new HandedFilesArgumentsError(`A path is at most ${MAX_HANDED_FILE_PATH_CHARS} characters.`)
    if (name !== undefined && typeof name !== 'string') throw new HandedFilesArgumentsError('name is text.')
    if (caption !== undefined && typeof caption !== 'string') throw new HandedFilesArgumentsError('caption is text.')
    return { path, ...(name?.trim() ? { name: name.trim() } : {}), ...(caption?.trim() ? { caption: caption.trim() } : {}) }
  })
}

/**
 * Opens the file at `path`, reads its first bytes and keeps it in `threadDir`: its record, or why it can't be read.
 * `keeps` says by those bytes and its size whether it is copied; always without it. `headBytes`: how many it reads.
 */
export async function recordFile(path: string, name: string, threadDir: string | undefined, keeps?: (head: Buffer, size: number) => boolean, headBytes = HEAD_BYTES): Promise<{ record: FileRecord; head: Buffer } | string> {
  let handle: FileHandle
  let real: string
  try {
    // Looked at before it is opened, and opened without waiting (where the system can), so a pipe never holds the call.
    const found = await stat(path)
    if (found.isDirectory()) return 'That is a folder. Attach the files in it instead.'
    if (!found.isFile()) return 'That is not a regular file.'
    // Links are followed once, here. Kept so a later read can tell the path still leads to this file, not to one a link
    // swapped in (`read.ts`).
    real = await realpath(path)
    handle = await openPlain(real)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'There is no file at that path.'
    if (code === 'EISDIR') return 'That is a folder. Attach the files in it instead.'
    return 'That file can\'t be opened for reading.'
  }
  try {
    // What was opened is checked again: something else may have taken the path since it was looked at.
    const opened = await handle.stat()
    if (opened.isDirectory()) return 'That is a folder. Attach the files in it instead.'
    if (!opened.isFile()) return 'That is not a regular file.'
    const head = Buffer.alloc(Math.min(headBytes, opened.size))
    if (head.length) await handle.read(head, 0, head.length, 0)
    const copy = threadDir && (keeps?.(head, opened.size) ?? true) ? await keepShownFile(threadDir, handle, path, real) : undefined
    const { size, mtime } = copy?.was ?? opened
    return { head, record: { name, path, size, modifiedAt: mtime.toISOString(), realPath: real, ...(copy ? { kept: copy.kept } : {}) } }
  } catch {
    return 'That file can\'t be read.'
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** The record of a file the model hands over, or why it can't be. */
async function recordOf(path: string, wanted: Wanted, newId: () => string, threadDir: string | undefined): Promise<HandedFile | string> {
  const kept = await recordFile(path, (wanted.name ?? basename(path)).slice(0, MAX_HANDED_FILE_NAME_CHARS), threadDir)
  if (typeof kept === 'string') return kept
  return {
    id: newId(), ...kept.record, type: handedFileType(basename(path), kept.head),
    ...(wanted.caption ? { caption: wanted.caption.slice(0, MAX_HANDED_FILE_CAPTION_CHARS) } : {})
  }
}

/**
 * Checks a `files_attach` call against the files the reply already holds (`held`). A relative path is read from `folder`
 * (the one the thread works in), and refused without one. Copies are kept in `threadDir`, the thread's own folder. Throws `HandedFilesArgumentsError` for arguments that name no files.
 */
export async function checkHandedFiles(
  args: Record<string, unknown>,
  input: { folder?: string; threadDir?: string; held: readonly HandedFile[]; newId?: () => string }
): Promise<{ files: HandedFile[]; answer: HandedFilesAnswer }> {
  const newId = input.newId ?? (() => `hf_${randomUUID()}`)
  const files: HandedFile[] = []
  const answer: HandedFilesAnswer = { attached: [], refused: [] }
  const taken = new Set(input.held.map((file) => file.path))
  for (const wanted of wantedFiles(args)) {
    const refuse = (reason: string) => { answer.refused.push({ path: wanted.path, reason }) }
    if (!isAbsolute(wanted.path) && !input.folder) { refuse('Give the file\'s full path.'); continue }
    const path = resolve(input.folder ?? '', wanted.path)
    if (taken.has(path)) { refuse('That file is already attached to this reply.'); continue }
    if (input.held.length + files.length >= MAX_HANDED_FILES) { refuse(`This reply already holds ${MAX_HANDED_FILES} files.`); continue }
    const record = await recordOf(path, wanted, newId, input.threadDir)
    if (typeof record === 'string') { refuse(record); continue }
    taken.add(path)
    files.push(record)
    answer.attached.push({ id: record.id, name: record.name, size: record.size })
  }
  return { files, answer }
}
