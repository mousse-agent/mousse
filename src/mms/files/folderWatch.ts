import { watch, type FSWatcher } from 'node:fs'
import { readdir, readFile, stat, statfs } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { tryGitRawAsync } from '../actions/git'
import { trackFileWatcher } from '../diagnostics/liveCounts'
import { physicalPath } from '../git/gitDirFiles'
import { readFolderHead, type FolderHead } from '../git/gitHead'
import { IN_PROGRESS_GIT_MARKERS } from '../git/gitMarkers'
import { waitForFolderAccess } from './folderAccess'
import { isInsidePath, SKIP_DIR_NAMES } from './pathGuard'

/** `files`: a file Git does not ignore (or one on screen). `git`: the branch, a commit, the index or a ref. */
export type FolderChange = 'files' | 'git'

export interface FolderFollower {
  /** `branch`: only what HEAD names. `files`: everything Git does not ignore, the index and the refs. `paths`: only `paths`. */
  want: 'branch' | 'files' | 'paths'
  /** Files and open folders on screen, relative to the folder: heard of even where Git ignores them. */
  paths: readonly string[]
  changed: (what: FolderChange[]) => void
}

/** A burst is told once it was quiet this long, or lasted `longestMs`. At most `foldersMax` folders are watched one by one. */
export const FOLDER_WATCH = { quietMs: 100, longestMs: 1_000, pollMs: 5_000, foldersMax: 10_000, queuedMax: Infinity }
/** Linux file systems that do not tell this computer what another one changed: NFS, SMB, 9P (WSL drives), FUSE. */
const REMOTE_FILE_SYSTEMS = new Set([0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997, 0x65735546])
/** What a checkout's own Git folder holds that a view shows. Locks, `FETCH_HEAD` and Mousse's own files are not. */
const GIT_FILES = new Set<string>(['HEAD', 'index', 'packed-refs', 'config', ...IN_PROGRESS_GIT_MARKERS])

/** What Linux allows, or no limit where there is none. */
const inotifyLimit = (name: string): Promise<number> => readFile(`/proc/sys/fs/inotify/${name}`, 'utf8').then(Number, () => Infinity)

/** Which folder is at `path` now; undefined for none. */
const isFolder = (path: string): Promise<string | undefined> =>
  stat(path).then((at) => (at.isDirectory() ? `${at.dev}:${at.ino}:${at.birthtimeMs}` : undefined), () => undefined)

/**
 * Watches one folder on disk for everyone who follows it: a checkout's files that Git does not ignore, its HEAD, index
 * and refs. macOS and Windows watch the whole tree with one watch. Linux has none for a tree, so each folder Git does
 * not ignore gets its own (`node_modules` never does). `cover` alone decides what is watched, from what is on disk now.
 *
 * The one fallback, for a checkout with too many folders, a system out of watches or that refuses one, and a network
 * drive: followers are told to read again every `pollMs`. A folder that is not there is looked for as often. A followed
 * folder that is a link, and is pointed elsewhere while it shows, is only looked up again when the window gets focus.
 */
class FolderWatch {
  /** Each follower, the paths it named, and those with what their links name now. */
  readonly followers = new Map<FolderFollower, { paths: string[]; shown: Set<string> }>()
  private state: 'new' | 'watching' | 'polling' | 'missing' | 'closed' = 'new'
  private head: Extract<FolderHead, { repo: true }> | undefined
  /** The top of the checkout, or the folder itself outside a repository. */
  private top: string
  private readonly watches = new Map<string, { id: string; recursive: boolean; watcher: FSWatcher }>()
  /** The folders the cover that runs now needs. */
  private needed: Set<string> | undefined
  /** Which folder `top` is, and which its Git folder is. */
  private id = ''
  /** Tracked files that a rule matches, and the folders they are in: followed all the same. */
  private tracked = Promise.resolve(new Set<string>())
  /** Paths heard of since the last telling, and whether the path came or went (rather than its content changed). */
  private touched = new Map<string, boolean>()
  /** `folders`: a watched folder went. `all`: anything may have changed. */
  private heard = { git: false, branch: false, folders: false, all: false }
  private burstSince: number | undefined
  /** The next cover for what changed; how long the last took, so a run of Git commands in a huge repository costs little. */
  private covering: ReturnType<typeof setTimeout> | undefined
  private coverMs = 0
  /** The cover opened a watch: what changed there before was not heard. */
  private opened = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private poll: ReturnType<typeof setInterval> | undefined
  /** Everything that touches the watches runs one after the other. */
  private work: Promise<void> = Promise.resolve()
  private arranging: Promise<void> | undefined

