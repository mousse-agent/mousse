import { ipcErrorLine } from './errorText'
import { errorCodeOf } from './threadSetup'
import { isInlineCandidate } from './attachmentPreparation'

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
  /** The file of an image that also goes inline (`preparedSend`). */
  alsoInline?: boolean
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
 * The path a message names for each path-sent file, by attached id. For a message to the thread `threadId` of this
 * computer it is the copy kept with the thread, or the file's own path when none is kept (`threads.keepAttachment`);
 * without a thread (a new chat, whose thread is made by its send) it is where the file is now. A file given back with a
 * path (from a queued message) keeps it. Throws with a line to show when a file is gone or can't be attached.
 */
export async function composerFilePaths(files: readonly ComposerFile[], threadId: string | null | undefined): Promise<Map<string, string>> {
  const paths = new Map<string, string>()
  for (const attached of fileAttachments(files)) {
    if (attached.path) {
      paths.set(attached.id, attached.path)
      continue
    }
    try {
      paths.set(attached.id, threadId ? await keptPath(attached, threadId) : await stagedPath(attached.file))
    } catch (error) {
      throw new Error(ipcErrorLine(error) || `${attached.file.name} couldn't be attached.`)
    }
  }
  return paths
}

/** `text` with each file named by its path in `to` instead of the one in `from`. */
export function withFilePaths(text: string, from: ReadonlyMap<string, string>, to: ReadonlyMap<string, string>): string {
  for (const [id, path] of from) text = text.replaceAll(` (${path})`, () => ` (${to.get(id) ?? path})`)
  return text
}

async function keptPath(attached: ComposerFile, threadId: string): Promise<string> {
  const { file } = attached
  const path = await stagedPath(file)
  try {
    const kept = await window.mousse.threads.keepAttachment(threadId, path)
    // The copy took the place of a pasted file's temporary one; the same file sent again is written, and found, again.
    if (kept !== path) staged.delete(file)
    return kept
  } catch (error) {
    if (errorCodeOf(error) !== 'file_not_found') throw error
    // The message has the image itself, so it goes without its file.
    if (window.mousse.fileDrag.pathOf(file)) {
      if (attached.alsoInline) return path
      throw error
    }
    // A pasted file whose temporary copy was cleaned away meanwhile: the composer still has its bytes.
    staged.delete(file)
    return await window.mousse.threads.keepAttachment(threadId, await stagedPath(file))
  }
}

/**
 * Where each file is on this computer: a dropped or picked one answers its own path, a pasted one is written to a
 * temporary file. Kept by file while it waits to be sent, so staging at attach (`prestageImages`) is not done again at
 * send; a failed one is asked again.
 */
const staged = new WeakMap<File, Promise<string>>()

function stagedPath(file: File): Promise<string> {
  let path = staged.get(file)
  if (!path) {
    path = window.mousse.threads.attachmentPath(file)
    staged.set(file, path)
    path.catch(() => { if (staged.get(file) === path) staged.delete(file) })
  }
  return path
}

/**
 * Writes the attached images that have no path of their own (pasted ones) to temporary files as they are attached,
 * so the send, which names every inline image's file as well, does not wait for it. Failures wait for the send,
 * which tries again and says why.
 */
export function prestageImages(files: readonly ComposerFile[]): void {
  for (const attached of files) {
    if (attached.path || attached.asPath || !sentInline(attached.file)) continue
    if (window.mousse.fileDrag.pathOf(attached.file)) continue
    void stagedPath(attached.file).catch(() => undefined)
  }
}
