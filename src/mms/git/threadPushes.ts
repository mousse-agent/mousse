import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, watch, type FSWatcher } from 'node:fs'
import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PushedBranch } from './CodeHost'
import { gitHubRunner, type ExecutableRunner } from './ghRunner'
import { parsePushUrls, parseRemoteUrl } from './GitHubCodeHost'

/**
 * Which thread pushed what, told by Git itself, whoever ran it there: an agent, a helper it started, `gh`, or the person
 * in the thread's terminal. Mousse's own Push button says what it pushed itself (`made`).
 *
 * - Who: every process started for a thread carries `threadGitEnv`, so each Git command below it writes one small file of
 *   its own (Git's Trace2 events), marked with the thread, in a folder only this user can read. Git ends the file when the
 *   command ends; it is read then, and deleted. It holds what the list of processes shows while the command runs, its
 *   command line and times, never the content of a file; a command that gets secrets carries no such mark. Git says
 *   nothing and does not wait when it cannot write there.
 * - Whether: Git packs what it sends (`pack-objects`, below the push) only when the server is asked to change something. A
 *   push that is up to date packs nothing, and publishes nothing of the thread's.
 * - What: a branch the server took moves `refs/remotes/<remote>/<branch>` in the repository, which Git logs as `update by
 *   push`. A refused push, a dry run or a fetch logs none. The log is the whole repository's, so a branch in it counts for
 *   a push only when that is where the command sends one: as it says itself, or as Git says for what was checked out. Git
 *   says what the settings are, not what a command line sets for itself (`git -c push.default=…`).
 */

/** A branch a thread pushed, and where to. `threadId` is null when its process serves several threads. */
export interface ThreadPush extends PushedBranch {
  threadId: string | null
  /** The checkout it was pushed from. */
  folder: string
  host: string
}

interface PushCommand {
  /** Git's name for the command: that of the command it runs below, `/`, its own. */
  sid: string
  threadId: string | null
  folder: string
  sends: Sends
  startedAt: number
  endedAt: number
  /** Mousse's own, which says itself that the server took it. */
  own?: true
}

/** What a command line says a push sends. Null stands for the branch that is checked out. */
interface Sends {
  /** The remote it names. */
  remote?: string
  /** Branches there. */
  to: ReadonlyArray<string | null>
  /** Branches here; where they go is the configuration's to say. */
  from: ReadonlyArray<string | null>
  /** Every branch here whose whole name is like the first, there named as the second says: `refs/heads/*`. */
  every: ReadonlyArray<readonly [string, string]>
}

/** One branch that a push sends, and where to. */
interface Send {
  by: RepositoryPush
  place: ReadonlySet<string>
}

interface RepositoryPush extends PushCommand {
  /** Its shared Git folder, the same for all its worktrees. */
  repository: string
  /** For each branch it sends, where it goes, as `<remote>/<branch>`: one place, or several when Git cannot say what was checked out. */
  places: ReadonlyArray<ReadonlySet<string>>
}

const HOUR = 60 * 60_000
const FOLDER_PREFIX = 'mousse-git-'
const THREAD_MARK = 'mousse:'
/** The files of commands that end together are read together. */
const COLLECT_MS = 500
/** A file whose command never said it ended (it was killed) is deleted at this age. */
const ABANDONED_MS = HOUR
/** Git's own are a few thousand bytes; anything can write to the folder. */
const MAX_FILE_BYTES = 1024 * 1024
/**
 * Git logs a pushed branch, then closes the connection and ends: at most this much later. So an ended push is looked into
 * once this has passed: another thread's that logged a branch before it has ended by then too, and both are known.
 */
const LOGGED_BEFORE_END_MS = 3_000
/** How long an ended push is remembered, to tell apart pushes from one repository that follow each other, and what was packed for one. */
const REMEMBERED_MS = HOUR
/** The newest entries read of a log. */
const LOG_ENTRIES = 50

