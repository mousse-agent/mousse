import { readFileSync } from 'node:fs'
import { threadPullRequestsOf, type ThreadPullRequestSummary } from '../../shared/pullRequests'
import type { Thread } from '../../shared/types'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import type { ThreadDataStore } from '../data/ThreadDataStore'
import type { CodeHost, FoundPullRequest, PushedBranch } from './CodeHost'
import { PullRequestReadError } from './GitHubCodeHost'
import type { ThreadPush, ThreadPushes } from './threadPushes'

/**
 * Lists on each thread the pull requests that came from what was pushed in it, and keeps the state and checks of every
 * listed one right, with no window open. A pull request came from a thread when it is from the branch the thread pushed
 * and holds the commit it pushed, whoever opened it and wherever: `gh`, the website, a button here.
 *
 * It asks the host only for what can still change, everything due in one request, often right after something happened and
 * less and less as time goes by, and has no timer when nothing can.
 */

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
/** A pull request opened by the command after the push exists by then. */
const FIRST_ASK_MS = 3 * SECOND
/** What happens within this time is planned for together. */
const PLAN_MS = SECOND
/** Everything is asked about at gaps of a tenth of the time since something last happened to it, but never sooner than this. */
const MIN_GAP_MS = 30 * SECOND
/** The longest gap for a push with no pull request, and how long one is asked about. */
const PUSH_MAX_GAP_MS = HOUR
const PUSH_KEPT_MS = 14 * 24 * HOUR
const MAX_PUSHES = 1_000
/** The longest gap for a listed pull request, which someone may merge, close or push to elsewhere. */
const PULL_MAX_GAP_MS = 10 * MINUTE
/** Checks that no longer move are given up on once nobody waits for them: the pull request is merged or closed, or its thread archived. */
const STUCK_CHECKS_MS = 6 * HOUR
/** What is due this soon goes along with a request made now. */
const TOGETHER_MS = 10 * SECOND
/** The most pushes, and the most listed pull requests, of one request; the longest waiting go first. */
const MAX_PER_REQUEST = 20

const FAILURE_PAUSE_MS: Partial<Record<PullRequestReadError['kind'], number>> = { 'rate-limited': 10 * MINUTE, error: 2 * MINUTE }
const LASTING_FAILURE_PAUSE_MS = 30 * MINUTE

interface AwaitedPush extends PushedBranch {
  host: string
  threadId: string
  askedAt?: number
  /** The thread pushed the branch again: a pull request with only this commit is there by now, so it is asked about once more. */
  replaced?: true
}

interface FollowedPull {
  url: string
  host: string
  dueAt: number
}

interface ThreadPullRequestDeps {
  threads: Pick<ThreadDataStore, 'getThread' | 'listAllThreads' | 'notePullRequestStates' | 'addPullRequests' | 'on' | 'off'>
  codeHost: Pick<CodeHost, 'onPullRequests' | 'followPullRequests'>
  pushes: Pick<ThreadPushes, 'onPush' | 'collect' | 'flush'>
  /** The thread whose own worktree `folder` is, for a push whose process served several threads. */
  threadOf(folder: string): Promise<string | undefined>
  onRunEnd(listener: (threadId: string) => void): () => void
  /** Where the pushes with no pull request yet are kept. */
  file: string
  clock?: () => number
}

/** When to ask again about what was last asked about at `askedAt` and last had something happen at `at`. */
const nextAsk = (askedAt: number, at: number, max: number): number => askedAt + Math.min(Math.max((askedAt - at) / 10, MIN_GAP_MS), max)

export class ThreadPullRequestService {
  private awaited: AwaitedPush[] = []
  /** When a listed pull request was last asked about, by address, in ms. */
  private readonly askedAt = new Map<string, number>()
  /** What was last seen of a listed pull request's state and checks, by address, and since when; 0 for one that has not changed since the service started. */
  private readonly seen = new Map<string, { standing: string; at: number }>()
  /** When a listed thread, or one below it, last pushed or ended a run. */
  private readonly activeAt = new Map<string, number>()
  private readonly hostPausedUntil = new Map<string, number>()
  private planning: NodeJS.Timeout | undefined
  private timer: NodeJS.Timeout | undefined
  private asking: Promise<void> | undefined
  private keeping: Promise<void> = Promise.resolve()
  private stops: Array<() => void> = []
  private readonly now: () => number

  constructor(private readonly deps: ThreadPullRequestDeps) {
    this.now = deps.clock ?? Date.now
  }

