import { watch, type FSWatcher } from 'node:fs'
import { readdir, readFile, stat, statfs } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { tryGitRawAsync } from '../actions/git'
import { trackFileWatcher } from '../diagnostics/liveCounts'
import { physicalPath } from '../git/gitDirFiles'
import { readFolderHead, type FolderHead } from '../git/gitHead'
import { IN_PROGRESS_GIT_MARKERS } from '../git/gitMarkers'
import { waitForFolderAccess } from './folderAccess'
import { SKIP_DIR_NAMES } from './pathGuard'

/** `files`: a file Git does not ignore (or one on screen). `git`: the branch, a commit, the index or a ref. */
export type FolderChange = 'files' | 'git'

export interface FolderFollower {
  /** `branch`: only what HEAD names. `files`: everything Git does not ignore, the index and the refs. `paths`: only `paths`. */
  want: 'branch' | 'files' | 'paths'
  /** Files and open folders on screen, relative to the folder: heard of even where Git ignores them. */
  paths: readonly string[]
  changed: (what: FolderChange[]) => void
}

/** A burst of changes is told once it has been quiet this long, or has gone on for `longestMs`. */
export const FOLDER_WATCH_TIMING = { quietMs: 100, longestMs: 1_000, pollMs: 5_000 }
/** More events than this in one burst: the watches are set up again instead of following each path. */
const BURST_MAX = 5_000
/** Most folders of one checkout watched one by one (Linux); also never more than a quarter of what the system allows. */
const FOLDERS_MAX = 10_000
const IGNORED_CACHE_MAX = 20_000
/** Linux file systems that do not tell this computer what another one changed: NFS, SMB, 9P (WSL drives), FUSE. */
const REMOTE_FILE_SYSTEMS = new Set([0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997, 0x65735546])
/** What a checkout's own Git folder holds that a view shows. Locks, `FETCH_HEAD` and Mousse's own files are not. */
const GIT_FILES = new Set<string>(['HEAD', 'index', 'packed-refs', 'config', ...IN_PROGRESS_GIT_MARKERS])

/** The watch is not possible or too large: the folder is read again on a timer instead. */
class CannotWatch extends Error {}

let folderLimit: Promise<number> | undefined
const readFolderLimit = (): Promise<number> => folderLimit ??= process.platform !== 'linux'
  ? Promise.resolve(FOLDERS_MAX)
  : readFile('/proc/sys/fs/inotify/max_user_watches', 'utf8').then((text) => Math.min(FOLDERS_MAX, Math.floor(Number(text) / 4)) || FOLDERS_MAX, () => FOLDERS_MAX)

/** For tests: how many folders one checkout may watch (undefined: the system's own answer). */
export function setFolderLimitForTests(limit: number | undefined): void {
  folderLimit = limit === undefined ? undefined : Promise.resolve(limit)
}

const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep)
const identity = (path: string): Promise<string | undefined> => stat(path).then((found) => (found.isDirectory() ? `${found.dev}:${found.ino}` : undefined), () => undefined)

/**
 * Watches one folder on disk for everyone who follows it: a checkout's files that Git does not ignore, its HEAD, index
 * and refs. macOS and Windows watch the whole tree with one watch. Linux has none for a tree, so each folder Git does
 * not ignore gets its own (`node_modules` never does).
 *
 * The one fallback, for a checkout with too many folders, a system out of watches, and a network drive: followers are
 * told to read again every `pollMs`. A folder that is not there is looked for as often, and told of once it is back.
 * Whenever watching starts again, followers are told that everything changed, so nothing missed stays on screen.
 */
class FolderWatch {
  readonly followers = new Map<FolderFollower, Set<string>>()
  private state: 'new' | 'watching' | 'polling' | 'missing' | 'closed' = 'new'
  private head: Extract<FolderHead, { repo: true }> | undefined
  /** The top of the checkout, or the folder itself outside a repository. */
  private top: string
  private topIdentity: string | undefined
  private readonly tree = new Map<string, FSWatcher>()
  private readonly git = new Map<string, FSWatcher>()
  private readonly refs = new Map<string, FSWatcher>()
  private readonly shown = new Map<string, FSWatcher>()
  /** Paths heard of since the last telling, and whether the path came or went (rather than its content changed). */
  private touched = new Map<string, boolean>()
  private heard = { events: 0, git: false, branch: false, restart: false }
  private readonly ignoredPaths = new Map<string, boolean>()
  private burstSince: number | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private poll: ReturnType<typeof setInterval> | undefined
  private lastFailure = 0
  /** Everything that touches the watches runs one after the other. */
  private work: Promise<void> = Promise.resolve()

