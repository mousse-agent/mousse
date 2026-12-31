import { readFileSync } from 'node:fs'
import { threadPullRequestsOf, type ThreadPullRequestSummary } from '../../shared/pullRequests'
import type { Thread } from '../../shared/types'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import type { ThreadDataStore } from '../data/ThreadDataStore'
import type { CodeHost, PushedBranch } from './CodeHost'
import { PullRequestReadError } from './GitHubCodeHost'
import type { ThreadPush, ThreadPushes } from './threadPushes'

/**
 * Lists on each thread the pull requests that came from what was pushed in it, and keeps the state and checks of every
 * listed one right, with no window open. A pull request came from a thread when it is from the branch the thread pushed
 * and holds the commit it pushed, whoever opened it and wherever: `gh`, the website, a button here.
 *
 * It asks the host only for what can still change, everything due in one request, and has no timer when nothing can.
 */

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
/** A pull request opened by the command after the push exists by then. */
const FIRST_ASK_MS = 3 * SECOND
/** Asked at most this often, also at the end of a run. */
const MIN_GAP_MS = 30 * SECOND
/** How long a push is asked about while it has no pull request, at gaps of a tenth of its age. */
const PUSH_KEPT_MS = 14 * 24 * HOUR
const PUSH_MAX_GAP_MS = HOUR
const MAX_PUSHES = 1_000
/** An open pull request with nothing running, which someone may merge, close or push to elsewhere. */
const OPEN_GAP_MS = 10 * MINUTE
/** Checks of a new commit take a moment to show up. */
const CHECKS_START_MS = 3 * MINUTE
/** Checks that never finish are given up on once nobody waits for them: the pull request is merged or closed, or its thread archived. */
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
  threads: Pick<ThreadDataStore, 'getThread' | 'listAllThreads' | 'notePullRequestStates' | 'addPullRequests'>
  codeHost: Pick<CodeHost, 'onPullRequests' | 'followPullRequests'>
  pushes: Pick<ThreadPushes, 'onPush' | 'collect'>
  /** The thread whose own worktree `folder` is, for a push whose process served several threads. */
  threadOf(folder: string): Promise<string | undefined>
  onRunEnd(listener: (threadId: string) => void): () => void
  /** Where the pushes with no pull request yet are kept. */
  file: string
  clock?: () => number
}

const gapAt = (age: number, min: number, max: number): number => Math.min(Math.max(age / 10, min), max)

export class ThreadPullRequestService {
  private awaited: AwaitedPush[] = []
  /** By address, in ms: when a listed pull request was last asked about, and since when its checks run. */
  private readonly askedAt = new Map<string, number>()
  private readonly checksSince = new Map<string, number>()
  /** When a run last ended in a listed thread or below it: what it has is asked about again without the full wait. */
  private readonly runEndedAt = new Map<string, number>()
  private readonly hostPausedUntil = new Map<string, number>()
  private timer: NodeJS.Timeout | undefined
  private asking: Promise<void> | undefined
  private stops: Array<() => void> = []
  private readonly now: () => number

  constructor(private readonly deps: ThreadPullRequestDeps) {
    this.now = deps.clock ?? Date.now
  }

  start(): void {
    if (this.stops.length) return
    this.awaited = readPushes(this.deps.file)
    this.stops = [
      this.deps.pushes.onPush((push) => { void this.pushed(push) }),
      this.deps.codeHost.onPullRequests((standings, askedAt) => {
        try {
          this.deps.threads.notePullRequestStates(standings, askedAt)
        } catch (error) {
          warn('could not keep what the host said', error)
        }
        this.schedule()
      }),
      this.deps.onRunEnd((threadId) => {
        void this.deps.pushes.collect().then(() => {
          this.runEndedAt.set(this.listedThread(threadId), this.now())
          this.schedule()
        })
      })
    ]
    this.schedule()
  }

  async stop(): Promise<void> {
    for (const stop of this.stops.splice(0)) stop()
    clearTimeout(this.timer)
    this.timer = undefined
    await this.asking
  }

