import { constants, lstatSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { touchesGitMetadata } from '../../agents/gitMetadata'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  driveOf,
  type BotFileAccessChange,
  type BotFileAccessEntry,
  type BotFileAccessLevel,
  type BotFileAccessScope,
  type BotFileAccessSetting,
  type BotFileDecision,
  type BotFileFolder,
  type BotFileScope
} from '../../../shared/bots/personal/fileAccess'

/**
 * A personal bot's file access on this computer (docs/bots.md "File access"): the one owner of the owner's choices, of
 * each decision to open a file outside the bot's files folder, and of the file rules a launcher reads. Every place that
 * reaches the owner's files for a bot asks it: the bot's file check (`BotAuthority`), the hosted file tools, and Mousse's
 * own tools. Nothing here asks the owner: the bot asks with `permission_ask`, and the owner's answer is a `change`.
 *
 * A decision is made on the real path of what is opened, never on the path as written: links and junctions are
 * followed, a granted folder must still be the folder that was granted (its volume and directory ids), and Mousse's
 * protected places stay closed inside any grant, the whole computer included.
 */

export type { BotFileDecision, BotFileScope }

/** A scope that reaches nothing: a turn whose bot has no file access here, or a tool that may not use it. */
export const NO_FILE_SCOPE: BotFileScope = {
  decide: (path) => ({ ok: false, reason: 'outside', real: path, folder: folderToAsk(path) })
}

export class BotFileAccessError extends Error {
  constructor(readonly code: 'stale' | 'not_found' | 'not_folder' | 'protected' | 'invalid', message: string) {
    super(message)
  }
}

export interface BotFileAccessDeps {
  store: {
    fileAccess(botId: string): BotFileAccessSetting
    setFileAccess<T>(botId: string, expectedRevision: number, next: (before: BotFileAccessSetting) => BotFileAccessScope, also?: (setting: BotFileAccessSetting, changed: boolean) => T): { setting: BotFileAccessSetting; changed: boolean; also?: T } | { stale: BotFileAccessSetting }
  }
  /** Mousse's own data folder (the profile home): always closed. */
  profileHome: string
  /** The owner's home folder, for the CLI sign-ins kept there. Default: this account's. */
  home?: string
  platform?: NodeJS.Platform
}

/** Where CLI tools keep their sign-ins and keys, under the owner's home folder: closed in every grant. */
const SIGN_IN_PLACES = [
  '.claude', '.claude.json', '.codex', '.gemini', '.pi', '.cursor', '.grok', '.config/gh', '.config/gcloud', '.ssh', '.aws', '.azure',
  '.kube', '.docker', '.gnupg', '.netrc', '.git-credentials', '.npmrc', '.pypirc'
]

export class BotFileAccess {
  private readonly platform: NodeJS.Platform
  private readonly closed: string[]

  constructor(private readonly deps: BotFileAccessDeps) {
    this.platform = deps.platform ?? process.platform
    const home = deps.home ?? homedir()
    this.closed = [deps.profileHome, ...SIGN_IN_PLACES.map((place) => join(home, ...place.split('/')))].map((place) => realOrSelf(place))
  }

  /** The bot's setting on this computer. */
  setting(botId: string): BotFileAccessSetting {
    return this.deps.store.fileAccess(botId)
  }

  /** The bot's file check, read live on every call: a change applies to the next open. */
  scopeOf(botId: string): BotFileScope {
    return { decide: (path, access) => this.decide(botId, path, access) }
  }

  /** The Files section's rows: the files folder, scratch, then each granted place, missing ones as unavailable. */
  entries(botId: string, own: { files?: string; scratch?: string }): BotFileAccessEntry[] {
    const entries: BotFileAccessEntry[] = []
    if (own.files) entries.push({ kind: 'files', path: own.files, access: 'readWrite' })
    if (own.scratch) entries.push({ kind: 'scratch', path: own.scratch, access: 'readWrite' })
    const { scope } = this.setting(botId)
    if (scope.kind === 'wholeComputer') {
      entries.push({ kind: 'wholeComputer', path: this.platform === 'win32' ? 'This computer' : '/', access: scope.access })
      return entries
    }
    for (const folder of scope.folders)
      entries.push({ kind: 'folder', path: folder.displayPath, access: folder.access, ...(this.present(folder) ? {} : { unavailable: true as const }) })
    return entries
  }

  /** The folders the bot reads and the ones it changes now, by the paths it should use (its guidance). */
  reach(botId: string): { read: string[]; write: string[]; wholeComputer?: BotFileAccessLevel } {
    const { scope } = this.setting(botId)
    if (scope.kind === 'wholeComputer') return { read: [], write: [], wholeComputer: scope.access }
    const present = scope.folders.filter((folder) => this.present(folder))
    return { read: present.filter((folder) => folder.access === 'read').map((folder) => folder.displayPath), write: present.filter((folder) => folder.access === 'readWrite').map((folder) => folder.displayPath) }
  }