/** The options of `git push` that take the argument after them. */
const WITH_VALUE = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--recurse-submodules'])

const HEADS = 'refs/heads/'
const EVERY_BRANCH = [`${HEADS}*`, `${HEADS}*`] as const

/** `push <remote> <branch>`, `push <remote> <what>:<branch>`, or nothing said. */
function sendsOf(argv: unknown): Sends {
  const args = Array.isArray(argv) ? argv.map(String) : []
  const said = (option: RegExp): boolean => args.some((arg) => option.test(arg))
  const [remote, ...refspecs] = args.slice(args.indexOf('push') + 1).filter((arg, index, all) => !arg.startsWith('-') && !WITH_VALUE.has(all[index - 1]))
  const every: Array<readonly [string, string]> = said(/^--(?:all|branches|mirror)$/) ? [EVERY_BRANCH] : []
  const to: Array<string | null> = []
  // `--tags` alone sends no branch.
  const from: Array<string | null> = refspecs.length || every.length || said(/^--tags?$/) ? [] : [null]
  for (const refspec of refspecs) {
    const [what, place] = refspec.replace(/^\+/, '').split(/:(.*)/s)
    const branch = (place ?? what).replace(HEADS, '')
    if (what.includes('*')) every.push([what, place ?? what])
    else if (!what && !place) every.push(EVERY_BRANCH)
    else if (place === undefined && (branch === 'HEAD' || branch === '@')) to.push(null)
    else (place === undefined ? from : to).push(branch)
  }
  return { ...(remote ? { remote } : {}), to, from, every }
}

/** Where a pattern sends this branch; undefined when it does not. */
function sentAs(branch: string, [here, there]: readonly [string, string]): string | undefined {
  const [start, end] = here.split('*')
  const name = HEADS + branch
  if (name.length < start.length + end.length || !name.startsWith(start) || !name.endsWith(end)) return undefined
  const place = there.replace('*', () => name.slice(start.length, name.length - end.length))
  return place.startsWith(HEADS) ? place.slice(HEADS.length) : undefined
}

/** What Git's event file of a finished command says when it pushed or packed; undefined for any other. */
export function gitCommandOf(events: string): { push: PushCommand } | { packed: string } | undefined {
  if (!/"name":"(?:push|pack-objects)"/.test(events)) return undefined
  let folder: string | undefined
  let sends: Sends = { to: [], from: [], every: [] }
  let startedAt = Number.NaN
  let command: unknown
  let last: Record<string, unknown> = {}
  for (const line of events.split('\n')) {
    if (!line) continue
    try {
      const event: unknown = JSON.parse(line)
      if (!event || typeof event !== 'object') continue
      last = event as Record<string, unknown>
    } catch {
      continue
    }
    if (last.event === 'start') {
      startedAt = Date.parse(String(last.time))
      sends = sendsOf(last.argv)
    } else if (last.event === 'cmd_name') command = last.name
    else if (last.event === 'def_repo' && typeof last.worktree === 'string') folder ??= last.worktree
  }
  const sid = String(last.sid)
  if (command === 'pack-objects') return { packed: sid }
  const endedAt = Date.parse(String(last.time))
  if (command !== 'push' || !folder || Number.isNaN(startedAt) || Number.isNaN(endedAt)) return undefined
  const mark = sid.split('/')[0]
  return { push: { sid, threadId: mark.startsWith(THREAD_MARK) ? mark.slice(THREAD_MARK.length) : null, folder, sends, startedAt, endedAt } }
}

const hasEnded = (events: string): boolean => /"event":"(?:atexit|signal)"/.test(events.slice(events.lastIndexOf('\n', events.length - 2) + 1))

const pusherOf = (push: PushCommand): string => push.threadId ?? push.folder