  constructor(readonly folder: string) { this.top = folder }

  /** Settles once the watches are what the followers need of the folder as it is now. */
  arrange(): Promise<void> {
    return this.arranging ??= this.next(async () => {
      this.arranging = undefined
      const first = this.state === 'new'
      if (await this.cover() && !first) this.tell(true)
    })
  }

  close(): void {
    this.state = 'closed'
    this.needed = undefined
    clearTimeout(this.timer)
    clearTimeout(this.covering)
    clearInterval(this.poll)
    this.unwatch()
  }

  private next(step: () => Promise<void>): Promise<void> {
    return this.work = this.work.then(() => (this.state === 'closed' ? undefined : step())).catch(() => undefined)
  }

  private wants(want: FolderFollower['want']): boolean {
    return [...this.followers.keys()].some((follower) => follower.want === want)
  }

  /**
   * Works out every folder to watch, opens what is missing or is another folder by now, and closes the rest. True when
   * everything is to be read again: the checkout is another one, came or went, or cannot be watched.
   */
  private async cover(): Promise<boolean> {
    const [before, began] = [this.state === 'watching' && this.id, Date.now()]
    const needed = this.needed = new Set<string>()
    const state = await this.openNeeded(needed).catch(() => 'polling' as const)
    if (!this.needed) return false
    this.needed = undefined
    this.state = state
    this.coverMs = Date.now() - began
    this.unwatch((folder) => state !== 'watching' || !needed.has(folder))
    clearInterval(this.poll)
    if (state !== 'watching') this.poll = setInterval(() => void this.next(async () => {
      if (this.state === 'missing') await this.cover()
      if (this.state !== 'missing') this.tell(true)
    }), FOLDER_WATCH.pollMs).unref()
    return state !== 'watching' || before !== this.id
  }