  /**
   * The owner's change. `expectedRevision` must be the setting's revision (`stale` otherwise, nothing changes). `also`
   * runs in the same transaction (an ask card's settlement). A folder must be there now and must not be one of Mousse's
   * protected places; it is kept by its real path and identity.
   */
  change<T>(botId: string, change: BotFileAccessChange, expectedRevision: number, also?: (setting: BotFileAccessSetting, changed: boolean) => T): { setting: BotFileAccessSetting; changed: boolean; also?: T } {
    const added = 'add' in change ? this.folderFor(change.add.path, change.add.scope ?? 'folder', change.add.access) : undefined
    const result = this.deps.store.setFileAccess(botId, expectedRevision, (before) => this.apply(before.scope, change, added), also)
    if ('stale' in result) throw new BotFileAccessError('stale', 'File access changed on another device. Look again, then choose.')
    return result
  }

  /**
   * Whether `path` may be opened for `access` for `botId` now, by its real path. A path that is not there yet (a new
   * file) is decided by its nearest existing folder. The deepest granted folder that holds it decides its access.
   */
  decide(botId: string, path: string, access: 'read' | 'write'): BotFileDecision {
    const real = realPathOf(path)
    const folder = folderToAsk(real, this.isFolder(real))
    if (this.isClosed(real)) return { ok: false, reason: 'protected', real, folder }
    const { scope } = this.setting(botId)
    if (scope.kind === 'wholeComputer')
      return access === 'write' && scope.access !== 'readWrite' ? { ok: false, reason: 'read_only', real, folder: driveOf(real, this.pathKind()) } : { ok: true, real }
    let best: BotFileFolder | undefined
    for (const granted of scope.folders)
      if (inside(granted.canonicalPath, real) && (!best || granted.canonicalPath.length > best.canonicalPath.length)) best = granted
    if (!best) return { ok: false, reason: 'outside', real, folder }
    if (!this.present(best)) return { ok: false, reason: 'unavailable', real, folder: best.displayPath }
    if (access === 'write' && best.access !== 'readWrite') return { ok: false, reason: 'read_only', real, folder: best.displayPath }
    return { ok: true, real }
  }

  /** Opens `path` to read for `botId` as a checked handle (`openReadChecked`). */
  openRead(botId: string, path: string): Promise<BotFileOpened | BotFileUnusable | BotFileRefusal> {
    return openReadChecked(this.scopeOf(botId), path)
  }

  /** Writes `data` to `path` for `botId` (`writeChecked`). */
  write(botId: string, path: string, data: Buffer): Promise<{ real: string } | BotFileUnusable | BotFileRefusal> {
    return writeChecked(this.scopeOf(botId), path, data)
  }

  /** The entries of a folder `botId` may read (`listChecked`). */
  list(botId: string, path: string): Promise<{ entries: string[]; real: string } | BotFileUnusable | BotFileRefusal> {
    return listChecked(this.scopeOf(botId), path)
  }

  // -- Inner workings --------------------------------------------------------------------------

  private pathKind(): 'win32' | 'posix' {
    return this.platform === 'win32' ? 'win32' : 'posix'
  }

  private apply(scope: BotFileAccessScope, change: BotFileAccessChange, added: BotFileFolder | { wholeComputer: BotFileAccessLevel } | undefined): BotFileAccessScope {
    if ('add' in change) {
      if (added && 'wholeComputer' in added) return { kind: 'wholeComputer', access: added.wholeComputer }
      const folder = added!
      const folders = scope.kind === 'folders' ? scope.folders.filter((held) => held.canonicalPath !== folder.canonicalPath) : []
      return { kind: 'folders', folders: [...folders, folder].sort((a, b) => a.canonicalPath.localeCompare(b.canonicalPath)) }
    }
    if ('remove' in change) {
      if (change.remove === 'wholeComputer') return scope.kind === 'wholeComputer' ? { kind: 'folders', folders: [] } : scope
      if (scope.kind !== 'folders') return scope
      return { kind: 'folders', folders: scope.folders.filter((held) => held.canonicalPath !== change.remove && held.displayPath !== change.remove) }
    }
    const { path, access } = change.access
    if (path === 'wholeComputer') return scope.kind === 'wholeComputer' ? { kind: 'wholeComputer', access } : scope
    if (scope.kind !== 'folders') return scope
    return { kind: 'folders', folders: scope.folders.map((held) => held.canonicalPath === path || held.displayPath === path ? { ...held, access } : held) }
  }

