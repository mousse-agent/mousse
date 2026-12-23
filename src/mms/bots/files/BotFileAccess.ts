import { constants, lstatSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { readlink } from 'node:fs/promises'
import { touchesGitMetadata } from '../../agents/gitMetadata'
import { isInsidePath } from '../../files/pathGuard'
import { sensitiveFolders } from '../../files/sensitiveFolders'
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
  /**
   * Mousse's installation folder (`mousse.conf`, `auth.json`, every profile, the live control endpoints): always
   * closed. Default: the folder that holds `profiles/<id>` when `profileHome` is one, else `profileHome`.
   */
  installationHome?: string
  /** The owner's home folder, for the CLI sign-ins kept there. Default: this account's. */
  home?: string
  /** Where the tools' own variables move their sign-ins (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, ...). Default: this process's. */
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
}

/** Sign-in files and folders under the owner's home folder that the shared table (`sensitiveFolders`) does not name. */
const MORE_SIGN_IN_PLACES = ['.claude.json', '.pi', '.grok', '.netrc', '.git-credentials', '.npmrc', '.pypirc']

export class BotFileAccess {
  private readonly platform: NodeJS.Platform
  private readonly closed: string[]

  constructor(private readonly deps: BotFileAccessDeps) {
    this.platform = deps.platform ?? process.platform
    const home = deps.home ?? homedir()
    const installation = deps.installationHome ?? (basename(dirname(deps.profileHome)) === 'profiles' ? dirname(dirname(deps.profileHome)) : deps.profileHome)
    // Mousse's own data, the shared table of credential folders (with the tools' own variables), and the few sign-in
    // files that table leaves out: each as spelled and as it really is, so a link or a short name can't get around it.
    const places = [
      deps.profileHome,
      installation,
      ...sensitiveFolders({ home, platform: this.platform, env: deps.env ?? process.env }).map((folder) => folder.path),
      ...MORE_SIGN_IN_PLACES.map((place) => join(home, place))
    ]
    this.closed = [...new Set(places.flatMap((place) => [resolve(place), realOrSelf(place)]))]
  }

  /** The bot's setting on this computer. */
  setting(botId: string): BotFileAccessSetting {
    return this.deps.store.fileAccess(botId)
  }

  /** The bot's file check, read live on every call: a change applies to the next open. */
  scopeOf(botId: string): BotFileScope {
    return { decide: (path, access) => this.decide(botId, path, access) }
  }

  /** The folders the owner allowed the bot one by one; none for a bot that may use the whole computer. */
  sharedFolders(botId: string): string[] {
    const { scope } = this.setting(botId)
    return scope.kind === 'wholeComputer' ? [] : scope.folders.map((folder) => folder.displayPath)
  }

