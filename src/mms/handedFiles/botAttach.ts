import { constants } from 'node:fs'
import { mkdir, open, realpath, rm, type FileHandle } from 'node:fs/promises'
import { basename, extname, join, relative, isAbsolute } from 'node:path'
import type { BotAuthority } from '../../shared/bots/personal/authority'
import { attachmentFileName } from '../../shared/bots/personal/attachments'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../shared/bots/personal/methods'
import { MAX_HANDED_FILE_NAME_CHARS } from '../../shared/handedFiles'
import { openReadChecked, type BotFileRefusal, type BotFileUnusable } from '../bots/files/BotFileAccess'
import { keepToolFiles, toolFilesRoom, MAX_FILES_PER_MESSAGE, type KeptImage } from '../bots/chat/toolImages'
import { pathOf, refusalText, scopeOf } from '../run/mcp/appTools/botFiles'
import { wantedFiles, type HandedFilesAnswer } from './attach'

/**
 * `files_attach` in a bot's turn (docs/plans/handed-files.md, slice 2). Every file a bot hands its owner lives in its files
 * folder, so the owner's other devices read it as they read its pictures (`bots.chat.file`), and one from the turn's
 * scratch folder outlives the turn: a file already in the folder is handed as it is; any other file the bot may read (its
 * scratch folder, a folder its owner allowed) is copied to `sent/<date>/` first. The activation's next message carries
 * them (`keepToolFiles`), as it carries a tool's pictures.
 */

/** The largest file a bot hands over: as large as a file its owner sends it. */
export const MAX_BOT_HANDED_FILE_BYTES = MAX_BOT_CHAT_ATTACHMENT_BYTES

/** The line the bot reads with what was attached. */
export const BOT_HANDED_FILES_SHOWN_TEXT = 'Your owner sees these under your next message. Refer to them by name; don\'t paste their paths.'

const TOOL = 'files_attach'
const COPY_CHUNK = 1024 * 1024

const day = (now: Date) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

function inside(folder: string, path: string): boolean {
  const rel = relative(folder, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function unusableReason(unusable: BotFileUnusable['unusable']): string {
  switch (unusable) {
    case 'missing': return 'There is no file at that path.'
    case 'folder': return 'That is a folder. Attach the files in it instead.'
    case 'linked': return 'That file has other names on this computer (a hard link), so it can\'t be handed over.'
    default: return 'That is not a regular file.'
  }
}

/** Copies the open file into `folder` under `name`, never over a file already there (" (2)", " (3)", …). */
async function copyInto(handle: FileHandle, size: number, folder: string, name: string): Promise<string> {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let copy = 1; ; copy += 1) {
    const path = join(folder, copy === 1 ? name : `${stem} (${copy})${ext}`)
    let out: FileHandle
    try {
      out = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try {
      const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK, Math.max(size, 1)))
      // Read to the size it had when opened: a file still growing is copied as it was.
      for (let at = 0; at < size;) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - at), at)
        if (!bytesRead) break
        await out.write(chunk, 0, bytesRead)
        at += bytesRead
      }
      await out.close()
      return path
    } catch (error) {
      await out.close().catch(() => undefined)
      await rm(path, { force: true }).catch(() => undefined)
      throw error
    }
  }
}

/** Checks, copies where needed and keeps each file a bot's `files_attach` call names. */
export async function attachBotFiles(args: Record<string, unknown>, bot: BotAuthority, now: Date = new Date()): Promise<HandedFilesAnswer> {
  const wanted = wantedFiles(args)
  const answer: HandedFilesAnswer = { attached: [], refused: [] }
  const scope = scopeOf(bot)
  const folder = bot.workspace?.files
  if (!scope || !folder) {
    for (const file of wanted) answer.refused.push({ path: file.path, reason: 'You have no files folder, so no file can be handed over.' })
    return answer
  }
  const ownFolder = await realpath(folder).catch(() => folder)
  const kept: KeptImage[] = []
  const taken = new Set<string>()
  for (const file of wanted) {
    const refuse = (reason: string) => { answer.refused.push({ path: file.path, reason }) }
    const given = pathOf(TOOL, file.path)
    if ('refused' in given) { refuse(given.refused.text); continue }
    if (toolFilesRoom(bot.activationId) - kept.length <= 0) { refuse(`Your next message already holds ${MAX_FILES_PER_MESSAGE} files.`); continue }
    const opened = await openReadChecked(scope, given.path)
    if ('unusable' in opened) { refuse(unusableReason(opened.unusable)); continue }
    if ('ok' in opened) { refuse(refusalText(TOOL, given.path, 'read', opened as BotFileRefusal)); continue }
    try {
      if (taken.has(opened.real)) { refuse('That file is already attached.'); continue }
      if (opened.size > MAX_BOT_HANDED_FILE_BYTES) { refuse(`That file is larger than ${MAX_BOT_HANDED_FILE_BYTES / 1024 / 1024} MB. Tell your owner where it is in words.`); continue }
      const path = inside(ownFolder, opened.real)
        ? opened.real
        : await copyInto(opened.handle, opened.size, join(ownFolder, 'sent', day(now)), attachmentFileName(basename(opened.real)))
      taken.add(opened.real)
      const name = (file.name ?? basename(path)).slice(0, MAX_HANDED_FILE_NAME_CHARS)
      kept.push({ name, path })
      answer.attached.push({ id: path, name, size: opened.size })
    } catch {
      refuse('That file could not be saved in your files folder.')
    } finally {
      await opened.handle.close().catch(() => undefined)
    }
  }
  keepToolFiles(bot.activationId, kept)
  return answer
}

/** Calls of one activation, checked one at a time, so two at once never go past what its next message holds. */
const attaching = new Map<string, Promise<unknown>>()

/** `attachBotFiles` for a call of `bot`'s turn, after the calls of its activation before it. */
export function attachBotFilesInTurn(args: Record<string, unknown>, bot: BotAuthority): Promise<HandedFilesAnswer> {
  const before = attaching.get(bot.activationId) ?? Promise.resolve()
  const checked = before.then(() => attachBotFiles(args, bot))
  const settled = checked.catch(() => undefined)
  attaching.set(bot.activationId, settled)
  void settled.then(() => { if (attaching.get(bot.activationId) === settled) attaching.delete(bot.activationId) })
  return checked
}