  constructor(readonly folder: string) { this.top = folder }

  /** Adds or replaces followers' needs, and settles once the watches cover them. */
  arrange(): Promise<void> {
    return this.next(async () => {
      if (this.state === 'new' || this.state === 'missing') await this.start()
      else if (this.state === 'watching') await this.attempt(() => this.cover())
    })
  }

  close(): void {
    this.state = 'closed'
    clearTimeout(this.timer)
    clearInterval(this.poll)
    this.closeAll()
  }

  private isClosed(): boolean { return this.state === 'closed' }

  private next(step: () => Promise<void>): Promise<void> {
    return this.work = this.work.then(() => (this.isClosed() ? undefined : step())).catch(() => undefined)
  }

  private wants(want: FolderFollower['want']): boolean {
    for (const follower of this.followers.keys()) if (follower.want === want) return true
    return false
  }

  /** Finds the folder and its repository and sets every watch up from nothing. */
  private async start(): Promise<void> {
    this.closeAll()
    clearInterval(this.poll)
    this.poll = undefined
    this.ignoredPaths.clear()
    this.head = undefined
    this.top = this.folder
    const answers = await waitForFolderAccess([this.folder], { whenNotAnswering: 'fail' }).then(() => true, () => false)
    if (!answers || !await identity(this.folder)) return this.every('missing')
    await this.attempt(async () => {
      if (await isRemote(this.folder)) throw new CannotWatch()
      if (this.wants('files') || this.wants('branch')) await this.findRepository()
      this.topIdentity = await identity(this.top)
      if (this.isClosed()) return
      this.state = 'watching'
      await this.cover()
    })
  }

  private async findRepository(): Promise<void> {
    const head = await readFolderHead(this.folder)
    // A layout only Git itself can read (`gitHead`).
    if (!head) throw new CannotWatch()
    this.head = head.repo ? head : undefined
    this.top = head.repo ? head.top : this.folder
  }

  /** Runs `step`; what the system refuses to watch is read on the timer from then on. */
  private async attempt(step: () => Promise<void>): Promise<void> {
    try {
      await step()
    } catch {
      this.closeAll()
      this.every('polling')
    }
  }

  private every(state: 'polling' | 'missing'): void {
    if (this.isClosed()) return
    this.state = state
    clearInterval(this.poll)
    this.poll = setInterval(() => {
      if (this.state === 'polling') this.tell(true, [])
      else void this.next(async () => {
        await this.start()
        if (this.state !== 'missing') this.tell(true, [])
      })
    }, FOLDER_WATCH_TIMING.pollMs)
    this.poll.unref()
  }

  /** Opens what the followers need and closes what none needs any more. */
  private async cover(): Promise<void> {
    if (!this.head && !this.git.size && (this.wants('files') || this.wants('branch'))) {
      await this.findRepository()
      this.topIdentity = await identity(this.top)
    }
    if (this.head) this.open(this.git, this.head.gitDir, false, (path, came) => this.hearGit(path, came))
    // No repository yet: `git init` makes `.git` in the folder.
    else if (this.wants('files') || this.wants('branch')) this.open(this.git, this.top, false, (path, came) => { if (path && basename(path) === '.git') this.hearFile(path, came) })

    if (this.wants('files')) {
      if (!this.tree.size) await this.watchBelow(this.top)
      await this.watchRefs()
    } else for (const watches of [this.tree, this.refs]) closeWatches(watches)

    const folders = new Set<string>()
    for (const paths of this.followers.values()) for (const path of paths) {
      const folder = await identity(path) ? path : dirname(path)
      if (!this.tree.has(folder)) folders.add(folder)
    }
    closeWatches(this.shown, (folder) => !folders.has(folder))
    for (const folder of folders) this.open(this.shown, folder, false, (path, came) => this.hearFile(path, came))
  }