  /** The bot's file check in a chat Group, read live: only to read, and only in those folders. */
  groupScopeOf(botId: string): BotFileScope {
    return {
      decide: (path, access) => {
        const decided = this.decide(botId, path, access)
        if (!decided.ok || (access === 'read' && this.setting(botId).scope.kind !== 'wholeComputer')) return decided
        return { ok: false, reason: 'outside', real: decided.real, folder: folderToAsk(decided.real) }
      }
    }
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
    const named = lstatOrUndefined(real)
    const folder = folderToAsk(real, named?.isDirectory() ?? false)
    // A file with other names (a hard link) may be a file outside the folder or one of the protected places under
    // another name, and a runtime's own file tools open it by name after this check: it is never opened for a bot.
    if (this.isClosed(real) || (named?.isFile() && named.nlink > 1n)) return { ok: false, reason: 'protected', real, folder }
    const { scope } = this.setting(botId)
    if (scope.kind === 'wholeComputer')
      return access === 'write' && scope.access !== 'readWrite' ? { ok: false, reason: 'read_only', real, folder: driveOf(real, this.pathKind()) } : { ok: true, real }
    // The deepest granted folder that holds the path. Names are compared without case on Windows, so the folder at the
    // granted folder's place on the way to the path must also be the granted folder itself (its volume and directory
    // ids): in a case-sensitive folder, `Docs` granted does not open its sibling `docs`.
    const candidates = scope.folders.filter((granted) => inside(granted.canonicalPath, real, this.platform)).sort((a, b) => b.canonicalPath.length - a.canonicalPath.length)
    const best = candidates.find((granted) => this.holds(granted, real))
    if (!best) {
      const gone = candidates.find((granted) => !this.present(granted))
      return gone ? { ok: false, reason: 'unavailable', real, folder: gone.displayPath } : { ok: false, reason: 'outside', real, folder }
    }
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
      // The new folder replaces itself and every folder inside it that it gives as much or more, so the place asked
      // for gets the access chosen; a folder inside it that keeps more access (Read and write in a Read only drive) stays.
      const covered = (held: BotFileFolder) => inside(folder.canonicalPath, held.canonicalPath, this.platform) && (folder.access === 'readWrite' || held.access === 'read')
      const folders = scope.kind === 'folders' ? scope.folders.filter((held) => held.canonicalPath !== folder.canonicalPath && !covered(held)) : []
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

  /**
   * Whether `real` (inside `granted` by name) is reached through the granted folder itself: the folder at the granted
   * folder's place on the way to `real` has the granted volume and directory ids.
   */
  private holds(granted: BotFileFolder, real: string): boolean {
    let at = real
    while (!samePath(at, granted.canonicalPath, this.platform)) {
      const up = dirname(at)
      if (up === at) return false
      at = up
    }
    try {
      const stat = statSync(at, { bigint: true })
      return stat.isDirectory() && String(stat.dev) === granted.volumeId && String(stat.ino) === granted.directoryId
    } catch {
      return false
    }
  }

  /** Inside one of Mousse's protected places (its own data, CLI sign-ins). */
  private isClosed(real: string): boolean {
    // Without case where the file systems usually are (Windows, macOS): over-closing is the safe side here.
    return this.closed.some((place) => isInsidePath(real, place, this.platform === 'win32' || this.platform === 'darwin'))
  }
}

function lstatOrUndefined(path: string): import('node:fs').BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true })
  } catch {
    return undefined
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
 * Where an open handle really is, when the system says: on Linux, the path the kernel keeps for it, so a folder swapped
 * in and back out around the open can't pass for the granted one. Elsewhere undefined, and the checks by name decide:
 * on Windows the folders above an open file can't be renamed while it is open, so what they see stays put; on macOS a
 * swap of a folder that lands back between the checks below is not caught (Node has no handle-relative open there).
 */
async function pathOfHandle(handle: FileHandle): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined
  try {
    return await readlink(`/proc/self/fd/${handle.fd}`)
  } catch {
    return undefined
  }
}