  /** Throws when the folder cannot be watched or is too large: it is read again on a timer instead. */
  private async openNeeded(needed: Set<string>): Promise<'watching' | 'missing'> {
    const most = Math.min(FOLDER_WATCH.foldersMax, await inotifyLimit('max_user_watches') / 4)
    queued = Math.min(FOLDER_WATCH.queuedMax, await inotifyLimit('max_queued_events'))
    if (!await waitForFolderAccess([this.folder], { whenNotAnswering: 'fail' }).then(() => isFolder(this.folder), () => false)) return 'missing'
    const remote = process.platform === 'win32' ? this.folder.startsWith('\\\\') : process.platform === 'linux' && REMOTE_FILE_SYSTEMS.has((await statfs(this.folder)).type)
    if (remote) throw new Error('Not to be watched')
    const files = this.wants('files')
    const repository = files || this.wants('branch')
    const head = repository ? await readFolderHead(this.folder) : { repo: false as const }
    // A layout only Git itself can read (`gitHead`).
    if (!head) throw new Error('Not to be watched')
    this.head = head.repo ? head : undefined
    this.top = head.repo ? head.top : this.folder
    this.id = `${await isFolder(this.top)} ${head.repo && await isFolder(head.gitDir)}`
    const whole: string[] = []

    const open = async (folder: string, recursive = false): Promise<void> => {
      if (needed.has(folder) || whole.some((root) => isInsidePath(folder, root))) return
      const id = await isFolder(folder)
      if (!id || this.needed !== needed) return
      if (needed.add(folder).size > most) throw new Error('Not to be watched')
      if (recursive) whole.push(folder)
      const known = this.watches.get(folder)
      if (known?.id === id && known.recursive === recursive) return
      this.drop(folder)
      try {
        this.watches.set(folder, { id, recursive, watcher: this.watch(folder, recursive) })
        this.opened = true
      } catch (error) {
        // One below that went, or that this user may not read, is left out.
        if (folder === this.top || folder === this.head?.gitDir || !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      }
    }
    /** `start` and the folders below it that `among` lets in; each is watched before it is listed, so none made meanwhile is missed. */
    const openBelow = async (start: string, among: (folders: string[]) => Promise<string[]>): Promise<void> => {
      if (process.platform !== 'linux') return open(start, true)
      for (let level = [start]; level.length;) {
        const below: string[] = []
        await Promise.all(level.map(async (folder) => {
          await open(folder)
          const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
          // Another repository inside this one has its own Git.
          if (folder === start || !entries.some((entry) => entry.name === '.git')) for (const entry of entries) if (entry.isDirectory() && entry.name !== '.git') below.push(join(folder, entry.name))
        }))
        level = await among(below)
      }
    }

    if (files) {
      this.tracked = this.trackedDespiteRules()
      await openBelow(this.top, async (folders) => {
        const ignored = await this.ignoredAmong(folders)
        return folders.filter((folder) => !ignored.has(folder))
      })
    }
    // Also for the branch alone: `git init` makes `.git` in there, and another checkout can take its place.
    if (repository) await open(this.top)
    if (this.head) await open(this.head.gitDir)
    if (this.head && files) {
      await open(this.head.commonDir)
      await openBelow(join(this.head.commonDir, 'refs'), async (folders) => folders.filter((folder) => this.isShownRef(folder)))
    }
    for (const each of this.followers.values()) {
      const shown = new Set(each.paths)
      for (const path of each.paths) shown.add(await physicalPath(path).catch(() => path))
      each.shown = shown
      for (const path of shown) await open(await isFolder(path) ? path : dirname(path))
    }
    return 'watching'
  }

  private watch(folder: string, recursive: boolean): FSWatcher {
    const watcher = trackFileWatcher(watch(folder, { persistent: false, recursive }, (event, name) => {
      countEvent()
      if (this.watches.get(folder)?.watcher !== watcher) return
      this.hear(name === null ? null : join(folder, name), event === 'rename')
      // Named after itself: the folder was removed or moved away, and this watch no longer is of what is there.
      if (event === 'rename' && name === basename(folder)) {
        this.drop(folder)
        this.heard.folders = true
        this.hear(folder, true)
      }
    }))
    watcher.on('error', () => {
      if (this.watches.get(folder)?.watcher !== watcher) return watcher.close()
      this.drop(folder)
      // Not at once: one that keeps breaking costs no more than a folder that cannot be watched.
      setTimeout(() => this.hear(null, true), FOLDER_WATCH.pollMs).unref()
    })
    return watcher
  }

  private unwatch(which: (folder: string) => boolean = () => true): void {
    for (const folder of this.watches.keys()) if (which(folder)) this.drop(folder)
  }

  private drop(folder: string): void {
    this.watches.get(folder)?.watcher.close()
    this.watches.delete(folder)
  }

  private isShownRef(path: string): boolean {
    const refs = join(this.head!.commonDir, 'refs')
    return !path.endsWith('.lock') && (isInsidePath(path, join(refs, 'heads')) || isInsidePath(path, join(refs, 'remotes')))
  }

  /** Asked per file, Git reads the whole index each time; this reads it once. */
  private async trackedDespiteRules(): Promise<Set<string>> {
    const tracked = new Set<string>()
    const run = this.head && await tryGitRawAsync(this.top, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], undefined, { maxBuffer: 64 * 1024 * 1024 }).catch(() => undefined)
    for (const name of run?.ok ? run.stdout.split('\0') : []) for (let path = join(this.top, name); path !== this.top && !tracked.has(path); path = dirname(path)) tracked.add(path)
    return tracked
  }

  /** The paths among these that Git ignores (outside a repository: those in folders no listing enters). */
  private async ignoredAmong(paths: readonly string[]): Promise<Set<string>> {
    if (!this.head) return new Set(paths.filter((path) => relative(this.top, path).split(sep).some((part) => SKIP_DIR_NAMES.has(part))))
    if (!paths.length) return new Set()
    const named = new Map(paths.map((path) => [relative(this.top, path).split(sep).join('/'), path]))
    const run = await tryGitRawAsync(this.top, ['check-ignore', '-z', '--stdin', '--no-index'], [...named.keys()].map((path) => `${path}\0`).join(''), { maxBuffer: 64 * 1024 * 1024 })
    // Exit 1: none of them is ignored. Anything else is no answer, and what is not known to be ignored counts.
    const matched = (run.ok ? run.stdout.split('\0') : []).flatMap((name) => named.get(name) ?? [])
    const tracked = matched.length ? await this.tracked : undefined
    return new Set(matched.filter((path) => !tracked?.has(path)))
  }

