/**
 * A personal bot's file access (docs/bots.md "File access"): which of the owner's files the bot may read or change on
 * one computer, beyond its files folder. Kept per bot and computer (`bot_file_access` in `bots.db`), never in the bot's
 * grant, never moved with the bot. The owner changes it from the bot's Sandbox settings or from the card of the bot's
 * folder ask; the bot only asks (`permission_ask` with `{files: {folder, access}}`). Types and pure functions only,
 * browser-safe.
 */

/** What the bot may do in a granted place: read only, or read and change. */
export type BotFileAccessLevel = 'read' | 'readWrite'

/**
 * One granted folder. `canonicalPath` is the folder's real path when it was granted, `displayPath` what the owner picked
 * or allowed. `volumeId` and `directoryId` are the folder's identity then (its device and file id): a drive swapped in
 * under the same letter, or a new folder made at the same path, is not the granted folder and reads as unavailable.
 */
export interface BotFileFolder {
  displayPath: string
  canonicalPath: string
  volumeId: string
  directoryId: string
  access: BotFileAccessLevel
}

/** What a bot may reach on this computer: some folders, or the whole computer (Mousse's protected places stay closed). */
export type BotFileAccessScope =
  | { kind: 'folders'; folders: BotFileFolder[] }
  | { kind: 'wholeComputer'; access: BotFileAccessLevel }

/** A bot's file access on this computer. `revision` goes up with every change; 0 for a bot that has none yet. */
export interface BotFileAccessSetting {
  scope: BotFileAccessScope
  revision: number
}

/** What every bot starts with: no folders beyond its own. */
export const BOT_FILE_ACCESS_NONE: BotFileAccessScope = Object.freeze({ kind: 'folders', folders: Object.freeze([]) as unknown as BotFileFolder[] })

/** How far an Allow on a folder ask reaches: the folder asked for, its drive, or the whole computer. */
export type BotFileAskScope = 'folder' | 'drive' | 'wholeComputer'

/**
 * The owner's change (`bots.fileAccess.set`):
 * - `add`: allow `path` (a folder, widened to its drive or the whole computer by `scope`) with `access`;
 * - `remove`: take back one granted folder (by its `canonicalPath`), or the whole computer (`wholeComputer`);
 * - `access`: change what the bot may do in a granted folder (or the whole computer).
 */
export type BotFileAccessChange =
  | { add: { path: string; scope?: BotFileAskScope; access: BotFileAccessLevel } }
  | { remove: string | 'wholeComputer' }
  | { access: { path: string | 'wholeComputer'; access: BotFileAccessLevel } }

/** One row of the Files section: a place the bot reaches on this computer. */
export interface BotFileAccessEntry {
  /** `files`: the bot's files folder, `scratch`: its working folder (both always read and write). */
  kind: 'files' | 'scratch' | 'folder' | 'wholeComputer'
  path: string
  access: BotFileAccessLevel
  /** A granted folder that is not there now, or not the folder that was granted (another drive under the same letter). */
  unavailable?: true
}

/** What commands reach of the owner's files, per kind of launch where it differs (`botCommandReachText`). */
export type BotCommandReach =
  /** The bot has no "Run commands". */
  | 'off'
  /** Commands run in the sandbox, reaching only the files folder and scratch. */
  | 'held'
  /** The sandbox holds commands, but can't give them the granted folders yet: they reach only the files folder. */
  | 'held_without_folders'
  /** The sandbox is off: commands reach whatever the owner's account can. */
  | 'open'
  /** Held, but commands can read every file (Codex on Windows). */
  | 'reads_all'
  /** The sandbox can't start here: no command runs. */
  | 'unavailable'

/** The Files section's view (`bots.fileAccess.get`), read on the bot's computer. */
export interface BotFileAccessView {
  /** The bot's computer, by name. */
  computer: string
  setting: BotFileAccessSetting
  entries: BotFileAccessEntry[]
  /** What commands reach, one line per kind of launch that differs (work commands first). */
  commandLines: string[]
  /** Where folders sit on this computer's file system: `win32` names drives (`F:\`), others start at `/`. */
  platform: 'win32' | 'posix'
}

/** How a file decision ended (`BotFileAccess.decide`). `folder`: where the bot should ask for, or the folder holding it. */
export type BotFileDecision =
  | { ok: true; real: string }
  | { ok: false; reason: 'outside' | 'read_only' | 'unavailable' | 'protected'; real: string; folder: string }

/** The bot's file check, bound to one bot (`BotAuthority.files`), read on every call. */
export interface BotFileScope {
  /** Whether `path` (a full path) may be opened for `access` now, by its real path. */
  decide(path: string, access: 'read' | 'write'): BotFileDecision
}

/** What a bot asks for with `permission_ask` (`{files: {folder, access}}`). */
export interface BotFileAsk {
  folder: string
  access: BotFileAccessLevel
  /**
   * The folder's real path when the bot asked (links and junctions followed), kept by Mousse, never given by the bot.
   * An answer is refused when the folder leads somewhere else since; a decline holds for the folder by either path.
   */
  real?: string
}

/** The fixed messages for refusals of a routed file access change. Only the reason crosses the link. */
export const BOT_FILE_ACCESS_REFUSALS = {
  bot_not_found: 'This bot is gone.',
  transfer_in_progress: 'This bot is moving to another computer. Change this once the move finishes.',
  ask_not_found: 'This folder request is gone.',
  ask_answered: 'This was already answered.',
  ask_not_ready: 'Wait until the bot finishes its message.',
  invalid_answer: 'Answer with the folder the bot asked for.',
  ask_changed: "The folder leads somewhere else now. Choose Don't allow, then let the bot ask again.",
  stale: 'File access changed on another device.',
  invalid_file_access: "The bot's computer refused this file access change. Check that the folder is available and can be shared."
} as const