  private open(watches: Map<string, FSWatcher>, folder: string, recursive: boolean, hear: (path: string | null, came: boolean) => void): void {
    if (watches.has(folder) || this.isClosed()) return
    let watcher: FSWatcher
    try {
      watcher = trackFileWatcher(watch(folder, { persistent: false, recursive }, (event, name) => hear(name === null ? null : join(folder, name), event === 'rename')))
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return
      throw error
    }
    watcher.on('error', () => {
      watcher.close()
      if (watches.get(folder) !== watcher) return
      watches.delete(folder)
      this.failed()
    })
    watches.set(folder, watcher)
  }

  /** A watch broke: set all of them up again, unless one just did. */
  private failed(): void {
    const repeated = Date.now() - this.lastFailure < FOLDER_WATCH_TIMING.pollMs
    this.lastFailure = Date.now()
    if (repeated) void this.next(async () => { this.closeAll(); this.every('polling') })
    else this.hearFile(null, true)
  }

  /**
   * Watches a folder and everything below it that Git does not ignore. On Linux one level at a time, each folder
   * watched before it is listed, so one made meanwhile is not missed. Stops at another repository.
   */
  private async watchBelow(start: string): Promise<void> {
    const hear = (path: string | null, came: boolean) => this.hearFile(path, came)
    if (process.platform !== 'linux') {
      await this.forgetIgnored()
      return this.open(this.tree, start, true, hear)
    }
    const limit = await readFolderLimit()
    for (let level = [start]; level.length;) {
      const below: string[] = []
      if (this.tree.size + level.length > limit) throw new CannotWatch()
      for (let at = 0; at < level.length; at += 64) await Promise.all(level.slice(at, at + 64).map(async (folder) => {
        this.open(this.tree, folder, false, hear)
        const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
        if (folder !== this.top && entries.some((entry) => entry.name === '.git')) return
        for (const entry of entries) if (entry.isDirectory() && entry.name !== '.git') below.push(join(folder, entry.name))
      }))
      const ignored = await this.ignoredAmong(below)
      level = below.filter((path) => !ignored.has(path))
    }
  }

