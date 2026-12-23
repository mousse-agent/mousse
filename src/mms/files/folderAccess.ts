import { lstat, opendir, readlink, realpath, stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { mousseGitEnv } from '../git/gitEnv'
import { execFileGit } from '../git/gitSpawn'
import { assertGitAllowed } from '../git/gitPolicy'
import { timeGitChild } from '../diagnostics/turnBoundary'
import { gitEnvFor, gitFile } from '../git/gitExecutable'
import { commonDirFromFiles } from '../git/gitDirFiles'
import { AppError } from '../../shared/errors'
import { computerNameIfKnown } from '../computerName'

/**
 * Waits, without blocking the daemon, until the folders a request or turn works in can be read.
 *
 * Much of the daemon's Git and checkout code reads and writes a project's folder synchronously. While
 * macOS asks "Mousse would like to access files on a removable volume" (or in Documents, Desktop,
 * Downloads, iCloud Drive), the first such call waits for the answer, and a synchronous wait stops the
 * whole daemon: every other thread, settings, `service stop`. Requests and turns that work in a project
 * folder wait here first. Every call here is async, so only a background thread or a child process
 * waits for the prompt; once it is answered the synchronous code runs without waiting.
 *
 * What is checked is where the synchronous code will go: the folder with its symlinks resolved, and the
 * repository's Git common directory (where Mousse keeps its repository metadata), which a linked
 * worktree can have on another volume.
 *
 * macOS grants that access per volume (or per protected folder), so a volume that answered is trusted
 * for {@link RECHECK_MS} and then checked again, which catches a remount or a reset permission. A failed
 * check (no such folder, access refused) is not remembered: the folder answered, so the caller goes on.
 *
 * A stuck check holds a background thread of Node's small pool (file and DNS work share it), so calls on
 * one volume run one at a time and a stuck volume holds one thread at most. Volumes never wait on each
 * other. A call still running after {@link STUCK_AFTER_MS}, or that every caller stopped waiting for,
 * marks its volume not answering: the call settles in the background, no new call starts there until it
 * does, and requests fail at once ({@link FolderNotAnsweringError}). What starts work on a folder (a turn, a fork) gives
 * the call {@link START_WAIT_MS} from when it began, then fails the same way: the person is told which folder it is,
 * nothing stays locked behind it, and a later try on a volume still stuck fails at once.
 *
 * The system volume (every path not on another volume or in a protected folder) is never checked, its calls
 * never wait their turn, and nothing read there counts as not answering, however long it takes: macOS asks
 * nothing there, and the daemon's own data is on it, so if it hangs the daemon hangs anyway. Queuing it only
 * made each local folder wait behind all the others, and timing it only mistook a busy computer for a hung
 * drive. A symlink on the system volume into another volume still waits on that volume.
 *
 * This does not help a network drive that hangs on every call: it can answer the check and hang later.
 */

/** How long a volume that answered is trusted before it is checked again. */
export const RECHECK_MS = 60_000
/** How long a volume's call may run before the volume counts as not answering (a pending prompt, a hung drive). */
export const STUCK_AFTER_MS = 3_000
/**
 * How long a volume's call may run before a turn or a fork gives up on the volume. A healthy disk may take this long to
 * give its first answer: a sleeping one spins up in about 5 to 15 s, a network drive that lost its connection or a NAS
 * waking its disks in up to about 30 s. One that has not answered by then is stuck, or waits for the person.
 */
export const START_WAIT_MS = 30_000

export interface FolderAccessDeps {
  /** Reads the folder the way the synchronous code would; settles once its volume answers. */
  probe(path: string): Promise<void>
  lstat(path: string): Promise<{ isSymbolicLink(): boolean }>
  readlink(path: string): Promise<string>
  /** The folder's resolved path where symlinks cannot be walked one part at a time (Windows). */
  realpath(path: string): Promise<string>
  /** The absolute Git common directory of the repository `folder` is in, or null. Runs as a child process. */
  commonDir(folder: string): Promise<string | null>
  /** The volume (or protected folder) a path is on, from the path alone. */
  keyOf(path: string): string
  now(): number
  recheckMs: number
  stuckAfterMs: number
  startWaitMs: number
  platform: NodeJS.Platform
}

async function readFolder(path: string): Promise<void> {
  await stat(path)
  // A permission prompt for a volume's files can be raised by reading a folder, not only by `stat`.
  const dir = await opendir(path)
  try {
    await dir.read()
  } finally {
    await dir.close()
  }
}

/**
 * The folder's Git common directory: from its `.git` when that tells (`commonDirFromFiles`, no Git process, only the
 * folder's own volume read), else from Git. A thread list of a hundred worktrees otherwise ran a Git process for each.
 */
async function gitCommonDir(folder: string): Promise<string | null> {
  const known = await commonDirFromFiles(folder).catch(() => undefined)
  return known !== undefined ? known : commonDirFromGit(folder)
}

function commonDirFromGit(folder: string): Promise<string | null> {
  return new Promise((settle) => {
    const args = ['rev-parse', '--path-format=absolute', '--git-common-dir']
    assertGitAllowed({ cwd: folder, args })
    try {
      timeGitChild(() => execFileGit(gitFile(), ['-c', 'core.fsmonitor=false', ...args], {
        cwd: folder,
        encoding: 'utf8',
        windowsHide: true,
        // A Git that never answers (a hung drive) is ended in the end; the caller stopped waiting long before.
        timeout: 120_000,
        env: gitEnvFor(mousseGitEnv({ ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }))
      }, (error, stdout) => settle(error ? null : stdout.trim() || null)))
    } catch {
      // A path that is no folder (a chosen icon file) can't be Git's working folder, so it has no repository.
      settle(null)
    }
  })
}

/** Home folders macOS asks about one by one, each its own grant. */
const PROTECTED_HOME_FOLDERS = ['Desktop', 'Documents', 'Downloads', join('Library', 'Mobile Documents')]

function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep)
}

