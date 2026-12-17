import { basename } from 'node:path'
import { MAX_BOT_IMAGE_BYTES } from '../../../shared/bots/personal/definition'
import { MAX_BOT_CHAT_ATTACHMENTS } from '../../../shared/bots/personal/methods'
import { imageFileStem, imageTypeOf, saveBotPicture } from '../images/pictures'

/**
 * Pictures a tool hands a bot's turn (an MCP tool's image result), shown to the owner as a thread shows them: each is
 * saved in the bot's files folder, under `images/<date>/` as the pictures it makes are (`saveBotPicture`: never through a
 * link out of the folder), and the next message of that activation carries it as a file, so the chat shows it inline and
 * in the preview, and a phone can open it. Only PNG, JPEG, GIF and WebP, checked by their first bytes (never SVG); at
 * most `MAX_BOT_IMAGE_BYTES` each and `MAX_IMAGES_PER_MESSAGE` per message. Kept in memory until a message takes them:
 * after a restart the files stay in the folder, and the bot was told where. A picture that is not kept for its owner (too
 * large, no room left in the message, or not saved) is named in what the bot is told, so it never promises one its owner
 * never sees.
 */

/** Pictures one message shows, leaving room among its files (`MAX_BOT_CHAT_ATTACHMENTS`). */
export const MAX_IMAGES_PER_MESSAGE = 6
/** Activations whose pictures wait for a message; the oldest are let go first. */
const MAX_WAITING_ACTIVATIONS = 64

export interface KeptImage {
  name: string
  path: string
}

/** What waits for an activation's next message: a tool's pictures and the files the bot handed over, in order. */
export type Waiting = KeptImage & { kind: 'picture' | 'file' }
/** A handed file as it waits: `source` is the file it was copied from, when it is a copy (`sent/<date>/`). */
type Held = Waiting & { source?: string }
const waiting = new Map<string, Held[]>()

/** Room left on `activationId`'s next message: for pictures (at most `MAX_IMAGES_PER_MESSAGE`) and for anything. */
function roomOf(activationId: string): { pictures: number; any: number } {
  const held = waiting.get(activationId) ?? []
  const any = Math.max(0, MAX_FILES_PER_MESSAGE - held.length)
  return { pictures: Math.min(any, Math.max(0, MAX_IMAGES_PER_MESSAGE - held.filter((entry) => entry.kind === 'picture').length)), any }
}

function hold(activationId: string, entries: readonly Held[]): void {
  if (!entries.length) return
  const held = waiting.get(activationId) ?? []
  waiting.delete(activationId)
  waiting.set(activationId, [...held, ...entries])
  while (waiting.size > MAX_WAITING_ACTIVATIONS) waiting.delete(waiting.keys().next().value as string)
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
}): string | undefined {
  const { activationId, filesFolder } = input
  if (!activationId || !filesFolder || !input.images.length) return undefined
  const share = input.share !== false
  const room = share ? roomOf(activationId) : { pictures: Number.POSITIVE_INFINITY, any: Number.POSITIVE_INFINITY }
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
  if (share) hold(activationId, kept.map((image) => ({ ...image, kind: 'picture' as const })))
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

/** Whether a reply must carry pictures, even when no tool ledger was recorded. */
export function hasToolImages(activationId: string): boolean {
  return Boolean(waiting.get(activationId)?.length)
}

/** The pictures waiting for `activationId`'s next message, now taken by it. */
export function takeToolImages(activationId: string | undefined): KeptImage[] {
  if (!activationId) return []
  const kept = waiting.get(activationId) ?? []
  waiting.delete(activationId)
  return kept.map(({ name, path }) => ({ name, path }))
}

/** What waits for `activationId`'s next message, now taken by it: each with whether a tool handed it or the bot did. */
export function takeToolFiles(activationId: string | undefined): Waiting[] {
  if (!activationId) return []
  const kept = waiting.get(activationId) ?? []
  waiting.delete(activationId)
  return kept.map(({ name, path, kind }) => ({ name, path, kind }))
}

/** Forgets every waiting picture (tests). */
export function resetToolImages(): void {
  waiting.clear()
}

/**
 * Files one message carries in all, a tool's pictures and the files the bot handed over (`files_attach`) together: the
 * most a chat message holds (`MAX_BOT_CHAT_ATTACHMENTS`).
 */
export const MAX_FILES_PER_MESSAGE = MAX_BOT_CHAT_ATTACHMENTS

/**
 * Whether `path` already waits for `activationId`'s next message (an earlier `files_attach` of the activation, a picture),
 * as itself or as the file a waiting copy was made from.
 */
export function toolFileWaiting(activationId: string, path: string): boolean {
  return (waiting.get(activationId) ?? []).some((entry) => entry.path === path || entry.source === path)
}

/** How many more files `activationId`'s next message can carry now (a check before copying; `keepToolFiles` decides). */
export function toolFilesRoom(activationId: string): number {
  return roomOf(activationId).any
}

/**
 * Keeps files the bot handed its owner (`files_attach`, already in its files folder) for `activationId`'s next message,
 * as its pictures are kept: the message shows them, and another device reads them from the files folder. Room is read
 * again now, after the copies, so pictures a tool handed the turn meanwhile count: returns the files kept, in order, and
 * never more than the message holds.
 */
export function keepToolFiles(activationId: string, files: ReadonlyArray<KeptImage & { source?: string }>): KeptImage[] {
  const kept = files.slice(0, roomOf(activationId).any)
  hold(activationId, kept.map((file) => ({ ...file, kind: 'file' as const })))
  return kept
}
