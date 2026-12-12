/**
 * Files between a bot and the user's other devices (`docs/plans/remote-bots.md`, Calls from the viewing computer): what
 * a device sends a bot goes up in parts ahead of the message (`bots.stage`), and what a bot's chat shows comes down in
 * pages from the bot's files folder (`bots.chat.file`). These are the limits both sides hold to.
 */

import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from './methods'

/**
 * The largest file a computer from before `BOT_LARGE_SEND_VERSION` / `BOT_LARGE_FILE_VERSION` takes from another
 * device for a bot, or gives one from a bot's files. Still the largest file of a thread another device reads
 * (`thread.attachedFile`, `thread.handedFile`), which bots' larger files do not change.
 */
export const REMOTE_BOT_FILE_BYTES = 25 * 1024 * 1024
/** The largest file another device sends a bot, or reads from one: as large as a file attached on the bot's computer. */
export const REMOTE_BOT_LARGE_FILE_BYTES = MAX_BOT_CHAT_ATTACHMENT_BYTES
/**
 * `bots.send.open` and `bots.stage` version 2: a file up to `REMOTE_BOT_LARGE_FILE_BYTES`, of any type, SVG included.
 * A computer that reports version 1 takes at most `REMOTE_BOT_FILE_BYTES`, and through `bots.stage` maybe no SVG.
 */
export const BOT_LARGE_SEND_VERSION = 2
/** `bots.chat.file` version 3: a file up to `REMOTE_BOT_LARGE_FILE_BYTES`; before, at most `REMOTE_BOT_FILE_BYTES`. */
export const BOT_LARGE_FILE_VERSION = 3
/** One page of `bots.chat.file`: 40 KiB, under 55 KiB as base64, so a page fits one reply. */
export const REMOTE_BOT_FILE_PAGE_BYTES = 40 * 1024
/**
 * `bots.chat.file` version 2: `width` (the box a picture is shown in, in device pixels, between these) reads the picture
 * drawn that wide, and `describe` has its first page say what it is. A computer that reports version 1 refuses both.
 */
export const BOT_FILE_PICTURES_VERSION = 2
export const BOT_FILE_MIN_WIDTH = 64
export const BOT_FILE_MAX_WIDTH = 4096
/** One part of `bots.stage`: 32 KiB, under 44 KiB as base64, so a part and its keys fit one bot call (48 KiB). */
export const BOT_STAGE_PART_BYTES = 32 * 1024
/** The files one device may hold staged on a computer at once, for all its bots there. */
export const BOT_STAGE_CALLER_FILES = 20
/** The bytes one device may hold staged on a computer at once. */
export const BOT_STAGE_CALLER_BYTES = 64 * 1024 * 1024
/** The bytes all devices together may hold staged on a computer. */
export const BOT_STAGE_TOTAL_BYTES = 256 * 1024 * 1024
/** A staged file no message used goes after this long. */
export const BOT_STAGE_TTL_MS = 60 * 60 * 1000
/** The longest path `bots.chat.file` takes, inside the bot's files folder. */
export const MAX_BOT_FILE_PATH = 1024

const STAGE_ID = /^bst_[0-9a-f]{32}$/
/** A staged file's id, as the bot's computer gives it. */
export function isBotStageId(value: unknown): value is string {
  return typeof value === 'string' && STAGE_ID.test(value)
}

/**
 * A file's place inside a bot's files folder as another device names it: relative, with `/` between its parts, and no
 * part that is empty, `.` or `..`. Nothing absolute (`/x`, `C:\x`, `\\server`), no backslash, no control character.
 * No `:` anywhere (a Windows stream, `pic.png:secret`) and no part that ends in a dot or a space, which Windows drops
 * (`pic.svg.` is `pic.svg` there). The bot's computer still follows links and checks that the file it reaches is
 * inside the folder.
 */