/**
 * The volume (or protected folder) `path` is on, from the path alone: finding the device would need the
 * very call that waits. Give it a resolved path; paths on the system volume share one key.
 */
export function volumeKey(path: string, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  const absolute = resolve(path)
  if (platform === 'win32') {
    const unc = /^\\\\[^\\]+\\[^\\]+/.exec(absolute)
    if (unc) return unc[0].toLowerCase()
    return absolute.slice(0, 2).toUpperCase()
  }
  const parts = absolute.split(sep).filter(Boolean)
  if (platform === 'darwin') {
    if (parts[0] === 'Volumes' && parts[1]) return join(sep, 'Volumes', parts[1])
    for (const folder of PROTECTED_HOME_FOLDERS) {
      const full = join(home, folder)
      if (within(absolute, full)) return full
    }
    const cloud = join(home, 'Library', 'CloudStorage')
    if (within(absolute, cloud)) {
      const provider = absolute.slice(cloud.length + 1).split(sep)[0]
      return provider ? join(cloud, provider) : cloud
    }
    return sep
  }
  if (parts[0] === 'media' && parts[2]) return join(sep, 'media', parts[1]!, parts[2])
  if (parts[0] === 'run' && parts[1] === 'media' && parts[3]) return join(sep, 'run', 'media', parts[2]!, parts[3])
  if (parts[0] === 'mnt' && parts[1]) return join(sep, 'mnt', parts[1])
  return sep
}

function defaultDeps(): FolderAccessDeps {
  return {
    probe: readFolder,
    lstat,
    readlink,
    realpath,
    commonDir: gitCommonDir,
    keyOf: (path) => volumeKey(path),
    now: Date.now,
    recheckMs: RECHECK_MS,
    stuckAfterMs: STUCK_AFTER_MS,
    startWaitMs: START_WAIT_MS,
    platform: process.platform
  }
}

/** Symlinks followed before a path is taken as it is. */
const MAX_LINKS = 40
/** Folders whose resolved path and common directory are remembered. */
const TARGET_LIMIT = 512

/**
 * What a person reads when a folder does not answer, on this computer, another one or a phone: so it names this computer.
 * macOS holds every read of a removable or network volume and of a protected home folder (the only ones checked there,
 * `volumeKey`) behind a permission window on its own screen, with no error. Mousse can't see that window: it "may be".
 */