export class ThreadPushes {
  private folder: string | undefined
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private collecting: Promise<void> = Promise.resolve()
  private hurry = new AbortController()
  private recent: RepositoryPush[] = []
  /** The `sid` of what was packed lately, and when it was seen. */
  private readonly packed = new Map<string, number>()
  private readonly listeners = new Set<(pushes: readonly ThreadPush[]) => void>()

  constructor(private readonly run: ExecutableRunner = gitHubRunner, private readonly tempFolder = tmpdir(), private readonly settleMs = LOGGED_BEFORE_END_MS) {}

  /** Tells `listener` every push from now on, those that ended together in one call; returns how to stop. With no listener left nothing is recorded. */
  onPush(listener: (pushes: readonly ThreadPush[]) => void): () => void {
    this.listeners.add(listener)
    this.open()
    return () => {
      this.listeners.delete(listener)
      if (!this.listeners.size) this.close()
    }
  }

  /** What a process started for the thread needs in its environment; null for one that serves several threads. A trace the person set up stays. */
  env(threadId: string | null, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const own = base.GIT_TRACE2_EVENT
    if (!this.folder || (own && !own.includes(FOLDER_PREFIX))) return {}
    return { GIT_TRACE2_EVENT: this.folder, GIT_TRACE2_PARENT_SID: threadId === null ? '' : `${THREAD_MARK}${threadId}` }
  }

  /** Reads what ended since; resolves once every push of it was told. */
  collect(): Promise<void> {
    return this.next(async () => this.settle(await this.ended()))
  }

  /** As `collect`, without the wait for others that push at the same time: before a stop. */
  async flush(): Promise<void> {
    const { hurry } = this
    hurry.abort()
    await this.collect()
    if (this.hurry === hurry) this.hurry = new AbortController()
  }

  /** A push Mousse itself made for the thread. Remembered at once, for the push of another thread that is being looked into. */
  made(threadId: string, folder: string, { remote, branch, commit }: { remote: string; branch: string; commit: string }): Promise<void> {
    const at = Date.now()
    const known = this.located([{ sid: '', threadId, folder, sends: { remote, to: [branch], from: [], every: [] }, startedAt: at - LOGGED_BEFORE_END_MS, endedAt: at, own: true }])
    return this.next(async () => {
      await known
      this.tell(await this.addressed({ threadId, folder }, [{ to: `${remote}/${branch}`, commit, at }]))
    })
  }

  private next(work: () => Promise<void>): Promise<void> {
    return (this.collecting = this.collecting.then(work).catch((error: unknown) => warn('could not read what Git recorded', error)))
  }

  private tell(pushes: readonly ThreadPush[]): void {
    if (pushes.length) for (const listener of this.listeners) listener(pushes)
  }

  private open(): void {
    if (this.folder) return
    try {
      this.sweep()
      // One level down: Git writes nothing once the folder above is gone, but would make a missing folder a file.
      const folder = join(mkdtempSync(join(this.tempFolder, `${FOLDER_PREFIX}${process.pid}-`)), 'git')
      mkdirSync(folder)
      this.follow(folder)
      process.once('exit', this.close)
    } catch (error) {
      warn('pushes are not seen', error)
    }
  }

  private follow(folder: string): void {
    this.folder = folder
    this.watcher = watch(folder, () => {
      this.timer ??= setTimeout(() => {
        this.timer = undefined
        void this.collect()
      }, COLLECT_MS).unref()
    })
    // Without a watch, what ended is read when a run ends.
    this.watcher.on('error', () => this.watcher?.close())
    this.watcher.unref()
  }