  start(): void {
    if (this.stops.length) return
    this.awaited = readPushes(this.deps.file)
    // One was linked by hand, or its thread was taken out of the archive.
    const listChanged = ({ id }: { id?: string }) => {
      const thread = id === undefined ? undefined : this.deps.threads.getThread(id)
      if (!thread || threadPullRequestsOf(thread).length) this.plan()
    }
    this.deps.threads.on('updated', listChanged)
    this.deps.threads.on('list-changed', listChanged)
    this.stops = [
      () => { this.deps.threads.off('updated', listChanged) },
      () => { this.deps.threads.off('list-changed', listChanged) },
      this.deps.pushes.onPush((pushes) => {
        this.keeping = this.keeping.then(() => this.keep(pushes)).catch((error: unknown) => warn('could not keep what was pushed', error))
      }),
      this.deps.codeHost.onPullRequests((standings) => {
        try {
          this.deps.threads.notePullRequestStates(standings)
        } catch (error) {
          warn('could not keep what the host said', error)
        }
        this.plan()
      }),
      this.deps.onRunEnd((threadId) => {
        void this.deps.pushes.collect().then(() => {
          this.activeAt.set(this.listedThread(threadId), this.now())
          this.plan()
        })
      })
    ]
    this.schedule()
  }

  /** Ends once the pushes made until now are kept. */
  async stop(): Promise<void> {
    if (this.stops.length) await this.deps.pushes.flush()
    await this.keeping
    for (const stop of this.stops.splice(0)) stop()
    for (const timer of [this.planning, this.timer]) clearTimeout(timer)
    this.planning = this.timer = undefined
    await this.asking
  }

  private async keep(pushes: readonly ThreadPush[]): Promise<void> {
    const kept: AwaitedPush[] = []
    for (const { threadId, folder, ...push } of pushes) {
      const pusher = threadId ?? await this.deps.threadOf(folder)
      if (!pusher || !this.deps.threads.getThread(pusher)) continue
      const thread = this.listedThread(pusher)
      for (const other of [...this.awaited, ...kept]) {
        if (other.threadId === thread && other.branch === push.branch && other.host === push.host && other.nameWithOwner === push.nameWithOwner) other.replaced = true
      }
      kept.push({ threadId: thread, ...push })
      this.activeAt.set(thread, this.now())
    }
    if (!kept.length) return
    this.awaited = [...this.awaited, ...kept].slice(-MAX_PUSHES)
    this.save()
    this.plan()
  }

  /** The thread a person sees for this one: the top of its family. */
  private listedThread(threadId: string): string {
    const root = this.deps.threads.getThread(threadId)?.lineage?.rootThreadId
    return root && this.deps.threads.getThread(root) ? root : threadId
  }

  private pushDueAt({ threadId, at, askedAt }: AwaitedPush): number {
    return askedAt === undefined ? at + FIRST_ASK_MS : nextAsk(askedAt, Math.max(at, this.activeAt.get(threadId) ?? 0), PUSH_MAX_GAP_MS)
  }

  /** Listed pull requests that can still change: open ones of threads that are not archived, and any whose checks run. */
  private followed(): FollowedPull[] {
    const followed = new Map<string, FollowedPull>()
    for (const thread of this.deps.threads.listAllThreads()) {
      for (const entry of threadPullRequestsOf(thread)) {
        const host = hostOf(entry.url)
        const dueAt = host && this.pullDueAt(thread, entry)
        if (!host || !dueAt) continue
        const known = followed.get(entry.url)
        if (!known || dueAt < known.dueAt) followed.set(entry.url, { url: entry.url, host, dueAt })
      }
    }
    return [...followed.values()]
  }

  private pullDueAt(thread: Thread, { url, state, checkCounts }: ThreadPullRequestSummary): number | undefined {
    // Checks held for a maintainer's approval do not run.
    const running = checkCounts !== undefined && checkCounts.pending > checkCounts.waiting
    const standing = JSON.stringify([state, checkCounts])
    const before = this.seen.get(url)
    const seen = before?.standing === standing ? before : { standing, at: before || running ? this.now() : 0 }
    this.seen.set(url, seen)
    const awaited = (state === undefined || state === 'open') && !thread.archivedAt
    if (!awaited && !(running && this.now() - seen.at < STUCK_CHECKS_MS)) return undefined
    return nextAsk(this.askedAt.get(url) ?? 0, Math.max(seen.at, this.activeAt.get(thread.id) ?? 0), PULL_MAX_GAP_MS)
  }