  /** The folder an add keeps: `path` widened by `scope`, by its real path and identity. */
  private folderFor(path: string, scope: 'folder' | 'drive' | 'wholeComputer', access: BotFileAccessLevel): BotFileFolder | { wholeComputer: BotFileAccessLevel } {
    if (access !== 'read' && access !== 'readWrite') throw new BotFileAccessError('invalid', 'Choose Read only or Read and write.')
    if (scope === 'wholeComputer') return { wholeComputer: access }
    if (typeof path !== 'string' || !path || !(isAbsolute(path) || /^[A-Za-z]:$/.test(path))) throw new BotFileAccessError('invalid', 'Give the folder as a full path.')
    const wanted = scope === 'drive' ? driveOf(path, this.pathKind()) : /^[A-Za-z]:$/.test(path) ? `${path}\\` : path
    let canonical: string
    try {
      canonical = realpathSync.native(wanted)
    } catch {
      throw new BotFileAccessError('not_found', `${wanted} is not on this computer now.`)
    }
    const stat = statSync(canonical, { bigint: true })
    if (!stat.isDirectory()) throw new BotFileAccessError('not_folder', `${wanted} is a file, not a folder.`)
    if (this.isClosed(canonical)) throw new BotFileAccessError('protected', `${wanted} holds Mousse's own settings or your sign-ins, so a bot can't be given it.`)
    return { displayPath: wanted, canonicalPath: canonical, volumeId: String(stat.dev), directoryId: String(stat.ino), access }
  }

  /** Whether a granted folder is there now as the folder that was granted. */
  private present(folder: BotFileFolder): boolean {
    try {
      const stat = statSync(folder.canonicalPath, { bigint: true })
      return stat.isDirectory() && String(stat.dev) === folder.volumeId && String(stat.ino) === folder.directoryId
    } catch {
      return false
    }
  }

  /** Inside one of Mousse's protected places (its own data, CLI sign-ins), or holding one when it is a folder. */
  private isClosed(real: string): boolean {
    return this.closed.some((place) => inside(place, real))
  }

  private isFolder(real: string): boolean {
    try {
      return lstatSync(real).isDirectory()
    } catch {
      return false
    }
  }

}

/** `path`'s real path: links followed; a path not there yet, its nearest existing folder's real path and the rest. */
export function realPathOf(path: string): string {
  const absolute = resolve(path)
  let current = absolute
  const rest: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return rest.length ? join(real, ...rest.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return absolute
      rest.push(basename(current))
      current = parent
    }
  }
}

/** A refusal by the file check (`BotFileScope.decide`). */
export type BotFileRefusal = Exclude<BotFileDecision, { ok: true }>

/**
 * Allowed, but not something the operation can use: `missing` (not there), `no_folder` (the folder a new file goes in
 * is not there), `folder` (a folder where a file was meant), `not_folder` (a file where a folder was meant), `not_file`
 * (a device, a pipe), `linked` (a file with other names, a hard link, which may be a file outside the folder).
 */
export interface BotFileUnusable {
  unusable: 'missing' | 'no_folder' | 'folder' | 'not_folder' | 'not_file' | 'linked'
  real: string
}

/** A checked handle to read: the caller closes it. */
export interface BotFileOpened {
  handle: FileHandle
  size: number
  real: string
}

/**
 * `rest` with the bot's own folders (its files folder, the turn's scratch folder) open to read and write: a path whose
 * real path is in one of them is allowed, any other is decided by `rest` (the owner's file access). A write that
 * touches Git metadata is refused wherever it is (`touchesGitMetadata`), as the bot's file check refuses it.
 */
export function withOwnFolders(own: readonly string[], rest: BotFileScope): BotFileScope {
  const roots = own.map(realOrSelf)
  return {
    decide(path, access) {
      const real = realPathOf(path)
      if (access === 'write' && (touchesGitMetadata(path, path) || touchesGitMetadata(real, real))) return { ok: false, reason: 'protected', real, folder: folderToAsk(real) }
      if (roots.some((root) => inside(root, real))) return { ok: true, real }
      return rest.decide(path, access)
    }
  }
}

const RACED = (real: string): BotFileRefusal => ({ ok: false, reason: 'outside', real, folder: folderToAsk(real) })

/**
 * Opens `path` to read under `scope`, only as the plain file the decision was made on: opened without following a link
 * put at the name since, the same device and file id at the name as in the handle, its real path unchanged, and
 * decided again by that real path. A file with other names (a hard link) is `linked`.
 */