  /** Branches and what was last fetched or pushed: their folders, and `packed-refs` beside them. */
  private async watchRefs(): Promise<void> {
    if (!this.head) return
    const { commonDir, gitDir } = this.head
    const refs = join(commonDir, 'refs')
    const kinds = [join(refs, 'heads'), join(refs, 'remotes')]
    const hear = (path: string | null, came = false) => {
      if (path && (path.endsWith('.lock') || (within(path, refs) && !kinds.some((kind) => within(path, kind))))) return
      // A folder of refs that went, or was made again: its watch is dead.
      if (path && came) closeWatches(this.refs, (folder) => within(folder, path))
      this.hearRepository(false)
    }
    const found = new Set<string>()
    if (commonDir !== gitDir) {
      found.add(commonDir)
      this.open(this.refs, commonDir, false, (path) => { if (!path || basename(path) === 'packed-refs') hear(path) })
    }
    for (let level = [refs]; level.length;) {
      const below: string[] = []
      for (const folder of level) {
        found.add(folder)
        this.open(this.refs, folder, process.platform !== 'linux', hear)
        if (process.platform !== 'linux') continue
        for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory() && (folder !== refs || kinds.includes(join(refs, entry.name)))) below.push(join(folder, entry.name))
      }
      level = below
    }
    closeWatches(this.refs, (folder) => !found.has(folder))
  }

  /**
   * Rules or tracked files changed. A watch of the whole tree also hears ignored folders, so it learns them first: a
   * package install in one is then not taken for a burst.
   */
  private async forgetIgnored(): Promise<void> {
    this.ignoredPaths.clear()
    if (process.platform === 'linux' || !this.head || !this.wants('files')) return
    const run = await tryGitRawAsync(this.top, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], undefined, { maxBuffer: 64 * 1024 * 1024 })
    if (run.ok) for (const name of run.stdout.split('\0')) if (name.endsWith('/')) this.ignoredPaths.set(join(this.top, name.slice(0, -1)), true)
  }

  /** The paths among these that Git ignores (outside a repository: the folders no listing enters). */
  private async ignoredAmong(paths: readonly string[]): Promise<Set<string>> {
    if (!this.head) return new Set(paths.filter((path) => relative(this.top, path).split(sep).some((part) => SKIP_DIR_NAMES.has(part))))
    if (this.ignoredPaths.size > IGNORED_CACHE_MAX) await this.forgetIgnored()
    const unknown = paths.filter((path) => !this.ignoredPaths.has(path))
    // What a rule matches is still followed when it is tracked. Asking that reads the whole index for each path, so
    // only the matched ones are asked, and nothing below a folder without tracked files.
    const matched = await this.checkIgnore(unknown, ['--no-index'])
    const below = (path: string, folders: Set<string>) => { for (let up = dirname(path); within(up, this.top) && up !== this.top; up = dirname(up)) if (folders.has(up)) return true; return false }
    const ignored = await this.checkIgnore([...matched].filter((path) => !below(path, matched)))
    const inside = [...matched].filter((path) => below(path, matched))
    for (const path of inside) if (below(path, ignored)) ignored.add(path)
    for (const path of await this.checkIgnore(inside.filter((path) => !ignored.has(path)))) ignored.add(path)
    for (const path of unknown) this.ignoredPaths.set(path, ignored.has(path))
    return new Set(paths.filter((path) => this.ignoredPaths.get(path)))
  }

  private async checkIgnore(paths: readonly string[], options: string[] = []): Promise<Set<string>> {
    if (!paths.length) return new Set()
    const named = new Map(paths.map((path) => [relative(this.top, path).split(sep).join('/'), path]))
    const run = await tryGitRawAsync(this.top, ['check-ignore', '-z', '--stdin', ...options], [...named.keys()].map((path) => `${path}\0`).join(''), { maxBuffer: 64 * 1024 * 1024 })
    // Exit 1: none of them is ignored. Anything else is no answer, and what is not known to be ignored counts.
    return new Set(run.ok || run.status === 1 ? run.stdout.split('\0').flatMap((name) => named.get(name) ?? []) : [])
  }

  private hearFile(path: string | null, came: boolean): void {
    // No name: the system dropped events, or the watch broke.
    if (path === null) this.heard.restart = true
    else {
      const parts = relative(this.top, path).split(sep)
      // The repository itself came or went. What happens inside it is heard by its own watches.
      if (parts[0] === '.git') {
        if (parts.length > 1 || !came) return
        this.heard.restart = true
      }
      // Below a folder known to be ignored (a package install): nobody is told, unless it is on screen.
      if (!this.onScreen(path, came)) for (let up = dirname(path); within(up, this.top) && up !== this.top; up = dirname(up)) if (this.ignoredPaths.get(up)) return
      this.touched.set(path, came || this.touched.get(path) === true)
      // Windows repeats itself tens of thousands of times for a tree being removed: stop listening until it is over.
      if (++this.heard.events > BURST_MAX) {
        this.heard.restart = true
        this.closeAll()
      }
    }
    this.schedule()
  }

  private hearGit(path: string | null, came: boolean): void {
    const name = path && basename(path)
    // The Git folder itself went (its worktree was removed).
    if (came && name && name === basename(this.head?.gitDir ?? '')) return this.hearFile(null, true)
    if (name && !GIT_FILES.has(name)) return
    this.hearRepository(!name || name === 'HEAD')
  }

  private hearRepository(branch: boolean): void {
    this.heard.git = true
    this.heard.branch ||= branch
    this.schedule()
  }

  private schedule(): void {
    if (this.state !== 'watching') return
    const now = Date.now()
    this.burstSince ??= now
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.next(() => this.settle()), Math.max(0, Math.min(FOLDER_WATCH_TIMING.quietMs, this.burstSince + FOLDER_WATCH_TIMING.longestMs - now)))
    this.timer.unref()
  }

  /** The burst is over: follow new and moved folders, then tell the followers. */
  private async settle(): Promise<void> {
    const { touched, heard } = this
    this.touched = new Map()
    this.heard = { events: 0, git: false, branch: false, restart: false }
    this.burstSince = undefined
    const inside = [...touched.keys()].filter((path) => within(path, this.top))
    const moved = [...touched.values()].includes(true)
    if (heard.git) await this.forgetIgnored()
    if (heard.restart || (moved && await identity(this.top) !== this.topIdentity)) return this.restart()
    const withParents = new Set<string>()
    for (const path of inside) for (let up = path; within(up, this.top) && up !== this.top && !withParents.has(up); up = dirname(up)) withParents.add(up)
    const ignored = await this.ignoredAmong([...withParents])
    const seen = inside.filter((path) => !ignored.has(path))
    if (seen.some((path) => basename(path) === '.gitignore')) return this.restart()
    await this.attempt(async () => {
      if (process.platform === 'linux' && this.tree.size) for (const path of seen) {
        if (!touched.get(path)) continue
        if (this.tree.has(path)) closeWatches(this.tree, (folder) => within(folder, path))
        if (await identity(path)) await this.watchBelow(path)
      }
      // A folder on screen that was made again needs a new watch, ignored or not.
      for (const [path, came] of touched) if (came) closeWatches(this.shown, (folder) => within(folder, path))
      if (moved || heard.git) await this.cover()
    })
    this.tell(false, [...touched], seen.length > 0, heard)
  }

  /** Told also when the folder is gone: its views then say so. */
  private async restart(): Promise<void> {
    await this.start()
    this.tell(true, [])
  }

  private onScreen(path: string, came: boolean, paths?: Set<string>): boolean {
    if (paths) return paths.has(path) || (came && paths.has(dirname(path)))
    for (const each of this.followers.values()) if (this.onScreen(path, came, each)) return true
    return false
  }

  private tell(everything: boolean, touched: Array<[string, boolean]>, files = false, heard = { git: false, branch: false }): void {
    for (const [follower, paths] of [...this.followers]) {
      const what: FolderChange[] = []
      if (follower.want !== 'branch' && (everything || (files && follower.want === 'files') || touched.some(([path, came]) => this.onScreen(path, came, paths)))) what.push('files')
      if (follower.want !== 'paths' && (everything || (follower.want === 'files' ? heard.git : heard.branch))) what.push('git')
      if (what.length) follower.changed(what)
    }
  }

  private closeAll(): void {
    for (const watches of [this.tree, this.git, this.refs, this.shown]) closeWatches(watches)
  }
}

