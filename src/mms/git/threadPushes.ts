import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, watch, type FSWatcher } from 'node:fs'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PushedBranch } from './CodeHost'
import { gitHubRunner, type ExecutableRunner } from './ghRunner'
import { parsePushUrls, parseRemoteUrl } from './GitHubCodeHost'

/**
 * Which thread pushed what, told by Git itself, whoever ran it there: an agent, a helper it started, `gh`, the person in
 * the thread's terminal, or one of Mousse's own buttons.
 *
 * - Who: every process started for a thread carries `threadGitEnv`, so each Git command below it writes one small file of
 *   its own (Git's Trace2 events), marked with the thread, in a folder only this user can read. Git ends the file when the
 *   command ends; it is read then, and deleted. It holds what the list of processes shows while the command runs, its
 *   command line and times, never the content of a file. Git says nothing and does not wait when it cannot write there.
 * - Whether: Git packs what it sends (`pack-objects`, below the push) only when the server is asked to change something. A
 *   push that is up to date packs nothing, and publishes nothing of the thread's.
 * - What: a branch the server took moves `refs/remotes/<remote>/<branch>` in the repository, which Git logs as `update by
 *   push`. A refused push, a dry run or a fetch logs none.
 */

/** A branch a thread pushed, and where to. `threadId` is null when its process serves several threads. */
export interface ThreadPush extends PushedBranch {
  threadId: string | null
  /** The checkout it was pushed from. */
  folder: string
  host: string
}

interface PushCommand {
  /** Git's name for the command: that of the command it runs below, `/`, its own. None for Mousse's own push. */
  sid?: string
  threadId: string | null
  folder: string
  args: string[]
  startedAt: number
  endedAt: number
}

/** `repository`: its shared Git folder, the same for all its worktrees. */
type RepositoryPush = PushCommand & { repository: string }

const HOUR = 60 * 60_000
const FOLDER_PREFIX = 'mousse-git-'
const THREAD_MARK = 'mousse:'
/** The files of commands that end together are read together. */
const COLLECT_MS = 500
/** A file whose command never said it ended (it was killed) is deleted at this age. */
const ABANDONED_MS = 24 * HOUR
/**
 * Git logs a pushed branch, then closes the connection and ends: at most this much later. So an ended push is looked into
 * once this has passed: another thread's that logged a branch before it has ended by then too, and both are known.
 */
const LOGGED_BEFORE_END_MS = 3_000
/** How long an ended push is remembered, to tell apart two threads that push from one repository at once. */
const RIVAL_MS = 60_000
/** How long what was packed is remembered; the push it was packed for ends within it. */
const PACKED_MS = HOUR
/** The newest pushes read from a repository's log. */
const LOG_ENTRIES = 50