export function folderNotAnsweringText(folder: string, computer: string, platform: NodeJS.Platform = process.platform): string {
  const what = platform === 'darwin'
    ? "macOS may be waiting for someone to answer a permission window on that computer's screen: answer it, then try again."
    : 'Check that its disk is connected and awake, then try again.'
  return `The folder ${folder} on ${computer} isn't answering. ${what}`
}

/** A volume that has not answered for a while; see {@link STUCK_AFTER_MS} and {@link START_WAIT_MS}. */
export class FolderNotAnsweringError extends AppError {
  constructor(readonly volume: string, readonly folder: string = volume) {
    super({ code: 'folder_not_answering', message: folderNotAnsweringText(folder, computerNameIfKnown() || hostname()), errorInfo: { category: 'unavailable', retryable: true }, details: { volume, folder } })
    this.name = 'FolderNotAnsweringError'
  }
}

export interface WaitOptions {
  signal?: AbortSignal
  /**
   * What to do once a volume is not answering. `'wait'` (the default) waits until it answers: for work inside a turn or
   * request that checked the folder first; an answer within {@link RECHECK_MS} is enough. The other two read the volume
   * again however lately it answered, one read for all that ask together: what they go on to read there would each hold a
   * background thread for good, and a window asks several things at once. `'fail'` throws
   * {@link FolderNotAnsweringError} once the volume is stuck, so a request does not pile up behind it. `'start'`, the
   * first check of a turn or fork, throws once the volume's call has run for {@link START_WAIT_MS}.
   */
  whenNotAnswering?: 'wait' | 'fail' | 'start'
}

/** `since`: only an answer from then on counts; without it (`'wait'`), one within {@link RECHECK_MS}. */
interface Context { signal: AbortSignal; mode: 'wait' | 'fail' | 'start'; since?: number }

/** The call a volume is running. Once it is stuck, nobody waits on it and it settles in the background. */
interface Busy { startedAt: number; settled: Promise<void>; result: Promise<unknown>; done: boolean; stuck: boolean; becameStuck: Promise<void>; markStuck(): void }

interface Volume {
  busy?: Busy
  /** Callers blocked on this volume: running its call or queued behind it. */
  waiters: number
  answeredAt?: number
  /** Counts the volume's finished checks, so callers that waited behind one take its answer. */
  checks: number
}

interface Target { at: number; real: string; common: string | null }

const noop = (): void => undefined

/** Whether `key` is the system volume, which is never checked or queued (see above). On Windows every drive is checked. */
function onSystemVolume(key: string, platform: NodeJS.Platform): boolean {
  return platform !== 'win32' && key === sep
}

export class FolderAccessGate {
  private deps: FolderAccessDeps
  private readonly volumes = new Map<string, Volume>()
  private readonly targets = new Map<string, Target>()
  private generation = 0

  constructor(deps: Partial<FolderAccessDeps> = {}) {
    this.deps = { ...defaultDeps(), ...deps }
  }

