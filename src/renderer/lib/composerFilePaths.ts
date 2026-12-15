import { ipcErrorLine } from './errorText'
import { isIncognitoDraftKey } from '../../shared/incognitoChats'
import { isInlineCandidate } from './attachmentPreparation'
import { onIncognitoGone } from './incognitoIds'

/** What a thread's composer says when a message is longer than a thread takes. */
export const MESSAGE_TOO_LONG = 'This message is too long to send. Shorten it, or paste the long text so it goes as a file.'

/** What it says when pasted text, written into the message for a computer that takes no files, makes it too long. */
export const REMOTE_PASTE_TOO_LONG = 'This pasted text is too long for a thread on another computer.'

/** What it says when a message with files would answer a question of a thread on another computer. */
export const REMOTE_ANSWER_FILES = "A question on another computer can't be answered with files yet. Remove them, or skip the questions and send."

/** A file the composer holds: its bytes, or (given back from a queued message) only its path. */
interface ComposerFile {
  id: string
  file: File
  path?: string
  /** What the message calls the file, when not its file name. */
  label?: string
  /** An image sent as its path, not inline (`preparedSend`). */
  asPath?: boolean
}

/** An image the model receives inline (a vision payload, fitted at attach: `attachmentPreparation.ts`); every other file is sent as its path. */
export function sentInline(file: File): boolean {
  return isInlineCandidate(file)
}

/** The files sent as paths, not inline. */
export function fileAttachments<T extends ComposerFile>(files: readonly T[]): T[] {
  return files.filter((attached) => attached.asPath || attached.path !== undefined || !sentInline(attached.file))
}

/**
 * Each path-sent file's path on this computer, by attached id: its own path when it has one (dropped, picked, or
 * given back with a path), else a temporary copy written for the thread. Throws with a line to show when a file
 * can't be staged, after removing the copies it kept for the files before it.
 */
export async function composerFilePaths(files: readonly ComposerFile[], threadId: string | null | undefined): Promise<Map<string, string>> {
  const pending = fileAttachments(files)
  const paths = new Map<string, string>()
  if (!pending.length) return paths
  if (typeof window.mousse.threads.attachmentPath !== 'function') throw new Error('Restart Mousse to attach files.')
  for (const attached of pending) {
    if (attached.path) {
      paths.set(attached.id, attached.path)
      continue
    }
    try {
      paths.set(attached.id, await stagedPath(attached.file, threadId ?? null))
    } catch (error) {
      // The message does not go: the copies kept for the files before this one are removed again.
      discardComposerCopies(pending, threadId, paths)
      throw new Error(ipcErrorLine(error) || `${attached.file.name} couldn't be attached.`)
    }
  }
  return paths
}

/**
 * Drops the copies `composerFilePaths` kept (a picked or dropped file from outside the thread's folder is named by a
 * copy kept with the thread) for a message that was certainly not sent: each copy is removed, and a send again makes a
 * new one. A file's own path and a pasted file's temporary file are left alone. Call it only when the send is known
 * not to have gone; a send that may have arrived keeps its copies.
 */
export function discardComposerCopies(files: readonly ComposerFile[], threadId: string | null | undefined, paths: ReadonlyMap<string, string>): void {
  const discard = window.mousse?.threads?.discardAttachmentCopy as ((path: string) => Promise<boolean>) | undefined
  for (const attached of fileAttachments(files)) {
    if (attached.path) continue
    const path = paths.get(attached.id)
    const own = window.mousse?.fileDrag?.pathOf?.(attached.file)
    if (!path || !own || path === own) continue
    staged.get(attached.file)?.delete(threadId ?? '')
    if (typeof discard === 'function') void discard(path).catch(() => undefined)
  }
}

/**
 * Each file's path for a thread, asked once: a dropped or picked file answers its own path (no copy), a pasted one is
 * written to a temporary file. Kept by file while it is held, so staging at attach (`prestageImages`) is not done
 * again at send; a failed one is asked again.
 */
const staged = new WeakMap<File, Map<string, Promise<string>>>()
/**
 * The paths asked for each draft (`''` is the blank new chat): a chat made from it takes them into its own folder
 * (`adoptStagedFiles`), and an incognito draft left unsent removes them (`discardStagedFiles`).
 */
const stagedByDraft = new Map<string, Set<Promise<string>>>()
/** Paths moved or removed since they were asked: a file asked again is staged again. */
const retired = new WeakSet<Promise<string>>()