  private readonly close = (): void => {
    process.removeListener('exit', this.close)
    this.watcher?.close()
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.folder) discard(dirname(this.folder))
    this.folder = undefined
  }

  /** Makes the folder again after something cleaned it up, at its own address: what runs has that in its environment. */
  private restore(folder: string): void {
    this.watcher?.close()
    try {
      rmSync(dirname(folder), { recursive: true, force: true })
      mkdirSync(dirname(folder), { mode: 0o700 })
      mkdirSync(folder)
      this.follow(folder)
    } catch (error) {
      this.close()
      warn('pushes are no longer seen', error)
    }
  }

  /** Deletes the folders of services that ended without doing it. */
  private sweep(): void {
    for (const name of readdirSync(this.tempFolder)) {
      const pid = Number(new RegExp(`^${FOLDER_PREFIX}(\\d+)-`).exec(name)?.[1])
      if (!pid || pid === process.pid) continue
      const folder = join(this.tempFolder, name)
      try {
        process.kill(pid, 0)
      } catch (error) {
        const own = !process.getuid || statSync(folder, { throwIfNoEntry: false })?.uid === process.getuid()
        if ((error as NodeJS.ErrnoException).code === 'ESRCH' && own) rmSync(folder, { recursive: true, force: true })
      }
    }
  }

  /** The pushes that ended since the last look; every file of an ended command is deleted. */
  private async ended(): Promise<PushCommand[]> {
    const folder = this.folder
    if (!folder) return []
    const names = await readdir(folder).catch(() => undefined)
    if (!names) {
      if (this.folder === folder) this.restore(folder)
      return []
    }
    const pushes: PushCommand[] = []
    for (const name of names) {
      const file = join(folder, name)
      const info = await lstat(file).catch(() => undefined)
      if (!info) continue
      const events = info.isFile() && info.size <= MAX_FILE_BYTES ? await readFile(file, 'utf8').catch(() => '') : undefined
      if (events !== undefined && !hasEnded(events) && Date.now() - info.mtimeMs < ABANDONED_MS) continue
      await rm(file, { recursive: true, force: true })
      const command = events === undefined ? undefined : gitCommandOf(events)
      if (command && 'push' in command) pushes.push(command.push)
      else if (command) this.packed.set(command.packed, Date.now())
    }
    return pushes
  }

  /** Tells the branches of ended pushes, once those that ran beside them are known too. */
  private async settle(ended: readonly PushCommand[]): Promise<void> {
    let pushes = await this.located(ended)
    while (pushes.length) {
      await delay(this.settleMs, undefined, { ref: false, signal: this.hurry.signal }).catch(() => undefined)
      const later = await this.located(await this.ended())
      const told: ThreadPush[] = []
      for (const push of pushes) told.push(...await this.pushed(push))
      this.tell(told)
      pushes = later
    }
    for (const [sid, at] of this.packed) if (Date.now() - at > REMEMBERED_MS) this.packed.delete(sid)
  }

  /** The pushes with where they went, remembered as rivals of others. */
  private async located(ended: readonly PushCommand[]): Promise<RepositoryPush[]> {
    const pushes: RepositoryPush[] = []
    for (const push of ended) {
      const repository = await this.git(push.folder, 'rev-parse', '--path-format=absolute', '--git-common-dir')
      if (repository) pushes.push({ ...push, repository: repository.trim(), places: await this.places(push) })
    }
    this.recent = [...this.recent.filter((push) => Date.now() - push.endedAt < REMEMBERED_MS), ...pushes]
    return pushes
  }

  /** Whether it sent the server something: what Git packed ran below it. */
  private sent({ sid, own }: PushCommand): boolean {
    return own || [...this.packed.keys()].some((packed) => packed.startsWith(`${sid}/`))
  }

  /** What the server took from this command; of one branch the oldest first. */
  private async pushed(push: RepositoryPush): Promise<ThreadPush[]> {
    if (!this.sent(push)) return []
    const logged = (await this.log(push.folder, '--remotes', '--grep-reflog=^update by push')).reverse()
    return this.addressed(push, this.moved(push, logged))
  }

  /** The pushes of these branches, to the addresses the checkout has for their remotes. */
  private async addressed({ threadId, folder }: Pick<PushCommand, 'threadId' | 'folder'>, entries: readonly LogEntry[]): Promise<ThreadPush[]> {
    if (!entries.length) return []
    const pushes: ThreadPush[] = []
    for (const [remote, urls] of parsePushUrls(await this.git(folder, 'remote', '-v') ?? '')) {
      for (const url of urls) {
        const address = parseRemoteUrl(url)
        const own = entries.filter(({ to }) => to.startsWith(`${remote}/`))
        if (!address || !own.length) continue
        const host = await this.webHost(url, address.host.toLowerCase())
        pushes.push(...own.map(({ to, commit, at }) => ({ threadId, folder, host, nameWithOwner: address.nameWithOwner, branch: to.slice(remote.length + 1), commit, at })))
      }
    }
    return pushes
  }

  /** The host of an address on the web: over SSH it can be a name from the person's own settings, or GitHub's for networks that let only HTTPS out. */
  private async webHost(url: string, host: string): Promise<string> {
    if (host === 'github.com' || /^https?:/i.test(url)) return host
    const settings = await this.run('ssh', ['-G', '--', host]).then(({ stdout }) => stdout, () => '')
    const named = /^hostname (\S+)$/m.exec(settings)?.[1].toLowerCase() ?? host
    return named === 'ssh.github.com' ? 'github.com' : named
  }

  /**
   * What this push moved. Not what another thread may have moved at the same moment, nor what may be from elsewhere: a
   * pull request that is missing can be linked, a wrong one misleads.
   */
  private moved(push: RepositoryPush, logged: readonly LogEntry[]): LogEntry[] {
    const sends = this.recent.filter((other) => other.repository === push.repository && this.sent(other)).flatMap((by) => by.places.map((place) => ({ by, place })))
    const doubtful = unaccounted(logged, sends)
    return logged.filter((entry) => {
      const senders = sends.filter((send) => mayMove(send, entry))
      // Where a push sends for certain is the thread's, also when someone outside sent there too.
      const certain = senders.find(({ place }) => place.size === 1)
      // What two of one thread's may have moved is told once.
      return (certain ?? senders[0])?.by === push && (certain || !doubtful.has(entry)) && senders.every(({ by }) => pusherOf(by) === pusherOf(push))
    })
  }

  /** Where each branch goes that a push sends. */
  private async places(push: PushCommand): Promise<Array<Set<string>>> {
    const { remote, to, from, every } = push.sends
    const here = every.length || [...to, ...from].includes(null) ? await this.checkedOut(push) : []
    const asked = [...from.flatMap((branch) => branch ?? here), ...(every.length ? here : [])]
    const said = asked.length ? await this.git(push.folder, 'for-each-ref', '--format=%(refname:lstrip=2) %(push:lstrip=2) %(push:remotename)', ...asked.map((branch) => HEADS + branch)) : undefined
    const configured = new Map((said ?? '').split('\n').map((line) => line.split(' ')).map(([branch, ...place]) => [branch, place]))
    const remoteOf = (branch: string): string => remote ?? (configured.get(branch)?.[1] || 'origin')
    const placeOf = (branch: string): string => {
      const place = configured.get(branch)?.[0]
      return place && (!remote || place.startsWith(`${remote}/`)) ? place : `${remoteOf(branch)}/${branch}`
    }
    return [
      ...to.map((branch) => new Set((branch ? [branch] : here).map((name) => `${remote}/${name}`))),
      ...from.map((branch) => new Set((branch ? [branch] : here).map(placeOf))),
      // Of every branch, only what was checked out is known to be the thread's.
      ...here.flatMap((branch) => every.flatMap((pattern) => {
        const place = sentAs(branch, pattern)
        return place ? [new Set([`${remoteOf(branch)}/${place}`])] : []
      }))
    ]
  }

  /**
   * The branch that was checked out in its folder when the command read it. Several when that changed about then: Git logs
   * changes in whole seconds.
   */
  private async checkedOut({ folder, startedAt, endedAt }: PushCommand): Promise<string[]> {
    const branches = new Set<string>()
    let branch = (await this.git(folder, 'symbolic-ref', 'HEAD'))?.trim().replace(/^refs\/heads\//, '')
    for (const { at, what } of await this.log(folder, 'HEAD')) {
      const [, before, after] = /^(?:checkout: moving from|Branch: renamed) (?:refs\/heads\/)?(\S+) to (?:refs\/heads\/)?(\S+)$/.exec(what) ?? []
      if (!before) continue
      // Nothing is checked out by name in the middle of a rebase.
      branch ??= after
      if (at + 1000 <= startedAt) break
      if (at <= endedAt) branches.add(branch)
      branch = before
    }
    return [...(branch ? branches.add(branch) : branches)]
  }

  /** The newest entries of the logs `which` names; their times are whole seconds. */
  private async log(folder: string, ...which: string[]): Promise<Array<LogEntry & { what: string }>> {
    const log = await this.git(folder, 'log', '-g', ...which, '-n', String(LOG_ENTRIES), '--date=unix', '--format=%gD %H %gs')
    return (log ?? '').split('\n').flatMap((line) => {
      const [, to, seconds, commit, what] = /^(?:refs\/remotes\/)?(.+?)@\{(\d+)\} ([0-9a-f]+) (.*)$/.exec(line) ?? []
      return to ? [{ to, commit, at: Number(seconds) * 1000, what }] : []
    })
  }

  /** What a Git command says there; undefined when it fails (the checkout is gone, or the answer is no). */
  private async git(folder: string, ...args: string[]): Promise<string | undefined> {
    return this.run('git', args, { cwd: folder, maxOutput: 4 * 1024 * 1024 }).then(({ stdout }) => stdout, () => undefined)
  }
}