export async function openReadChecked(scope: BotFileScope, path: string): Promise<BotFileOpened | BotFileUnusable | BotFileRefusal> {
  const decided = scope.decide(path, 'read')
  if (!decided.ok) return decided
  let handle: FileHandle
  try {
    handle = await open(decided.real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { unusable: 'missing', real: decided.real }
    if (code === 'EISDIR') return { unusable: 'folder', real: decided.real }
    return RACED(decided.real)
  }
  try {
    const [opened, named, real] = await Promise.all([handle.stat({ bigint: true }), lstat(decided.real, { bigint: true }), realpath(decided.real)])
    if (opened.isDirectory()) {
      await handle.close()
      return { unusable: 'folder', real }
    }
    const again = scope.decide(real, 'read')
    if (!again.ok) {
      await handle.close()
      return again
    }
    if (!opened.isFile()) {
      await handle.close()
      return { unusable: 'not_file', real }
    }
    if (!named.isFile() || named.ino !== opened.ino || named.dev !== opened.dev || !samePath(real, decided.real)) {
      await handle.close()
      return RACED(real)
    }
    if (opened.nlink > 1n) {
      await handle.close()
      return { unusable: 'linked', real }
    }
    return { handle, size: Number(opened.size), real }
  } catch {
    await handle.close().catch(() => undefined)
    return RACED(decided.real)
  }
}

/**
 * Writes `data` to `path` under `scope`: as a new file or over a plain file, in a folder that is there, never through a
 * link (the folder it lands in is decided by its real path, and the file is opened without following one). The file is
 * emptied only after it is known to be the plain file decided on. Returns the real path written, or why not.
 */
export async function writeChecked(scope: BotFileScope, path: string, data: Buffer): Promise<{ real: string } | BotFileUnusable | BotFileRefusal> {
  const decided = scope.decide(path, 'write')
  if (!decided.ok) return decided
  const parent = dirname(decided.real)
  let realParent: string
  try {
    realParent = await realpath(parent)
  } catch {
    return { unusable: 'no_folder', real: decided.real }
  }
  const target = join(realParent, basename(decided.real))
  const again = scope.decide(target, 'write')
  if (!again.ok) return again
  let handle: FileHandle
  try {
    handle = await open(target, constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o644)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EISDIR') return { unusable: 'folder', real: target }
    if (code === 'ELOOP') return RACED(target)
    throw new BotFileAccessError('invalid', `${path} could not be written: ${code ?? 'error'}.`)
  }
  try {
    const [opened, real] = await Promise.all([handle.stat({ bigint: true }), realpath(target)])
    if (opened.isDirectory()) return { unusable: 'folder', real: target }
    if (!opened.isFile()) return { unusable: 'not_file', real: target }
    if (!samePath(real, target)) return RACED(real)
    if (opened.nlink > 1n) return { unusable: 'linked', real: target }
    await handle.truncate(0)
    await handle.write(data, 0, data.length, 0)
    return { real: target }
  } finally {
    await handle.close()
  }
}

/**
 * The entries of a folder `scope` lets the bot read: names, with `/` after a folder. A link is listed by its name only:
 * following it is a decision of its own when the bot opens it. Mousse's protected places are not shown.
 */
export async function listChecked(scope: BotFileScope, path: string): Promise<{ entries: string[]; real: string } | BotFileUnusable | BotFileRefusal> {
  const decided = scope.decide(path, 'read')
  if (!decided.ok) return decided
  let names: Dirent[]
  try {
    names = await readdir(decided.real, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { unusable: 'missing', real: decided.real }
    if (code === 'ENOTDIR') return { unusable: 'not_folder', real: decided.real }
    return RACED(decided.real)
  }
  // A folder swapped for a link between the decision and the read is not listed.
  try {
    if (!samePath(await realpath(decided.real), decided.real)) return RACED(decided.real)
  } catch {
    return { unusable: 'missing', real: decided.real }
  }
  const entries: string[] = []
  for (const entry of names) {
    const seen = scope.decide(join(decided.real, entry.name), 'read')
    if (!seen.ok && seen.reason === 'protected') continue
    entries.push(entry.isDirectory() ? `${entry.name}/` : entry.name)
  }
  return { entries: entries.sort(), real: decided.real }
}

/** Whether `path` is `root` or inside it, a drive root (`F:\`) included. Case-insensitive on Windows. */
export function inside(root: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = platform === 'win32' ? root.toLowerCase() : root
  const b = platform === 'win32' ? path.toLowerCase() : path
  const child = relative(a, b)
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
}

/** Whether `a` and `b` name the same place (case-insensitive on Windows, as `inside` compares). */
function samePath(a: string, b: string): boolean {
  return inside(a, b) && inside(b, a)
}

/** The folder to ask for to reach `path`: the folder itself, or the folder that holds a file. */
export function folderToAsk(path: string, isFolder = false): string {
  return isFolder ? path : dirname(path)
}

function realOrSelf(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}
