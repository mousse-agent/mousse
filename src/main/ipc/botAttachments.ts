import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { keepThreadFiles } from '../../mms/bridge/routed/threadFiles'
import { attachmentFileName, attachmentTooLargeText } from '../../shared/bots/personal/attachments'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../shared/bots/personal/methods'
import { MAX_STAGED_FILE_BYTES, stagedFileTooLargeText } from '../../shared/attachedFilesMarker'
import { THREAD_ATTACHMENTS_FOLDER, THREAD_ATTACHMENTS_KEEP_MS, THREAD_ATTACHMENTS_THREAD } from '../../shared/bridge/threadFiles'
import { REMOTE_BOT_FILE_BYTES } from '../../shared/bots/personal/remoteFiles'

const DAY_MS = 24 * 60 * 60 * 1000
/** How long a pasted file waits in the temporary folder; the service has copied it long before. */
const BOT_KEEP_MS = DAY_MS
/**
 * A thread's agent reads a pasted file where it was staged, so it stays a week after the thread's last paste. Files
 * another device sends with a message are kept in the same folder, for as long (`bridge/routed/threadFiles.ts`).
 */
const THREAD_KEEP_MS = THREAD_ATTACHMENTS_KEEP_MS
/** A thread id as a folder name: nothing that leaves the folder. */
const THREAD_FOLDER = THREAD_ATTACHMENTS_THREAD

