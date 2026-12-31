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
import { piecesOf } from '../threadFiles/keepCopy'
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
export const BOT_HANDED_FILES_SHOWN_TEXT = 'Your owner sees these under your next message. Use names in chat. For separate requests, link each attached id to its item with item_save links.'

const TOOL = 'files_attach'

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

/** A link where `sent/` or its day's folder should be: a copy written there would land outside the files folder. */
class OutsideFilesFolder extends Error {}

/** Writes all of `bytes` to `out`, however many writes it takes; a write that makes no progress is an error. */
async function writeAll(out: FileHandle, bytes: Buffer): Promise<void> {
  for (let done = 0; done < bytes.length;) {
    const { bytesWritten } = await out.write(bytes, done, bytes.length - done)
    if (bytesWritten <= 0) throw new Error('The copy stopped being written.')
    done += bytesWritten
  }
}

/**
 * Copies the open file into the folder `parts` names inside the real files folder `ownFolder` (`sent/<date>`) under
 * `name`, never over a file already there (" (2)", " (3)", …). Each folder on the way is made and its real path checked to
 * be inside `ownFolder` before the next is made in it, so a `sent` folder that is a link to elsewhere gets nothing.
 */
async function copyInto(handle: FileHandle, size: number, ownFolder: string, parts: readonly string[], name: string): Promise<string> {
  let real = ownFolder
  for (const part of parts) {
    const next = join(real, part)
    await mkdir(next, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
    real = await realpath(next)
    if (!inside(ownFolder, real)) throw new OutsideFilesFolder()
  }
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let copy = 1; ; copy += 1) {
    const path = join(real, copy === 1 ? name : `${stem} (${copy})${ext}`)
    let out: FileHandle
    try {
      out = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try {
      for await (const piece of piecesOf(handle, size)) await writeAll(out, piece)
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
  const waiting = bot.waitingFiles
  if (!scope || !folder || !waiting) {
    for (const file of wanted) answer.refused.push({ path: file.path, reason: 'You have no files folder, so no file can be handed over.' })
    return answer
  }
  // Its real path is what every copy is checked against, so the folder is made first if this is its first file.
  await mkdir(folder, { recursive: true, mode: 0o700 }).catch(() => undefined)
  const ownFolder = await realpath(folder).catch(() => folder)
  const ready: Array<{ asked: string; file: KeptImage; size: number; copied: boolean; source: string }> = []
  const taken = new Set<string>()
  const full = `Your next message already holds ${MAX_FILES_PER_MESSAGE} files.`
  for (const file of wanted) {
    const refuse = (reason: string) => { answer.refused.push({ path: file.path, reason }) }
    const given = pathOf(TOOL, file.path)
    if ('refused' in given) { refuse(given.refused.text); continue }
    if (toolFilesRoom(waiting) - ready.length <= 0) { refuse(full); continue }
    const opened = await openReadChecked(scope, given.path)
    if ('unusable' in opened) { refuse(unusableReason(opened.unusable)); continue }
    if ('ok' in opened) { refuse(refusalText(TOOL, given.path, 'read', opened as BotFileRefusal)); continue }
    try {
      // Named twice in this call, or by an earlier call of this activation: it shows once either way.
      if (taken.has(opened.real) || waiting.read().some((entry) => entry.path === opened.real || entry.source === opened.real)) { refuse('That file is already attached.'); continue }
      if (opened.size > MAX_BOT_HANDED_FILE_BYTES) { refuse(`That file is larger than ${MAX_BOT_HANDED_FILE_BYTES / 1024 / 1024} MB. Tell your owner where it is in words.`); continue }
      const own = inside(ownFolder, opened.real)
      const path = own ? opened.real : await copyInto(opened.handle, opened.size, ownFolder, ['sent', day(now)], attachmentFileName(basename(opened.real)))
      taken.add(opened.real)
      ready.push({ asked: file.path, file: { name: (file.name ?? basename(path)).slice(0, MAX_HANDED_FILE_NAME_CHARS), path }, size: opened.size, copied: !own, source: opened.real })
    } catch (error) {
      refuse(error instanceof OutsideFilesFolder
        ? 'Your files folder\'s sent folder leads outside it, so nothing was copied there.'
        : 'That file could not be saved in your files folder.')
    } finally {
      await opened.handle.close().catch(() => undefined)
    }
  }
  // Room is decided again as the files are kept: pictures a tool handed the turn while these were copied count too.
  let kept: KeptImage[]
  try {
    kept = keepToolFiles(waiting, ready.map((entry) => ({ ...entry.file, ...(entry.copied ? { source: entry.source } : {}) })))
  } catch {
    // The turn ended or the files could not be recorded. Only copies made by this call belong to it.
    for (const entry of ready) {
      if (entry.copied) await rm(entry.file.path, { force: true }).catch(() => undefined)
      answer.refused.push({ path: entry.asked, reason: 'The file could not be attached to your next message.' })
    }
    return answer
  }
  for (const [index, entry] of ready.entries()) {
    if (index < kept.length) { answer.attached.push({ id: entry.file.path, name: entry.file.name, size: entry.size }); continue }
    answer.refused.push({ path: entry.asked, reason: full })
    if (entry.copied) await rm(entry.file.path, { force: true }).catch(() => undefined)
  }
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
