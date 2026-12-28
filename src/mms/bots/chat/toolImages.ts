import { lstatSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'
import type { BotWaitingFile, BotWaitingFiles } from '../../../shared/bots/personal/authority'
import { MAX_BOT_IMAGE_BYTES } from '../../../shared/bots/personal/definition'
import { MAX_BOT_CHAT_ATTACHMENTS, MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../../shared/bots/personal/methods'
import { imageFileStem, imageTypeOf, saveBotPicture } from '../images/pictures'

/**
 * Pictures a tool hands a bot's turn (an MCP tool's image result), shown to the owner as a thread shows them: each is
 * saved in the bot's files folder, under `images/<date>/` as the pictures it makes are (`saveBotPicture`: never through a
 * link out of the folder), and the next message of that activation carries it as a file, so the chat shows it inline and
 * in the preview, and a phone can open it. Only PNG, JPEG, GIF and WebP, checked by their first bytes (never SVG); at
 * most `MAX_BOT_IMAGE_BYTES` each and `MAX_IMAGES_PER_MESSAGE` per message. Kept in the bot's state until a message takes them. A picture
 * that is not kept for its owner (too large, no room left in the message, or not saved) is named in what the bot is told,
 * so it never promises one its owner never sees.
 */

/** Pictures one message shows, leaving room among its files (`MAX_BOT_CHAT_ATTACHMENTS`). */
export const MAX_IMAGES_PER_MESSAGE = 6

export interface KeptImage {
  name: string
  path: string
}

/** How many pictures and files the next message can still carry. */
function roomOf(files: readonly BotWaitingFile[]): { pictures: number; any: number } {
  const held = files.filter((entry) => entry.kind !== 'lost')
  const any = Math.max(0, MAX_FILES_PER_MESSAGE - held.length)
  return { pictures: Math.min(any, Math.max(0, MAX_IMAGES_PER_MESSAGE - held.filter((entry) => entry.kind === 'picture').length)), any }
}

/**
 * Keeps the pictures one tool call returned for `activationId`'s next message, saved in `filesFolder`. Returns the line
 * the bot is told (that its owner sees them, and where they are; which ones they don't, and why), or undefined when there
 * is nothing to tell (no picture the chat shows). With `share` false (a browser screenshot) they are only saved: the
 * owner sees one when the bot shows it in a message.
 */
export function keepToolImages(input: {
  activationId: string | undefined
  filesFolder: string | undefined
  /** Who returned them, for the file names: "github-screenshot". */
  source: string
  images: ReadonlyArray<{ data: string }>
  /** Whether the next message carries them to the owner (the default), or they are only saved. */
  share?: boolean
  now?: Date
  waiting?: BotWaitingFiles | undefined
}): string | undefined {
  const { activationId, filesFolder } = input
  if (!activationId || !filesFolder || !input.images.length) return undefined
  const share = input.share === false ? undefined : input.waiting
  const held = share?.read() ?? []
  const room = share ? roomOf(held) : { pictures: Number.POSITIVE_INFINITY, any: Number.POSITIVE_INFINITY }
  const kept: KeptImage[] = []
  const skipped = { large: 0, room: 0, full: 0, unsaved: 0 }
  for (const image of input.images) {
    const bytes = Buffer.from(image.data, 'base64')
    const type = imageTypeOf(bytes)
    // Not a picture the chat shows (an SVG): never one, so nothing to tell.
    if (!type) continue
    if (bytes.length > MAX_BOT_IMAGE_BYTES) skipped.large += 1
    else if (kept.length >= room.any) skipped.full += 1
    else if (kept.length >= room.pictures) skipped.room += 1
    else {
      try {
        const path = saveBotPicture(filesFolder, imageFileStem(input.source), type, bytes, input.now ?? new Date())
        kept.push({ name: basename(path), path })
      } catch {
        // Not saved (a link out of the folder, a full disk): the bot still sees it; the owner doesn't.
        skipped.unsaved += 1
      }
    }
  }
  if (share && kept.length) share.write([...held, ...kept.map((image) => ({ ...image, kind: 'picture' as const }))])
  const one = kept.length === 1
  const lines = !kept.length ? []
    : share ? [`[Your owner sees ${one ? 'this picture' : `these ${kept.length} pictures`} under your next message, so don't add ${one ? 'it' : 'them'} to it. Saved in your files folder: ${kept.map((image) => image.path).join(', ')}]`]
      : [`[Saved in your files folder: ${kept.map((image) => image.path).join(', ')}. Your owner sees ${one ? 'it' : 'one'} only when you show it in your message (![what it shows](its path)).]`]
  const why = [
    ...(skipped.large ? [`${count(skipped.large)} over ${MAX_BOT_IMAGE_BYTES / (1024 * 1024)} MB`] : []),
    ...(skipped.room ? [`${count(skipped.room)} past the ${MAX_IMAGES_PER_MESSAGE} one message shows`] : []),
    ...(skipped.full ? [`${count(skipped.full)} past the ${MAX_FILES_PER_MESSAGE} files one message holds`] : []),
    ...(skipped.unsaved ? [`${count(skipped.unsaved)} that could not be saved in your files folder`] : [])
  ]
  const missed = skipped.large + skipped.room + skipped.full + skipped.unsaved
  if (why.length) lines.push(share
    ? `[Not saved or shown to your owner: ${why.join('; ')}. Tell them in words what they need from ${missed === 1 ? 'it' : 'them'}.]`
    : `[Not saved in your files folder: ${why.join('; ')}.]`)
  return lines.length ? lines.join('\n') : undefined
}

const count = (n: number): string => (n === 1 ? '1 picture' : `${n} pictures`)

/** Files one message carries, including pictures from tools. */
export const MAX_FILES_PER_MESSAGE = MAX_BOT_CHAT_ATTACHMENTS

/** Only check metadata for a regular file at its original, resolved path. Never follow a replacement link for delivery. */
function fileId(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink > 1n || stat.size > MAX_BOT_CHAT_ATTACHMENT_BYTES || realpathSync.native(path) !== path) return undefined
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
  } catch {
    return undefined
  }
}