/** Removes what earlier pastes left in `root` more than `keepMs` ago. Best effort. */
function sweep(root: string, now: number, keepMs: number): void {
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(root, entry)
    try {
      if (now - statSync(path).mtimeMs > keepMs) rmSync(path, { recursive: true, force: true })
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

/** A pasted file's name and bytes as the renderer sent them: a string name, and bytes up to `max`. */
function pasted(name: unknown, bytes: unknown, max: number, tooLarge: (name: string) => string): { name: string; data: Uint8Array } {
  if (typeof name !== 'string' || !name.trim() || name.length > 256) throw new Error('A pasted file needs a name.')
  const data = bytes instanceof Uint8Array ? bytes : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null
  if (!data) throw new Error('A pasted file needs its bytes.')
  if (data.byteLength > max) throw new Error(tooLarge(name))
  return { name, data }
}

/**
 * Writes a file pasted into a bot's composer (it has no path on this computer) to
 * `<temp>/mousse-bot-attachments/<id>/<name>` and returns that path, so `bots.chat.send` names it
 * like a picked file; the service then copies it into the bot's files folder. The request comes from
 * the renderer: only a string name and bytes up to the attachment limit are taken.
 */
export function stageBotAttachment(temp: string, name: unknown, bytes: unknown, now = Date.now()): string {
  const file = pasted(name, bytes, MAX_BOT_CHAT_ATTACHMENT_BYTES, attachmentTooLargeText)
  const root = join(temp, 'mousse-bot-attachments')
  sweep(root, now, BOT_KEEP_MS)
  const folder = join(root, randomUUID())
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const path = join(folder, attachmentFileName(file.name))
  writeFileSync(path, file.data, { flag: 'wx', mode: 0o600 })
  return path
}

/**
 * Writes a file pasted into a thread's composer (it has no path on this computer) to
 * `<temp>/mousse-attachments/<thread>/<unique>-<name>` and returns that path, which the message names for the
 * thread's agent. A message for a thread not made yet uses `new`. Thread folders untouched for a week are removed.
 */
export async function stageThreadAttachment(temp: string, threadId: unknown, name: unknown, bytes: unknown, now = Date.now()): Promise<string> {
  const file = pasted(name, bytes, MAX_STAGED_FILE_BYTES, stagedFileTooLargeText)
  const thread = threadId === undefined || threadId === null || threadId === '' ? 'new' : threadId
  if (typeof thread !== 'string' || !THREAD_FOLDER.test(thread)) throw new Error('A pasted file needs a thread.')
  const root = join(temp, THREAD_ATTACHMENTS_FOLDER)
  sweep(root, now, THREAD_KEEP_MS)
  const folder = join(root, thread)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const path = join(folder, `${randomUUID().slice(0, 8)}-${attachmentFileName(file.name)}`)
  await writeFile(path, file.data, { flag: 'wx', mode: 0o600 })
  return path
}

/**
 * The real path of a file staged for a thread's composer: one directly in a thread's (or `new`'s) folder under
 * `<temp>/mousse-attachments`. Undefined for any other path, so nothing outside that folder is moved or removed.
 */
async function stagedFile(temp: string, path: unknown): Promise<string | undefined> {
  if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0') || !isAbsolute(path)) return undefined
  const root = await realpath(join(temp, THREAD_ATTACHMENTS_FOLDER)).catch(() => undefined)
  const real = await realpath(path).catch(() => undefined)
  if (!root || !real) return undefined
  const parts = relative(root, real).split(sep)
  if (parts.length !== 2 || !THREAD_FOLDER.test(parts[0]!) || !parts[1] || parts[1] === '..') return undefined
  return (await stat(real).catch(() => undefined))?.isFile() ? real : undefined
}

/**
 * Moves files staged before their chat had an id (under `new`, or the empty thread shown when it was made) into the
 * chat's own folder, which goes with the chat (an incognito chat's delete removes it). Answers each path where its
 * file is now, in order: the old path when it was not a staged file, is there already, or could not be moved.
 */
export async function moveStagedFiles(temp: string, paths: unknown, threadId: unknown): Promise<string[]> {
  if (!Array.isArray(paths) || paths.length > 200 || !paths.every((path) => typeof path === 'string')) throw new Error('Staged files need their paths.')
  if (typeof threadId !== 'string' || !THREAD_FOLDER.test(threadId)) return paths
  const folder = join(temp, THREAD_ATTACHMENTS_FOLDER, threadId)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const realFolder = await realpath(folder)
  return Promise.all(paths.map(async (path) => {
    const real = await stagedFile(temp, path)
    if (!real || dirname(real) === realFolder) return path
    const target = join(folder, basename(real))
    if (await stat(target).then(() => true, () => false)) return path
    return rename(real, target).then(() => target, () => path)
  }))
}

/** Removes files staged for a draft that is thrown away unsent (an incognito one left). Any other path is left alone. */
export async function discardStagedFiles(temp: string, paths: unknown): Promise<void> {
  if (!Array.isArray(paths) || paths.length > 200) throw new Error('Staged files need their paths.')
  await Promise.all(paths.map(async (path) => {
    const real = await stagedFile(temp, path)
    if (real) await rm(real, { force: true }).catch(() => undefined)
  }))
}

/** What `keepAttachedFile` asks of the service. */
export interface KeepAttachedFileDeps {
  /** The system's temporary folder. */
  temp: string
  /** The folder the thread works in (its project's, or its worktree), or undefined when it has none. Throws for a thread not known here. */
  workspace(threadId: string): Promise<string | undefined>
  now?: number
}

/**
 * The copies `keepAttachedFile` made in this run of the app. Only these can be discarded (`discardKeptFile`): never a
 * pasted file, a file another device sent, or a file outside the attachment folder.
 */
const keptCopies = new Set<string>()

/** True when the real path `path` is the real folder `folder` or inside it. */
function insideFolder(folder: string, path: string): boolean {
  const rel = relative(folder, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * The path a message names for a file picked or dropped into a thread's composer here. A file outside the thread's
 * folder, up to what another device may read (`REMOTE_BOT_FILE_BYTES`), is copied into the thread's attachment folder
 * (`keepThreadFiles`), where the thread's other devices can open it and where it outlives a temporary file; the copy's
 * path is returned. Every other file keeps its own path: one in the thread's folder, a larger one, one already in the
 * attachment folder, one for a thread not made yet or on another computer, and any file whose copy fails, so the
 * message still goes.
 */
export async function keepAttachedFile(deps: KeepAttachedFileDeps, threadId: unknown, path: unknown): Promise<string> {
  if (typeof path !== 'string' || !path || path.length > 4096 || path.includes('\0') || !isAbsolute(path)) throw new Error('An attached file needs its path.')
  if (typeof threadId !== 'string' || !THREAD_FOLDER.test(threadId)) return path
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > REMOTE_BOT_FILE_BYTES) return path
    const real = await realpath(path)
    const root = join(deps.temp, THREAD_ATTACHMENTS_FOLDER)
    const realRoot = await realpath(root).catch(() => undefined)
    if (realRoot && insideFolder(realRoot, real)) return path
    const folder = await deps.workspace(threadId)
    if (folder && insideFolder(await realpath(folder), real)) return path
    const bytes = await readFile(real)
    if (bytes.byteLength > REMOTE_BOT_FILE_BYTES) return path
    const kept = await keepThreadFiles(threadId, [{ name: attachmentFileName(basename(path)), bytes }], { root, now: deps.now ?? Date.now() })
    const copy = kept.entries[0]?.path
    if (!copy) return path
    keptCopies.add(copy)
    return copy
  } catch {
    return path
  }
}

/**
 * Removes a copy `keepAttachedFile` made, for a message that was certainly not sent. True when it was one of those
 * copies; anything else is left alone and answers false.
 */
export async function discardKeptFile(path: unknown): Promise<boolean> {
  if (typeof path !== 'string' || !keptCopies.has(path)) return false
  keptCopies.delete(path)
  await rm(path, { force: true }).catch(() => undefined)
  return true
}
