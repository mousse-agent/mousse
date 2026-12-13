import { constants, mkdirSync, rmSync, statSync, statfsSync } from 'node:fs'
import { copyFile, link } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { ROUTED_STAGE_DISK_RESERVE_BYTES } from '../../../shared/bridge/routed'
import { shownBytes } from '../../bridge/routed/staging'
import { attachmentFileName, attachmentTooLargeText } from '../../../shared/bots/personal/attachments'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES, type BotChatAttachment } from '../../../shared/bots/personal/methods'
import { REMOTE_BOT_SENT_FILE_BYTES } from '../../../shared/bots/personal/remoteFiles'
import { BotEngineError } from '../activation/BotEngine'

/**
 * A file of a chat message. `held`: a file this computer holds for the message itself, never one of the owner's (a file
 * another device sent with it, `bots.send.open`), set only here, never from a call: each byte was checked as it arrived,
 * it may be as large as `REMOTE_BOT_SENT_FILE_BYTES`, and the bot's copy is a link to it, made at once however large it
 * is, since its holder lets go of it once the message is kept.
 */
export type BotChatFile = BotChatAttachment & { held?: true }

/** A file copied for the bot: the name the owner gave it and where its copy is. */
export interface SavedBotAttachment {
  name: string
  path: string
}

function day(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** Refuses the message when a file is gone, is a folder, or is over the size limit; nothing is copied then. */
function checkAttachment(file: BotChatFile): void {
  let stat
  try {
    stat = statSync(file.path)
  } catch {
    throw new BotEngineError('bot_attachment_refused', `${file.name} is no longer there.`)
  }
  if (stat.isDirectory()) throw new BotEngineError('bot_attachment_refused', `${file.name} is a folder. Attach the files in it instead.`)
  if (!stat.isFile()) throw new BotEngineError('bot_attachment_refused', `${file.name} is not a file.`)
  const limit = file.held ? REMOTE_BOT_SENT_FILE_BYTES : MAX_BOT_CHAT_ATTACHMENT_BYTES
  if (stat.size > limit) throw new BotEngineError('bot_attachment_refused', attachmentTooLargeText(file.name, limit))
}

/**
 * Puts `file` at `path`, never over a file there: a held file is linked (no byte is read or written, so a long video
 * takes no longer than a word), and copied only where the disk can't link it; the owner's own files are copied, so the
 * bot never changes them.
 */
async function place(file: BotChatFile, path: string, freeBytes: (folder: string) => number | undefined): Promise<void> {
  if (file.held) {
    try {
      await link(file.path, path)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error
    }
    // The disk can't link it: the copy may be as large as a held file, so the disk must keep its reserve after it.
    const free = freeBytes(dirname(path))
    if (free !== undefined && free - statSync(file.path).size < ROUTED_STAGE_DISK_RESERVE_BYTES)
      throw new BotEngineError(
        'storage_full',
        `The computer has ${shownBytes(free)} free, which isn't enough for this. Free up some space there and send it again.`
      )
  }
  await copyFile(file.path, path, constants.COPYFILE_EXCL)
}

/** Bytes free on the disk of `folder`; undefined when unreadable. */
function diskFree(folder: string): number | undefined {
  try {
    const disk = statfsSync(folder)
    return disk.bavail * disk.bsize
  } catch {
    return undefined
  }
}

/**
 * Copies the files of one chat message into the bot's files folder, under `attachments/<date>/` (a held file is
 * linked there, `place`), so the bot reads them with the files folder its grant always holds, and never needs the
 * folder the owner keeps them in. A name already taken that day gets " (2)", " (3)", … before its extension;
 * nothing is overwritten.
 */
export async function copyBotAttachments(
  filesFolder: string,
  files: readonly BotChatFile[],
  now: number,
  freeBytes: (folder: string) => number | undefined = diskFree
): Promise<SavedBotAttachment[]> {
  for (const file of files) checkAttachment(file)
  const folder = join(filesFolder, 'attachments', day(now))
  const saved: SavedBotAttachment[] = []
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    for (const file of files) {
      const name = attachmentFileName(file.name)
      const ext = extname(name)
      const stem = name.slice(0, name.length - ext.length)
      for (let copy = 1; ; copy += 1) {
        const path = join(folder, copy === 1 ? name : `${stem} (${copy})${ext}`)
        try {
          await place(file, path, freeBytes)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
          throw error
        }
        saved.push({ name: file.name, path })
        break
      }
    }
  } catch (error) {
    removeBotAttachments(saved)
    if (error instanceof BotEngineError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new BotEngineError('storage_full', 'I can\'t save your files. Free some disk space.')
    throw new BotEngineError('bot_attachment_refused', `I can't save your files: ${(error as Error).message}`)
  }
  return saved
}

/** Removes copies `copyBotAttachments` made for a message that was never recorded. */
export function removeBotAttachments(saved: readonly SavedBotAttachment[]): void {
  for (const file of saved) rmSync(file.path, { force: true })
}