export function isBotFileRef(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > MAX_BOT_FILE_PATH) return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\:]/.test(value)) return false
  if (value.startsWith('/') || value.startsWith('~')) return false
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part))
}

const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

/** A bot's own id on its computer (`bot-8f8fe6503ab3`), as its files folder is named. */
export function isBotId(value: unknown): value is string {
  return typeof value === 'string' && BOT_ID.test(value)
}

/**
 * A file of a bot's chat as another device names it: its place inside the folder of the bot `botId` (its own id on its
 * computer; `isBotFileRef`), or undefined for a file elsewhere, another bot's folder included. The folder is
 * `<profileHome>/bots/files/<botId>` on Windows, macOS and Linux alike, so the place is what follows the first such
 * folder in the file's full path (a folder inside it named alike is part of the place). `bots.chat.file` reads it only
 * inside the folder of the bot it names, after following links.
 */
export function botFileRef(path: string, botId: string): string | undefined {
  if (!path) return undefined
  const slashed = path.replaceAll('\\', '/')
  const found = [...slashed.matchAll(/\/bots\/files\/([^/]+)\//g)].find((match) => isBotId(match[1]))
  if (!found || found[1] !== botId) return undefined
  const ref = slashed.slice(found.index + found[0].length)
  return isBotFileRef(ref) ? ref : undefined
}

/**
 * Whether a file's name says SVG, which is never served to another device (it can carry scripts). Read as a file
 * system keeps it: dots and spaces at the end go (`evil.svg.` is `evil.svg`, as `attachmentFileName` saves it), and
 * case does not count.
 */
export function isSvgName(name: string): boolean {
  return /\.svgz?$/.test(name.trim().replace(/[\s.]+$/, '').toLowerCase())
}

/**
 * One entry of a folder in a bot's files folder, as `bots.files.list` tells another device of it: its name (one part of
 * a place `isBotFileRef` takes) and whether it is a file or a folder. A file also says its size.
 */
export interface BotFolderEntry {
  name: string
  kind: 'file' | 'directory'
  size?: number
}

/** A folder of a bot's files folder (`bots.files.list`): its entries, folders first; `more` when some were left out. */
export interface BotFolderListing {
  entries: BotFolderEntry[]
  more?: true
}

/** The most entries one `bots.files.list` answer names; a larger folder says `more`. */
export const BOT_FOLDER_MAX_ENTRIES = 500
/** The most bytes of names one `bots.files.list` answer carries, so it fits one bot reply. */
export const BOT_FOLDER_MAX_NAME_BYTES = 24 * 1024

/** A folder's place in a bot's files folder as another device names it: '' for the folder itself, else `isBotFileRef`. */
export function isBotFolderRef(value: unknown): value is string {
  return value === '' || isBotFileRef(value)
}

/**
 * A listing from a bot's computer, kept to what this computer shows: entries whose name is one plain part, of a known
 * kind, with a whole size; anything else is dropped. At most `BOT_FOLDER_MAX_ENTRIES`.
 */
export function cleanBotFolderListing(value: unknown): BotFolderListing {
  const raw = (value as { entries?: unknown } | null)?.entries
  const entries: BotFolderEntry[] = []
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, BOT_FOLDER_MAX_ENTRIES)) {
      const entry = item as Partial<BotFolderEntry> | null
      if (!entry || typeof entry.name !== 'string' || entry.name.includes('/') || !isBotFileRef(entry.name)) continue
      if (entry.kind !== 'file' && entry.kind !== 'directory') continue
      const size = entry.kind === 'file' && Number.isSafeInteger(entry.size) && entry.size! >= 0 ? { size: entry.size! } : {}
      entries.push({ name: entry.name, kind: entry.kind, ...size })
    }
  }
  const more = (value as { more?: unknown } | null)?.more === true || (Array.isArray(raw) && raw.length > BOT_FOLDER_MAX_ENTRIES)
  return { entries, ...(more ? { more: true as const } : {}) }
}