  /**
   * Resolves once every volume the folders (and their repositories' common directories) are on has
   * answered. Rejects with `signal`'s reason when it aborts first, and with {@link FolderNotAnsweringError}
   * when asked to. What a folder that cannot be read means is the caller's to find out. Relative and empty
   * paths are skipped.
   */
  async ready(paths: Iterable<string | null | undefined>, options: WaitOptions = {}): Promise<void> {
    options.signal?.throwIfAborted()
    const folders = [...new Set([...paths].filter((path): path is string => Boolean(path) && isAbsolute(path!)))]
    if (folders.length === 0) return
    // Ends every branch when this call returns, so a branch still queued on a volume stops counting as its waiter.
    const finished = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, finished.signal]) : finished.signal
    try {
      const mode = options.whenNotAnswering ?? 'wait'
      const ctx: Context = { signal, mode, ...(mode === 'wait' ? {} : { since: this.deps.now() }) }
      await Promise.all(folders.map((folder) => this.folder(folder, ctx).catch((error: unknown) => {
        // Named by the folder the caller asked for, not by the volume it is on.
        throw error instanceof FolderNotAnsweringError ? new FolderNotAnsweringError(error.volume, folder) : error
      })))
    } finally {
      finished.abort(new DOMException('Finished', 'AbortError'))
    }
  }

  /**
   * One read of `path` as its volume's call, so that however many are asked for, a volume that does not answer holds one
   * background thread. Rejects with {@link FolderNotAnsweringError} once it is stuck.
   */
  async read<T>(path: string, op: () => Promise<T>): Promise<T> {
    return await this.call(this.deps.keyOf(path), op, { signal: new AbortController().signal, mode: 'fail' }) as T
  }

  /** For tests: replace what the checks call and forget everything checked so far. */
  reset(deps: Partial<FolderAccessDeps> = {}): void {
    this.deps = { ...defaultDeps(), ...deps }
    this.generation += 1
    this.volumes.clear()
    this.targets.clear()
  }

  private fresh(at: number | undefined): boolean {
    return at !== undefined && this.deps.now() - at < this.deps.recheckMs
  }

  private volumeOf(key: string): Volume {
    let volume = this.volumes.get(key)
    if (!volume) this.volumes.set(key, volume = { waiters: 0, checks: 0 })
    return volume
  }

  private async folder(path: string, ctx: Context): Promise<void> {
    const hit = this.targets.get(path)
    let target: Target
    if (hit && this.fresh(hit.at)) {
      target = hit
      await this.volume(target.real, ctx)
    } else {
      // Finding the target waits for the folder's volume already.
      target = await this.findTarget(path, ctx)
      if (this.targets.size >= TARGET_LIMIT) this.targets.delete(this.targets.keys().next().value!)
      this.targets.set(path, target)
    }
    if (target.common) await this.volume(target.common, ctx)
  }

  /** The folder's resolved path and its repository's resolved common directory. */
  private async findTarget(path: string, ctx: Context): Promise<Target> {
    const real = await this.resolvePath(path, ctx)
    // The lookup reads the folder (its `.git`, or Git does), so it runs only once the folder's volume answered, and as
    // that volume's call: a volume that stops answering in between holds one background thread, however many ask.
    await this.volume(real, ctx)
    const common = await this.call(this.deps.keyOf(real), () => this.deps.commonDir(real), ctx)
    return { at: this.deps.now(), real, common: common ? await this.resolvePath(common, ctx) : null }
  }

  /**
   * `path` with its symlinks resolved, one part at a time, each `lstat` on the volume that part is on, so
   * a link on the system volume into a waiting volume waits on that volume, not on the system volume.
   */
  private async resolvePath(path: string, ctx: Context): Promise<string> {
    const absolute = resolve(path)
    if (this.deps.platform === 'win32') {
      return await this.call(this.deps.keyOf(absolute), () => this.deps.realpath(absolute).catch(() => absolute), ctx) ?? absolute
    }
    const rest = absolute.split(sep).filter(Boolean)
    let current: string = sep
    let links = 0
    while (rest.length) {
      const next = join(current, rest.shift()!)
      const key = this.deps.keyOf(next)
      const stats = await this.call(key, () => this.deps.lstat(next).catch(() => null), ctx)
      // A part that is not there: the rest cannot be resolved further.
      if (!stats) return join(next, ...rest)
      if (stats.isSymbolicLink() && links < MAX_LINKS) {
        links += 1
        const link = await this.call(key, () => this.deps.readlink(next).catch(() => null), ctx)
        if (!link) return join(next, ...rest)
        rest.unshift(...resolve(current, link).split(sep).filter(Boolean))
        current = sep
      } else {
        current = next
      }
    }
    return current
  }

  /** Reads a resolved folder unless its volume answered lately; callers waiting together share one read. */
  private async volume(real: string, ctx: Context): Promise<void> {
    const key = this.deps.keyOf(real)
    if (onSystemVolume(key, this.deps.platform)) return
    const volume = this.volumeOf(key)
    const answered = (): boolean => ctx.since === undefined
      ? this.fresh(volume.answeredAt)
      : volume.answeredAt !== undefined && volume.answeredAt >= ctx.since
    if (answered()) return
    const seen = volume.checks
    const generation = this.generation
    await this.call(key, () => this.deps.probe(real).then(
      () => { if (this.generation === generation) volume.answeredAt = this.deps.now() },
      noop
    ).finally(() => { volume.checks += 1 }), ctx, () => answered() || volume.checks !== seen)
  }

  /**
   * Runs `op` on the volume `key`, one call at a time per volume, so a stuck volume holds one background
   * thread at most and never delays another volume. A call still running after `stuckAfterMs`, or that every
   * caller stopped waiting for, marks the volume not answering: it settles in the background, and no new call
   * starts on that volume until it does. `skip` is asked after waiting behind an earlier call. On the system
   * volume `op` runs at once.
   */
  private async call<T>(key: string, op: () => Promise<T>, ctx: Context, skip?: () => boolean): Promise<T | undefined> {
    if (onSystemVolume(key, this.deps.platform)) {
      ctx.signal.throwIfAborted()
      return await this.until(op(), ctx)
    }
    const volume = this.volumeOf(key)
    volume.waiters += 1
    try {
      for (let busy = volume.busy; busy; busy = volume.busy) await this.until(busy.settled, ctx, key, busy)
      if (skip?.()) return undefined
      const busy = this.start(volume, op)
      return await this.until(busy.result as Promise<T>, ctx, key, busy)
    } finally {
      volume.waiters -= 1
      if (volume.waiters === 0 && volume.busy && !volume.busy.done) volume.busy.markStuck()
    }
  }

  private start(volume: Volume, op: () => Promise<unknown>): Busy {
    let markStuck = noop
    const becameStuck = new Promise<void>((resolveStuck) => { markStuck = resolveStuck })
    const result = Promise.resolve().then(op)
    const busy: Busy = {
      startedAt: this.deps.now(),
      result,
      settled: result.then(noop, noop),
      done: false,
      stuck: false,
      becameStuck,
      markStuck: () => {
        if (busy.done || busy.stuck) return
        busy.stuck = true
        markStuck()
      }
    }
    volume.busy = busy
    const timer = setTimeout(() => {
      // What it answered before no longer counts: work that trusted it would hang a background thread of its own.
      volume.answeredAt = undefined
      busy.markStuck()
    }, this.deps.stuckAfterMs)
    timer.unref?.()
    // First handler on `settled`: the volume is free before any caller queued behind this call looks again.
    void busy.settled.then(() => {
      busy.done = true
      clearTimeout(timer)
      if (volume.busy === busy) volume.busy = undefined
    })
    return busy
  }

  /**
   * `work`, unless the caller's signal aborts first, or (for a caller that does not wait for a volume that is not
   * answering) the volume's call `busy` becomes stuck or has run for as long as a start waits.
   */
  private async until<T>(work: Promise<T>, ctx: Context, key?: string, busy?: Busy): Promise<T> {
    ctx.signal.throwIfAborted()
    const cleanups: Array<() => void> = []
    const stops: Array<Promise<never>> = [new Promise<never>((_, reject) => {
      const onAbort = (): void => reject(ctx.signal.reason ?? new DOMException('Aborted', 'AbortError'))
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      cleanups.push(() => ctx.signal.removeEventListener('abort', onAbort))
    })]
    if (ctx.mode === 'fail' && busy && key) stops.push(busy.becameStuck.then(() => { throw new FolderNotAnsweringError(key) }))
    if (ctx.mode === 'start' && busy && key) {
      stops.push(new Promise<never>((_, reject) => {
        const left = busy.startedAt + this.deps.startWaitMs - this.deps.now()
        const timer = setTimeout(() => reject(new FolderNotAnsweringError(key)), Math.max(0, left))
        timer.unref?.()
        cleanups.push(() => clearTimeout(timer))
      }))
    }
    for (const stop of stops) stop.catch(noop)
    try {
      return await Promise.race([work, ...stops])
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
  }
}

/** The daemon's gate. */
export const folderAccess = new FolderAccessGate()

/** Waits until the volumes of `paths` answer; see {@link FolderAccessGate} and {@link WaitOptions}. */
export function waitForFolderAccess(paths: Iterable<string | null | undefined>, options?: WaitOptions): Promise<void> {
  return folderAccess.ready(paths, options)
}