/** A file handed to the owner, as it is now: one that is not there, or can't be delivered, counts as missing. */
export function withFileId(file: { name: string; path: string; source?: string }): BotWaitingFile {
  const id = fileId(file.path)
  return { ...file, kind: 'file', ...(id ? { fileId: id } : {}) }
}

/**
 * Tool pictures can be incidental. Only an explicit handoff is evidence for closing a request. A file saved again at its
 * path is the same handoff in its latest version, also under a new `fileId`: many tools save by replacing the file.
 */
function missingToolFile(file: BotWaitingFile): boolean {
  return file.kind === 'lost' || (file.kind === 'file' && fileId(file.path) === undefined)
}

/** Check once so the decision to close and the files shown agree. */
export function filesForMessage(files: readonly BotWaitingFile[]) {
  const ready: BotWaitingFile[] = []
  const missing: BotWaitingFile[] = []
  for (const file of files) {
    if (missingToolFile(file)) missing.push(file)
    else ready.push(file)
  }
  return { ready, missing }
}

export function toolFilesRoom(waiting: BotWaitingFiles): number {
  return roomOf(waiting.read()).any
}

/**
 * Recheck room after copying, since a tool may have returned pictures meanwhile. A renamed file attached again replaces
 * its missing old path. A different file cannot stand in for a missing one. Forget leaves only an unnamed marker until
 * the new conversation hands files over itself.
 */
export function keepToolFiles(waiting: BotWaitingFiles, files: ReadonlyArray<KeptImage & { source?: string }>): KeptImage[] {
  const held = waiting.read()
  const kept = files.slice(0, roomOf(held).any)
  if (!kept.length) return []
  const added = kept.map(withFileId)
  const prior = held.filter((file) => file.kind !== 'lost' &&
    !(file.fileId && added.some((next) => next.fileId === file.fileId) && missingToolFile(file)))
  waiting.write([...prior, ...added])
  return kept
}