  /** `path` null: the system dropped events, or a watch broke. */
  hear(path: string | null, came: boolean): void {
    const { head, heard } = this
    if (path === null || (came && (path === this.top || path === head?.gitDir || path === join(this.top, '.git')))) heard.all = true
    else if (head && (isInsidePath(path, head.gitDir) || isInsidePath(path, head.commonDir))) {
      const [folder, name] = [dirname(path), basename(path)]
      const git = (folder === head.gitDir && GIT_FILES.has(name)) || this.isShownRef(path) || (folder === head.commonDir && name === 'packed-refs')
      if (!git && !this.onScreen(path, came)) return
      heard.git ||= git
      heard.branch ||= folder === head.gitDir && name === 'HEAD'
      if (git) path = null
    }
    if (path !== null) this.touched.set(path, came || this.touched.get(path) === true)
    const now = Date.now()
    this.burstSince ??= now
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.next(() => this.settle()), Math.max(0, Math.min(FOLDER_WATCH.quietMs, this.burstSince + FOLDER_WATCH.longestMs - now))).unref()
  }

  /** The burst is over: tells the followers, then covers the folder again when what to watch may be different now. */
  private async settle(): Promise<void> {
    const { touched, heard } = this
    this.touched = new Map()
    this.heard = { git: false, branch: false, folders: false, all: false }
    this.burstSince = undefined
    if (heard.all) {
      await this.cover()
      return this.tell(true)
    }
    const inside = this.wants('files') ? [...touched.keys()].filter((path) => path !== this.top && isInsidePath(path, this.top)) : []
    const ignored = await this.ignoredAmong(inside)
    this.tell(false, touched, inside.some((path) => !ignored.has(path)), heard)
    let again = heard.git || heard.folders
    for (const [path, came] of touched) again ||= basename(path) === '.gitignore' || (came && (this.onScreen(path, false) || (!ignored.has(path) && Boolean(await isFolder(path)))))
    if (again) this.covering ??= setTimeout(() => {
      this.covering = undefined
      void this.next(async () => {
        this.opened = false
        if (await this.cover() || this.opened) this.tell(true)
      })
    }, 4 * this.coverMs).unref()
  }

  private onScreen(path: string, came: boolean, follower?: { shown: Set<string> }): boolean {
    return (follower ? [follower] : [...this.followers.values()]).some(({ shown }) => shown.has(path) || (came && shown.has(dirname(path))))
  }

  private tell(everything: boolean, touched = new Map<string, boolean>(), files = false, heard = { git: false, branch: false }): void {
    for (const [follower, named] of [...this.followers]) {
      const { want } = follower
      const what: FolderChange[] = []
      if (want !== 'branch' && (everything || (files && want === 'files') || [...touched].some(([path, came]) => this.onScreen(path, came, named)))) what.push('files')
      if (want !== 'paths' && (everything || (want === 'files' ? heard.git : heard.branch))) what.push('git')
      if (what.length) follower.changed(what)
    }
  }
}

/** Every folder watched in this service, by its real path: threads, windows and profiles on one folder share a watch. */
const watched = new Map<string, FolderWatch>()

/**
 * Linux drops events once its queue, which all watches share, is full, and Node does not say so. The queue is read to
 * its end in one go, so this many events in one go mean that it was full, or nearly.
 */
let queued = Infinity
let events = 0
function countEvent(): void {
  if (!events++) setImmediate(() => { events = 0 })
  if (events === Math.floor(queued / 2)) for (const each of watched.values()) each.hear(null, true)
}

/**
 * Tells `follower` when what it wants of `folder` changes, until the returned function runs. Resolves once the folder
 * is watched: whatever was read before that is worth reading again.
 */
export async function followFolder(folder: string, follower: FolderFollower): Promise<() => void> {
  const base = await waitForFolderAccess([resolve(folder)], { whenNotAnswering: 'fail' }).then(() => physicalPath(folder)).catch(() => resolve(folder))
  // Two projects in one repository share its watch.
  const head = follower.want === 'paths' ? undefined : await readFolderHead(base).catch(() => undefined)
  const key = head?.repo ? head.top : base
  const paths = follower.paths.map((path) => join(base, path)).filter((path) => isInsidePath(path, base))
  // Nothing waits from here until it follows: a watch found now is not closed before.
  const shared = watched.get(key) ?? new FolderWatch(key)
  watched.set(key, shared)
  shared.followers.set(follower, { paths, shown: new Set(paths) })
  await shared.arrange()
  return () => {
    if (!shared.followers.delete(follower)) return
    if (shared.followers.size) return void shared.arrange()
    shared.close()
    watched.delete(key)
  }
}