export function isBotFileAccessRefusalReason(value: unknown): value is keyof typeof BOT_FILE_ACCESS_REFUSALS {
  return typeof value === 'string' && Object.hasOwn(BOT_FILE_ACCESS_REFUSALS, value)
}

/** Why `value` is not a `BotFileAccessChange`, or undefined when it is one. */
export function fileAccessChangeProblem(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Give the change.'
  const change = value as Record<string, unknown>
  const keys = Object.keys(change)
  if (keys.length !== 1) return 'Give one change: add, remove or access.'
  const path = (item: unknown) => typeof item === 'string' && item.length > 0 && item.length <= 4096
  const level = (item: unknown) => item === 'read' || item === 'readWrite'
  if (keys[0] === 'add') {
    const add = change.add as Record<string, unknown> | null
    if (!add || typeof add !== 'object' || !path(add.path) || !level(add.access)) return 'add needs a path and access read or readWrite.'
    if (add.scope !== undefined && add.scope !== 'folder' && add.scope !== 'drive' && add.scope !== 'wholeComputer') return 'scope is folder, drive or wholeComputer.'
    if (Object.keys(add).some((key) => key !== 'path' && key !== 'access' && key !== 'scope')) return 'add has only path, access and scope.'
    return undefined
  }
  if (keys[0] === 'remove') return path(change.remove) ? undefined : 'remove needs a path, or wholeComputer.'
  if (keys[0] === 'access') {
    const access = change.access as Record<string, unknown> | null
    if (!access || typeof access !== 'object' || !path(access.path) || !level(access.access) || Object.keys(access).length !== 2) return 'access needs a path and access read or readWrite.'
    return undefined
  }
  return 'Give one change: add, remove or access.'
}

/** The word a bot may use for access in its ask, read as Mousse's: `write` and `readWrite` both mean read and change. */
export function fileAskAccessOf(value: unknown): BotFileAccessLevel | undefined {
  if (value === 'read') return 'read'
  if (value === 'readWrite' || value === 'write') return 'readWrite'
  return undefined
}

/** Whether `path` is written as a full path on a system with `platform`'s paths. */
export function isFullPath(path: string, platform: 'win32' | 'posix'): boolean {
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(path) || /^[A-Za-z]:$/.test(path) : path.startsWith('/')
}

/** The drive or root `path` is on: `F:\` on Windows, `/Volumes/<name>` or `/media/<user>/<name>` or `/mnt/<x>` where they are, else `/`. */
export function driveOf(path: string, platform: 'win32' | 'posix'): string {
  if (platform === 'win32') {
    const letter = /^([A-Za-z]):/.exec(path)?.[1]
    return letter ? `${letter.toUpperCase()}:\\` : path
  }
  const parts = path.split('/').filter(Boolean)
  if (parts[0] === 'Volumes' && parts[1]) return `/Volumes/${parts[1]}`
  if (parts[0] === 'media' && parts[1] && parts[2]) return `/media/${parts[1]}/${parts[2]}`
  if (parts[0] === 'mnt' && parts[1]) return `/mnt/${parts[1]}`
  return '/'
}

/** `path` as the card and the Files section show it: a bare drive letter gets its `\`. */
export function displayFolder(path: string, platform: 'win32' | 'posix'): string {
  if (platform === 'win32' && /^[A-Za-z]:$/.test(path)) return `${path.toUpperCase()}\\`
  return path
}

/** "Read F:\ on Desktop?" or "Read and change F:\ on Desktop?": the folder ask's card title. */
export function fileAskTitle(ask: BotFileAsk, computer: string | undefined, platform: 'win32' | 'posix' = 'posix'): string {
  const verb = ask.access === 'readWrite' ? 'Read and change' : 'Read'
  const where = computer ? ` on ${computer}` : ''
  return `${verb} ${displayFolder(ask.folder, platform)}${where}?`
}

/** The place an Allow of `scope` covers for a folder ask of `folder`. */
export function askScopePath(folder: string, scope: BotFileAskScope, platform: 'win32' | 'posix'): string {
  if (scope === 'drive') return driveOf(folder, platform)
  if (scope === 'wholeComputer') return platform === 'win32' ? 'this computer' : '/'
  return displayFolder(folder, platform)
}

/** "Read only" / "Read and write": a granted place's access in the owner's words. */
export function fileAccessWords(access: BotFileAccessLevel): string {
  return access === 'readWrite' ? 'Read and write' : 'Read only'
}

/** The one line commands' reach is told in, to the owner (About, the Files section) and the bot. */
export function botCommandReachText(reach: BotCommandReach, reason?: string): string {
  switch (reach) {
    case 'off': return 'Commands are off.'
    case 'held': return 'Commands use the file access above.'
    case 'held_without_folders': return "Commands can't reach the folders above yet: they use only the files folder. File tools still work."
    case 'open': return 'Commands can read and change any file your account can.'
    case 'reads_all': return 'Commands can read all your files and change only the files folder.'
    case 'unavailable': return `Commands can't start on this computer${reason ? ` (${reason})` : ''}. File tools still work.`
  }
}

/** What the bot is told its commands reach, completing "Your commands on this computer …". */
export function botCommandReachForBot(reach: BotCommandReach): string {
  switch (reach) {
    case 'off': return 'are off'
    case 'held': return 'reach only your files folder and working folder'
    case 'held_without_folders': return "reach only your files folder and working folder, not the other folders above"
    case 'open': return 'can read and change any file your owner can'
    case 'reads_all': return 'can read any file but change only your files folder'
    case 'unavailable': return "can't start"
  }
}
