import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isInsidePath } from '../../mms/files/pathGuard'
import { attachmentFileName, attachmentTooLargeText } from '../../shared/bots/personal/attachments'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../shared/bots/personal/methods'
import { MAX_STAGED_FILE_BYTES, stagedFileTooLargeText } from '../../shared/attachedFilesMarker'

/** Where pasted files wait in the temporary folder until their message is sent; the service copies them then. */
const PASTED_FOLDER = 'mousse-pasted'
const KEEP_MS = 24 * 60 * 60 * 1000

/** The largest file each composer takes by pasting, and what it says of a larger one. */
const LIMITS = {
  bot: { max: MAX_BOT_CHAT_ATTACHMENT_BYTES, tooLarge: (name: string) => attachmentTooLargeText(name) },
  thread: { max: MAX_STAGED_FILE_BYTES, tooLarge: stagedFileTooLargeText }
}

/** Removes what earlier pastes left in `root` more than a day ago. Best effort. */
async function sweep(root: string, now: number): Promise<void> {
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    const path = join(root, entry)
    const info = await stat(path).catch(() => undefined)
    if (info && now - info.mtimeMs > KEEP_MS) await rm(path, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Writes a file pasted into a bot's or a thread's composer (it has no path on this computer) to
 * `<temp>/mousse-pasted/<id>/<name>` and returns that path, so it is sent like a picked file: the service copies it into
 * the bot's files folder, or the thread's own folder. The request comes from the renderer: only a string name and bytes
 * up to the composer's limit are taken.
 */
export async function stagePastedFile(temp: string, composer: unknown, name: unknown, bytes: unknown, now = Date.now()): Promise<string> {
  if (composer !== 'bot' && composer !== 'thread') throw new Error('A pasted file needs a bot or a thread.')
  const { max, tooLarge } = LIMITS[composer]
  if (typeof name !== 'string' || !name.trim() || name.length > 256) throw new Error('A pasted file needs a name.')
  const data = bytes instanceof Uint8Array ? bytes : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null
  if (!data) throw new Error('A pasted file needs its bytes.')
  if (data.byteLength > max) throw new Error(tooLarge(name))
  const root = join(temp, PASTED_FOLDER)
  await sweep(root, now)
  const folder = join(root, randomUUID())
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const path = join(folder, attachmentFileName(name))
  await writeFile(path, data, { flag: 'wx', mode: 0o600 })
  return path
}

/** Removes a pasted file from the temporary folder once it is kept elsewhere; any other file is left alone. */
export async function dropPastedFile(temp: string, path: string): Promise<void> {
  if (isInsidePath(dirname(dirname(path)), join(temp, PASTED_FOLDER))) await rm(dirname(path), { recursive: true, force: true }).catch(() => undefined)
}