function stagedPath(file: File, threadId: string | null): Promise<string> {
  const byThread = staged.get(file) ?? new Map<string, Promise<string>>()
  staged.set(file, byThread)
  const key = threadId ?? ''
  let path = byThread.get(key)
  if (!path || retired.has(path)) {
    const stage = window.mousse.threads.attachmentPath as (file: File, threadId?: string | null) => Promise<string>
    // A new incognito chat has no thread yet: its files are written where the blank composer's are, kept by its own key.
    const asked = stage(file, isIncognitoDraftKey(threadId) ? null : threadId)
    path = asked
    byThread.set(key, asked)
    const forDraft = stagedByDraft.get(key) ?? new Set<Promise<string>>()
    stagedByDraft.set(key, forDraft.add(asked))
    asked.catch(() => {
      if (byThread.get(key) === asked) byThread.delete(key)
      forDraft.delete(asked)
    })
  }
  return path
}

/** The paths asked for a draft, taken from the registry; the files they name are the caller's to move or remove. */
async function takeDraftPaths(threadId: string | null | undefined): Promise<string[]> {
  const key = threadId ?? ''
  const asked = stagedByDraft.get(key)
  stagedByDraft.delete(key)
  if (!asked?.size) return []
  for (const path of asked) retired.add(path)
  const settled = await Promise.allSettled(asked)
  return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
}

/**
 * A chat made on send from a draft (the blank new chat, or an empty thread of another id): the files staged for that
 * draft move to the chat's own folder, which goes with the chat (an incognito chat's delete removes only that folder,
 * issue #3164). Answers the old path → new path of each file moved, for the message to name.
 */
export async function adoptStagedFiles(from: string | null | undefined, threadId: string): Promise<Map<string, string>> {
  const moved = new Map<string, string>()
  if ((from ?? '') === threadId) return moved
  const move = window.mousse?.threads?.moveStagedFiles as ((paths: string[], threadId: string) => Promise<string[]>) | undefined
  if (typeof move !== 'function' || !stagedByDraft.get(from ?? '')?.size) return moved
  const paths = await takeDraftPaths(from)
  if (!paths.length) return moved
  const now = await move(paths, threadId).catch(() => paths)
  const left: string[] = []
  paths.forEach((path, index) => {
    const after = now[index]
    if (after && after !== path) moved.set(path, after)
    else left.push(path)
  })
  // A file that could not be moved stays where it was: it is the chat's from now on, so the chat's discard removes it
  // (`discardStagedFiles`, when an incognito chat goes).
  if (left.length) {
    const forChat = stagedByDraft.get(threadId) ?? new Set<Promise<string>>()
    for (const path of left) forChat.add(Promise.resolve(path))
    stagedByDraft.set(threadId, forChat)
  }
  return moved
}

/** `text` naming each moved file where it is now (an `[Attached files: name (path)]` entry). */
export function withMovedFilePaths(text: string, moved: ReadonlyMap<string, string>): string {
  let out = text
  for (const [from, to] of moved) out = out.split(` (${from})`).join(` (${to})`)
  return out
}

/** An incognito draft thrown away unsent, or an incognito chat deleted: the files staged for it are removed at once. */
export function discardStagedFiles(threadId: string | null | undefined): void {
  const discard = window.mousse?.threads?.discardStagedFiles as ((paths: string[]) => Promise<void>) | undefined
  if (typeof discard !== 'function' || !stagedByDraft.get(threadId ?? '')?.size) return
  void takeDraftPaths(threadId).then((paths) => (paths.length ? discard(paths) : undefined)).catch(() => undefined)
}

// What is kept for an incognito chat, or a new chat with Incognito on, goes (`incognitoGone`): its staged files too.
onIncognitoGone((key) => discardStagedFiles(key))

/**
 * Writes the attached images that have no path of their own (pasted ones) to temporary files as they are attached,
 * so the send, which names every inline image's file as well, does not wait for it. Failures wait for the send,
 * which tries again and says why.
 */
export function prestageImages(files: readonly ComposerFile[], threadId: string | null | undefined): void {
  if (typeof window.mousse?.threads?.attachmentPath !== 'function') return
  for (const attached of files) {
    if (attached.path || attached.asPath || !sentInline(attached.file)) continue
    if (window.mousse.fileDrag?.pathOf?.(attached.file)) continue
    void stagedPath(attached.file, threadId ?? null).catch(() => undefined)
  }
}