function sameId(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/**
 * Opens `path` to read under `scope`, only as the plain file the decision was made on: opened without following a link
 * put at the name since, the same device and file id at the name as in the handle, its real path (and, where the
 * system tells, the handle's own path) unchanged, and decided again by that path after every other check, so the
 * granted folder is checked for identity after the open. A file with other names (a hard link) is `linked`.
 */
export async function openReadChecked(scope: BotFileScope, path: string): Promise<BotFileOpened | BotFileUnusable | BotFileRefusal> {
  const decided = scope.decide(path, 'read')
  if (!decided.ok) return decided
  let handle: FileHandle
  try {
    // Not blocking: a pipe at the name opens at once and is refused below, never waited on for a writer.
    handle = await open(decided.real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { unusable: 'missing', real: decided.real }
    if (code === 'EISDIR') return { unusable: 'folder', real: decided.real }
    return RACED(decided.real)
  }
  const refuse = async <T>(result: T): Promise<T> => {
    await handle.close().catch(() => undefined)
    return result
  }
  try {
    const opened = await handle.stat({ bigint: true })
    if (opened.isDirectory()) return refuse({ unusable: 'folder' as const, real: decided.real })
    if (!opened.isFile()) return refuse({ unusable: 'not_file' as const, real: decided.real })
    const named = await lstat(decided.real, { bigint: true })
    const real = await realpath(decided.real)
    const held = await pathOfHandle(handle)
    if (!named.isFile() || !sameId(named, opened) || !samePath(real, decided.real) || (held !== undefined && !samePath(held, decided.real))) return refuse(RACED(real))
    if (opened.nlink > 1n) return refuse({ unusable: 'linked' as const, real })
    const again = scope.decide(held ?? real, 'read')
    if (!again.ok) return refuse(again)
    return { handle, size: Number(opened.size), real }
  } catch {
    return refuse(RACED(decided.real))
  }
}

/**
 * Writes `data` to `path` under `scope`: as a new file or over a plain file, in a folder that is there, never through a
 * link (the folder it lands in is decided by its real path, and the file is opened without following one). The file is
 * emptied only after it is known to be the plain file decided on: the same file at the name as in the handle, in the
 * same folder (its ids before and after the open) and decided again after the open. Returns the real path written, or
 * why not. A file the open created where a check then fails is left empty: removing it by name could remove another.
 */
export async function writeChecked(scope: BotFileScope, path: string, data: Buffer): Promise<{ real: string } | BotFileUnusable | BotFileRefusal> {
  const decided = scope.decide(path, 'write')
  if (!decided.ok) return decided
  let realParent: string
  let parentBefore: import('node:fs').BigIntStats
  try {
    realParent = await realpath(dirname(decided.real))
    parentBefore = await lstat(realParent, { bigint: true })
  } catch {
    return { unusable: 'no_folder', real: decided.real }
  }
  if (!parentBefore.isDirectory()) return { unusable: 'no_folder', real: decided.real }
  const target = join(realParent, basename(decided.real))
  const first = scope.decide(target, 'write')
  if (!first.ok) return first
  let handle: FileHandle
  try {
    handle = await open(target, constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o644)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EISDIR') return { unusable: 'folder', real: target }
    if (code === 'ELOOP') return RACED(target)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { unusable: 'no_folder', real: target }
    throw new BotFileAccessError('invalid', `${path} could not be written: ${code ?? 'error'}.`)
  }
  try {
    const opened = await handle.stat({ bigint: true })
    if (opened.isDirectory()) return { unusable: 'folder', real: target }
    if (!opened.isFile()) return { unusable: 'not_file', real: target }
    const named = await lstat(target, { bigint: true }).catch(() => undefined)
    const parentAfter = await lstat(realParent, { bigint: true }).catch(() => undefined)
    const real = await realpath(target).catch(() => target)
    const held = await pathOfHandle(handle)
    if (!named?.isFile() || !sameId(named, opened) || !parentAfter || !sameId(parentAfter, parentBefore) || !samePath(real, target) || (held !== undefined && !samePath(held, target))) return RACED(real)
    if (opened.nlink > 1n) return { unusable: 'linked', real: target }
    const again = scope.decide(held ?? target, 'write')
    if (!again.ok) return again
    await handle.truncate(0)
    await handle.write(data, 0, data.length, 0)
    return { real: target }
  } finally {
    await handle.close()
  }
}

/**
 * The entries of a folder `scope` lets the bot read: names, with `/` after a folder. A link is listed by its name only:
 * following it is a decision of its own when the bot opens it. Mousse's protected places are not shown. The folder
 * must be the same folder (its ids) before and after the read, and is decided again after it.
 */
export async function listChecked(scope: BotFileScope, path: string): Promise<{ entries: string[]; real: string } | BotFileUnusable | BotFileRefusal> {
  const decided = scope.decide(path, 'read')
  if (!decided.ok) return decided
  let before: import('node:fs').BigIntStats
  let names: Dirent[]
  try {
    before = await lstat(decided.real, { bigint: true })
    if (!before.isDirectory()) return before.isSymbolicLink() ? RACED(decided.real) : { unusable: 'not_folder', real: decided.real }
    names = await readdir(decided.real, { withFileTypes: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { unusable: 'missing', real: decided.real }
    if (code === 'ENOTDIR') return { unusable: 'not_folder', real: decided.real }
    return RACED(decided.real)
  }
  // A folder swapped for another, or for a link, between the decision and the read is not listed.
  try {
    const after = await lstat(decided.real, { bigint: true })
    if (!after.isDirectory() || !sameId(after, before) || !samePath(await realpath(decided.real), decided.real)) return RACED(decided.real)
  } catch {
    return { unusable: 'missing', real: decided.real }
  }
  const again = scope.decide(decided.real, 'read')
  if (!again.ok) return again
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
function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return inside(a, b, platform) && inside(b, a, platform)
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