/** What Git's event file of a finished command says when it pushed or packed; undefined for any other. */
export function gitCommandOf(events: string): { push: PushCommand } | { packed: string } | undefined {
  if (!/"name":"(?:push|pack-objects)"/.test(events)) return undefined
  let folder: string | undefined
  let args: string[] = []
  let startedAt = Number.NaN
  let name: unknown
  let last: Record<string, unknown> = {}
  for (const line of events.split('\n')) {
    if (!line) continue
    try {
      last = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (last.event === 'start') {
      startedAt = Date.parse(String(last.time))
      args = Array.isArray(last.argv) ? last.argv.map(String) : []
    } else if (last.event === 'cmd_name') name = last.name
    else if (last.event === 'def_repo' && typeof last.worktree === 'string') folder ??= last.worktree
  }
  const sid = String(last.sid)
  if (name === 'pack-objects') return { packed: sid }
  const endedAt = Date.parse(String(last.time))
  if (name !== 'push' || !folder || Number.isNaN(startedAt) || Number.isNaN(endedAt)) return undefined
  const mark = sid.split('/')[0]
  return { push: { sid, threadId: mark.startsWith(THREAD_MARK) ? mark.slice(THREAD_MARK.length) : null, folder, args, startedAt, endedAt } }
}

const hasEnded = (events: string): boolean => /"event":"(?:atexit|signal)"/.test(events.slice(events.lastIndexOf('\n', events.length - 2) + 1))

/** The host's name as `gh` knows it: GitHub over the HTTPS port, or a name from the person's SSH settings, is github.com. */
const webHost = (host: string): string => (host.toLowerCase() === 'ssh.github.com' || !host.includes('.') ? 'github.com' : host.toLowerCase())

export class ThreadPushes {
  private folder: string | undefined
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private collecting: Promise<void> = Promise.resolve()
  private recent: RepositoryPush[] = []
  /** The `sid` of what was packed lately, and when it was seen. */
  private readonly packed = new Map<string, number>()
  private readonly listeners = new Set<(push: ThreadPush) => void>()

  constructor(private readonly run: ExecutableRunner = gitHubRunner, private readonly tempFolder = tmpdir(), private readonly settleMs = LOGGED_BEFORE_END_MS) {}

  /** Tells `listener` every push from now on; returns how to stop. With no listener left nothing is recorded. */
  onPush(listener: (push: ThreadPush) => void): () => void {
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

  /** A push Mousse itself just made for the thread, from its Push button. */
  made(threadId: string, folder: string, startedAt: number): Promise<void> {
    const push = { threadId, folder, args: [], startedAt, endedAt: Date.now() }
    return this.next(() => this.settle([push]))
  }

  private next(work: () => Promise<void>): Promise<void> {
    return (this.collecting = this.collecting.then(work).catch((error: unknown) => {
      console.warn('[thread-pushes] could not read what Git recorded', { error: error instanceof Error ? error.message : String(error) })
    }))
  }

  private open(): void {
    if (this.folder) return
    try {
      this.sweep()
      // One level down: Git writes nothing once the folder above is gone, but would make a missing folder a file.
      const folder = join(mkdtempSync(join(this.tempFolder, `${FOLDER_PREFIX}${process.pid}-`)), 'git')
      mkdirSync(folder)
      this.folder = folder
      this.watcher = watch(this.folder, () => {
        this.timer ??= setTimeout(() => {
          this.timer = undefined
          void this.collect()
        }, COLLECT_MS).unref()
      })
      // Without a watch, what ended is read when a run ends.
      this.watcher.on('error', () => this.watcher?.close())
      this.watcher.unref()
      process.once('exit', this.close)
    } catch (error) {
      console.warn('[thread-pushes] pushes are not seen', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private readonly close = (): void => {
    process.removeListener('exit', this.close)
    this.watcher?.close()
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.folder) discard(dirname(this.folder))
    this.folder = undefined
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
        if ((error as NodeJS.ErrnoException).code === 'ESRCH' && statSync(folder, { throwIfNoEntry: false })?.uid === process.getuid?.()) rmSync(folder, { recursive: true, force: true })
      }
    }
  }

  /** The pushes that ended since the last look; every file of an ended command is deleted. */
  private async ended(): Promise<PushCommand[]> {
    const folder = this.folder
    if (!folder) return []
    const names = await readdir(folder).catch(() => undefined)
    if (!names) {
      // Something cleaned the temporary folder up.
      this.close()
      this.open()
      return []
    }
    const pushes: PushCommand[] = []
    for (const name of names) {
      const file = join(folder, name)
      const events = await readFile(file, 'utf8').catch(() => '')
      if (!hasEnded(events)) {
        const written = await stat(file).catch(() => undefined)
        if (written && Date.now() - written.mtimeMs > ABANDONED_MS) await rm(file, { force: true })
        continue
      }
      await rm(file, { force: true })
      const command = gitCommandOf(events)
      if (command && 'push' in command) pushes.push(command.push)
      else if (command) this.packed.set(command.packed, Date.now())
    }
    return pushes
  }

  /** Tells the branches of ended pushes, once those that ran beside them are known too. */
  private async settle(ended: readonly PushCommand[]): Promise<void> {
    let pushes = await this.located(ended)
    while (pushes.length) {
      await delay(this.settleMs, undefined, { ref: false })
      const later = await this.located(await this.ended())
      for (const push of pushes) for (const branch of await this.pushed(push)) for (const listener of this.listeners) listener(branch)
      pushes = later
    }
    for (const [sid, at] of this.packed) if (Date.now() - at > PACKED_MS) this.packed.delete(sid)
  }

  /** The pushes with their repository, remembered as rivals of others. */
  private async located(ended: readonly PushCommand[]): Promise<RepositoryPush[]> {
    const pushes: RepositoryPush[] = []
    for (const push of ended) {
      const repository = await this.git(push.folder, 'rev-parse', '--path-format=absolute', '--git-common-dir')
      if (repository) pushes.push({ ...push, repository: repository.trim() })
    }
    this.recent = [...this.recent.filter((push) => Date.now() - push.endedAt < RIVAL_MS), ...pushes]
    return pushes
  }

  /** Whether it sent the server something: what Git packed ran below it. */
  private sent({ sid }: PushCommand): boolean {
    return sid === undefined || [...this.packed.keys()].some((packed) => packed.startsWith(`${sid}/`))
  }

  /** The branches the server took from this command. */
  private async pushed(push: RepositoryPush): Promise<ThreadPush[]> {
    if (!this.sent(push)) return []
    const log = await this.git(push.folder, 'log', '-g', '--remotes', '--grep-reflog=^update by push', '-n', String(LOG_ENTRIES), '--date=unix', '--format=%gD %H')
    const entries = (log ?? '').split('\n').flatMap((line) => {
      const [, ref, seconds, commit] = /^refs\/remotes\/(.+)@\{(\d+)\} ([0-9a-f]+)$/.exec(line) ?? []
      return ref && loggedBy(push, Number(seconds) * 1000) ? [{ ref, commit, at: Number(seconds) * 1000 }] : []
    }).reverse()
    if (!entries.length) return []
    const remotes = [...parsePushUrls(await this.git(push.folder, 'remote', '-v') ?? '')]
    const branches: ThreadPush[] = []
    for (const { ref, commit, at } of entries) {
      for (const [remote, urls] of remotes) {
        const branch = ref.slice(remote.length + 1)
        if (!ref.startsWith(`${remote}/`) || !await this.isOwn(push, branch, at)) continue
        for (const url of urls) {
          const address = parseRemoteUrl(url)
          if (address) branches.push({ threadId: push.threadId, folder: push.folder, host: webHost(address.host), nameWithOwner: address.nameWithOwner, branch, commit, at })
        }
      }
    }
    return branches
  }

  /**
   * Whether a logged branch is of this push and not of another thread's from the repository at the same time. Then it is
   * of the one whose command names it, or, when none does, of the one that has it checked out. Of nobody when that does
   * not tell: a pull request that is missing can be linked, a wrong one misleads.
   */
  private async isOwn(push: RepositoryPush, branch: string, at: number): Promise<boolean> {
    const near = this.recent.filter((other) => other.repository === push.repository && loggedBy(other, at) && this.sent(other))
    const pusher = (other: PushCommand) => other.threadId ?? other.folder
    // Two of one thread's are told once.
    if (near.find((other) => pusher(other) === pusher(push)) !== push) return false
    if (near.every((other) => pusher(other) === pusher(push))) return true
    let owners = near.filter(({ args }) => args.some((arg) => arg.replace(/^.*:|^\+/, '').replace(/^refs\/heads\//, '') === branch))
    if (!owners.length) {
      const here = await Promise.all(near.map((other) => this.git(other.folder, 'symbolic-ref', '--short', 'HEAD')))
      owners = near.filter((_, index) => here[index]?.trim() === branch)
    }
    return owners.length > 0 && owners.every((other) => pusher(other) === pusher(push))
  }

  /** What a Git command says there; undefined when it fails (the checkout is gone, or the answer is no). */
  private async git(folder: string, ...args: string[]): Promise<string | undefined> {
    return this.run('git', args, { cwd: folder, maxOutput: 4 * 1024 * 1024 }).then(({ stdout }) => stdout, () => undefined)
  }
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

/** The pushes of every thread of this service. */
export const threadPushes = new ThreadPushes()

/** Added to the environment of every process that runs Git for a thread (`ThreadPushes`); empty while nobody follows pushes. */
export const threadGitEnv = (threadId: string | null, base?: NodeJS.ProcessEnv): Record<string, string> => threadPushes.env(threadId, base)