  private plan(): void {
    if (!this.stops.length) return
    this.planning ??= setTimeout(() => {
      this.planning = undefined
      this.schedule()
    }, PLAN_MS).unref()
  }

  /** Sets the one timer to what is due first; none when nothing is. */
  private schedule(): void {
    if (!this.stops.length || this.asking) return
    clearTimeout(this.timer)
    this.timer = undefined
    const kept = this.awaited.filter(({ at, threadId }) => this.now() - at < PUSH_KEPT_MS && this.deps.threads.getThread(threadId))
    if (kept.length !== this.awaited.length) {
      this.awaited = kept
      this.save()
    }
    const due = [...this.awaited.map((push) => ({ host: push.host, dueAt: this.pushDueAt(push) })), ...this.followed()]
      .map(({ host, dueAt }) => Math.max(dueAt, this.hostPausedUntil.get(host) ?? 0))
    if (!due.length) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.asking = this.ask().catch((error: unknown) => warn('could not ask the host', error)).finally(() => {
        this.asking = undefined
        this.plan()
      })
    }, Math.max(Math.min(...due) - this.now(), 0)).unref()
  }

  /** One request to each host that has something due. */
  private async ask(): Promise<void> {
    const now = this.now()
    const soon = now + TOGETHER_MS
    const pushes = this.awaited.map((push) => ({ push, host: push.host, dueAt: this.pushDueAt(push) })).filter(({ dueAt }) => dueAt <= soon)
    const pulls = this.followed().filter(({ dueAt }) => dueAt <= soon)
    const first = <T extends { host: string; dueAt: number }>(items: T[], host: string) => items.filter((item) => item.host === host).sort((a, b) => a.dueAt - b.dueAt).slice(0, MAX_PER_REQUEST)
    for (const host of new Set([...pushes, ...pulls].map((item) => item.host))) {
      if ((this.hostPausedUntil.get(host) ?? 0) > now) continue
      // Pushed again while the host answers, a branch is asked about once more after it.
      const asked = first(pushes, host).map(({ push }) => ({ push, last: push.replaced }))
      const urls = first(pulls, host).map(({ url }) => url)
      let found: Awaited<ReturnType<CodeHost['followPullRequests']>>
      try {
        found = await this.deps.codeHost.followPullRequests(host, asked.map(({ push }) => push), urls)
      } catch (error) {
        const kind = error instanceof PullRequestReadError ? error.kind : 'error'
        this.hostPausedUntil.set(host, now + (FAILURE_PAUSE_MS[kind] ?? LASTING_FAILURE_PAUSE_MS))
        continue
      }
      for (const url of urls) this.askedAt.set(url, now)
      asked.forEach(({ push, last }, index) => {
        push.askedAt = now
        const pulls = found[index]
        if (pulls && (pulls.length || last) && this.list(push.threadId, pulls, now)) this.awaited = this.awaited.filter((other) => other !== push)
      })
      if (asked.length) this.save()
    }
  }

  /** Lists what came from a push; false when that could not be written, and is to be tried again. */
  private list(threadId: string, pulls: readonly FoundPullRequest[], now: number): boolean {
    try {
      this.deps.threads.addPullRequests(threadId, pulls)
    } catch (error) {
      warn('could not list a pull request', error)
      return false
    }
    for (const { url } of pulls) {
      this.askedAt.set(url, now)
      this.seen.set(url, { standing: '', at: now })
    }
    return true
  }

  private save(): void {
    try {
      atomicWriteJsonSync(this.deps.file, { pushes: this.awaited })
    } catch (error) {
      warn('could not keep the pushes', error)
    }
  }
}

function warn(what: string, error: unknown): void {
  console.warn(`[thread-pull-requests] ${what}`, { error: error instanceof Error ? error.message : String(error) })
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return undefined
  }
}

function readPushes(file: string): AwaitedPush[] {
  try {
    const { pushes } = JSON.parse(readFileSync(file, 'utf8')) as { pushes: AwaitedPush[] }
    return pushes.slice(-MAX_PUSHES).filter((push) => [push?.threadId, push?.host, push?.nameWithOwner, push?.branch, push?.commit].every((value) => value && typeof value === 'string')
      && Number.isFinite(push.at) && (push.askedAt === undefined || Number.isFinite(push.askedAt)))
  } catch {
    return []
  }
}