interface LogEntry {
  /** The branch that moved, as `<remote>/<branch>`; or `HEAD`. */
  to: string
  commit: string
  at: number
}

function warn(what: string, error: unknown): void {
  console.warn(`[thread-pushes] ${what}`, { error: error instanceof Error ? error.message : String(error) })
}

/** Deletes a folder commands may still write to: gone from its place at once, so none finds half of it. */
function discard(folder: string): void {
  let gone = folder
  try {
    renameSync(folder, `${folder}-gone`)
    gone = `${folder}-gone`
  } catch {
    // Deleted where it is.
  }
  rmSync(gone, { recursive: true, force: true })
}

/** Whether a log entry of that (whole) second can be this command's. */
function loggedBy(push: PushCommand, at: number): boolean {
  return at + 1000 > Math.max(push.startedAt, push.endedAt - LOGGED_BEFORE_END_MS) && at <= push.endedAt
}

const mayMove = ({ by, place }: Send, { to, at }: LogEntry): boolean => place.has(to) && loggedBy(by, at)

/**
 * What moved without a push of these to account for it, and all that this could be instead: a push moves each branch it
 * sends once at most. Gives every move a send of its own, moving others to another of theirs where that makes room.
 */
function unaccounted(moves: readonly LogEntry[], sends: readonly Send[]): Set<LogEntry> {
  const given = new Map<Send, LogEntry>()
  const give = (move: LogEntry, tried: Set<Send>): boolean => sends.some((send) => {
    if (tried.has(send) || !mayMove(send, move)) return false
    tried.add(send)
    const other = given.get(send)
    if (other && !give(other, tried)) return false
    given.set(send, move)
    return true
  })
  const without = new Set<LogEntry>()
  for (const move of moves) {
    const tried = new Set<Send>()
    if (!give(move, tried)) for (const other of [move, ...[...tried].map((send) => given.get(send)!)]) without.add(other)
  }
  return without
}

/** The pushes of every thread of this service. */
export const threadPushes = new ThreadPushes()

/** Added to the environment of every process that runs Git for a thread (`ThreadPushes`); empty while nobody follows pushes. */
export const threadGitEnv = (threadId: string | null, base?: NodeJS.ProcessEnv): Record<string, string> => threadPushes.env(threadId, base)