  private async pushed({ threadId, folder, ...push }: ThreadPush): Promise<void> {
    const pusher = threadId ?? await this.deps.threadOf(folder)
    if (!pusher || !this.stops.length || !this.deps.threads.getThread(pusher)) return
    const thread = this.listedThread(pusher)
    for (const other of this.awaited) {
      if (other.threadId === thread && other.branch === push.branch && other.host === push.host && other.nameWithOwner === push.nameWithOwner) other.replaced = true
    }
    this.awaited = [...this.awaited, { threadId: thread, ...push }].slice(-MAX_PUSHES)
    for (const { url } of this.listed(thread)) this.checksSince.set(url, this.now())
    this.save()
    this.schedule()
  }

  /** The thread a person sees for this one: the top of its family. */
  private listedThread(threadId: string): string {
    const root = this.deps.threads.getThread(threadId)?.lineage?.rootThreadId
    return root && this.deps.threads.getThread(root) ? root : threadId
  }

  private listed(threadId: string): ThreadPullRequestSummary[] {
    const thread = this.deps.threads.getThread(threadId)
    return thread ? threadPullRequestsOf(thread) : []
  }

  private pushDueAt({ threadId, at, askedAt }: AwaitedPush): number {
    if (askedAt === undefined) return at + FIRST_ASK_MS
    return askedAt + (this.ranSince(threadId, askedAt) ? MIN_GAP_MS : gapAt(askedAt - at, MIN_GAP_MS, PUSH_MAX_GAP_MS))
  }

  private ranSince(threadId: string, askedAt: number): boolean {
    return (this.runEndedAt.get(threadId) ?? 0) > askedAt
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
    const askedAt = this.askedAt.get(url) ?? 0
    const awaited = (state === undefined || state === 'open') && !thread.archivedAt
    // Checks held for a maintainer's approval do not run.
    if (checkCounts && checkCounts.pending > checkCounts.waiting) {
      const since = this.checksSince.get(url) ?? this.now()
      this.checksSince.set(url, since)
      return awaited || this.now() - since < STUCK_CHECKS_MS ? askedAt + gapAt(askedAt - since, MIN_GAP_MS, OPEN_GAP_MS) : undefined
    }
    if (this.now() - (this.checksSince.get(url) ?? 0) > CHECKS_START_MS) this.checksSince.delete(url)
    if (!awaited) return undefined
    return askedAt + (this.checksSince.has(url) || this.ranSince(thread.id, askedAt) ? MIN_GAP_MS : OPEN_GAP_MS)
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
    // Never at once: a burst of changes is planned for together.
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.asking = this.ask().catch((error: unknown) => warn('could not ask the host', error)).finally(() => {
        this.asking = undefined
        this.schedule()
      })
    }, Math.max(Math.min(...due) - this.now(), SECOND)).unref()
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
      const asked = first(pushes, host).map(({ push }) => push)
      const urls = first(pulls, host).map(({ url }) => url)
      try {
        const found = await this.deps.codeHost.followPullRequests(host, asked, urls)
        for (const url of urls) this.askedAt.set(url, now)
        asked.forEach((push, index) => {
          push.askedAt = now
          if (!found[index]?.length && !push.replaced) return
          this.deps.threads.addPullRequests(push.threadId, found[index], now)
          for (const { url } of found[index]) {
            this.askedAt.set(url, now)
            this.checksSince.set(url, now)
          }
          this.awaited = this.awaited.filter((other) => other !== push)
        })
        if (asked.length) this.save()
      } catch (error) {
        const kind = error instanceof PullRequestReadError ? error.kind : 'error'
        this.hostPausedUntil.set(host, now + (FAILURE_PAUSE_MS[kind] ?? LASTING_FAILURE_PAUSE_MS))
      }
    }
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
    return pushes.filter((push) => [push.threadId, push.host, push.nameWithOwner, push.branch, push.commit].every((value) => typeof value === 'string') && typeof push.at === 'number')
  } catch {
    return []
  }
}