function closeWatches(watches: Map<string, FSWatcher>, which: (folder: string) => boolean = () => true): void {
  for (const [folder, watcher] of watches) if (which(folder)) {
    watches.delete(folder)
    watcher.close()
  }
}

async function isRemote(folder: string): Promise<boolean> {
  if (process.platform === 'win32') return folder.startsWith('\\\\')
  return process.platform === 'linux' && REMOTE_FILE_SYSTEMS.has((await statfs(folder)).type)
}

/** Every folder watched in this service, by its real path: threads, windows and profiles on one folder share a watch. */
const watched = new Map<string, FolderWatch>()

/** The checkout a folder is in, or the folder: two projects in one repository share its watch. */
async function watchedFolder(folder: string, want: FolderFollower['want']): Promise<string> {
  await waitForFolderAccess([resolve(folder)], { whenNotAnswering: 'fail' })
  const real = await physicalPath(folder)
  if (want === 'paths') return real
  const head = await readFolderHead(real)
  return head?.repo ? head.top : real
}

/**
 * Tells `follower` when what it wants of `folder` changes, until the returned function runs. Resolves once the folder
 * is watched: whatever was read before that is worth reading again.
 */
export async function followFolder(folder: string, follower: FolderFollower): Promise<() => void> {
  const key = await watchedFolder(folder, follower.want).catch(() => resolve(folder))
  const base = await physicalPath(folder).catch(() => resolve(folder))
  let found = watched.get(key)
  if (!found) watched.set(key, found = new FolderWatch(key))
  const shared = found
  const paths = follower.paths.map((path) => join(base, path)).filter((path) => within(path, base))
  // A link on screen shows the file it names: that one changes, not the link.
  const linked = await Promise.all(paths.map((path) => physicalPath(path).catch(() => path)))
  shared.followers.set(follower, new Set([...paths, ...linked]))
  await shared.arrange()
  return () => {
    if (!shared.followers.delete(follower)) return
    if (shared.followers.size) return void shared.arrange()
    shared.close()
    if (watched.get(key) === shared) watched.delete(key)
  }
}
