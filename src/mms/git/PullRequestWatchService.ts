import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  pullRequestIdentityKey,
  relinked,
  remarkActivityTime,
  sameLinkedPullRequest,
  type GitPullRequestInfo,
  type LineCommentRead,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestIdentity,
  type PullRequestWatchEnd,
  type PullRequestWatchMode,
  type PullRequestWatchStatus,
  type ThreadPullRequestLink
} from '../../shared/pullRequests'
import type { Thread } from '../../shared/types'
import { atomicWriteJsonSync } from '../data/AtomicFs'
import type { RunStore } from '../run/RunStore'
import { currentStopGeneration } from '../run/stopGeneration'
import type { ThreadWakePayload } from '../run/types'
import type { CodeHost } from './CodeHost'
import { PullRequestReadError } from './GitHubCodeHost'
import {
  advanceWatchReads,
  changeIds,
  changeKinds,
  completeDelivery,
  cutoffMs,
  dropPendingDeliveries,
  evaluatePullRequestWatch,
  formatPullRequestNotice,
  formatPullRequestWakeEndNotice,
  formatPullRequestWakeLabel,
  formatPullRequestWakeNotice,
  hostTimestamp,
  initialWatchState,
  prepareDeliveries,
  reconcileDue,
  watchEndedLine,
  type WatchState
} from './pullRequestWatch'

/** A review or comment a read reported, with who wrote it and when. */
export interface WatchRemark {
  kind: 'review' | 'comment'
  author: string
  at: number
}

/** `updated`: what changed on a watched pull request (`changes` are the change kinds, or `ended:<reason>`). */
export interface PullRequestWatchUpdate {
  threadId: string
  number: number
  changes: string[]
  /** The head the read saw, the signed-in account it read as, and the remarks it reported (absent on an end). */
  headSha?: string | null
  viewer?: string | null
  remarks?: WatchRemark[]
}

/** `read`: a watched pull request was read; `previousHead` is the head the read before it saw. */
export interface PullRequestWatchRead {
  threadId: string
  headSha: string | null
  previousHead: string | null
  at: number
}

/** A refusal with a code the daemon turns into its own error type. */
export class PullRequestWatchError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PullRequestWatchError'
  }
}

export const WATCH_SIDECAR_FILE = 'pull-request-watch.json'
/** Prefix for background-work ids representing an active agent PR watch (`watch_pull_request`). */
export const PR_WATCH_BACKGROUND_PREFIX = 'pr-watch:'

/** What `startAgentWatch` returns to the `watch_pull_request` tool. */
export interface AgentPullRequestWatchResult {
  watching: boolean
  wasWatching: boolean
  number: number
  url: string
  nameWithOwner: string
  host: string
  state: 'open' | 'merged' | 'closed'
  checks?: GitPullRequestInfo['checks']
}

/** Active agent PR watch summary for the thread's background-work bar. */
export interface ActiveAgentPullRequestWatch {
  id: string
  pr: PullRequestIdentity
  startedAt: string
}
/** Watches one profile runs at once; each polls, so the number is bounded. */
export const MAX_WATCHED_THREADS = 50
const MIN_INTERVAL_MS = 60_000
const MAX_INTERVAL_MS = 600_000
const TICK_MS = 15_000
/** Distinct pull requests read in one tick; the rest stay due and go first in the next. */
const MAX_READS_PER_TICK = 8
/** Requests to the host (a pull request read, a page of line comments) one tick may make; the rest wait for the next. */
const MAX_REQUESTS_PER_TICK = 30
const RATE_LIMIT_PAUSE_MS = 10 * 60_000
const SIGNED_OUT_PAUSE_MAX_MS = 30 * 60_000
const READ_FAILURE_LIMIT = 8
const NOT_FOUND_LIMIT = 3

/** What a watch keeps on disk next to the thread: its state and when it reads next. */
interface Sidecar {
  version: 1
  /** `off` keeps the record so the next watch continues the revision and no id is ever written twice. */
  mode: PullRequestWatchMode
  pr: PullRequestIdentity
  /** Project folder resolved for `pr` when watching a repository outside the thread's own project. */
  folder?: string
  watchRevision: number
  /** The thread's stop generation when the watch was turned on; a higher one means a Stop reached the thread. */
  stopGeneration: number
  state: WatchState
  nextAt: string
  intervalMs: number
  /** A rate limit or a sign-out is being waited out until then. */
  pausedUntil: string | null
  /** When the pull request was last asked about: a run's end cannot bring the next read closer than the interval floor. */
  lastReadAt?: string | null
  ended: { reason: PullRequestWatchEnd; at: string } | null
}

export interface PullRequestWatchDeps {
  threads: {
    getThread(id: string): Thread | undefined
    getThreadDir(id: string): string
    listAllThreads(): Thread[]
    updateThreadMeta(id: string, partial: { pullRequest?: ThreadPullRequestLink }, opts?: { touch?: boolean }): Thread
  }
  codeHost: CodeHost
  /** The folder `gh` runs in for this thread: its project's checkout, which names the same repository as every worktree. */
  folderFor(threadId: string): string | null
  /** The thread's own checkout (its worktree if any, else its project folder) for resolving its branch's PR. */
  checkoutFolderFor?(threadId: string): string | null
  /** False once the thread is in the trash or being purged. */
  isAvailable(threadId: string): boolean
  runStore(): RunStore | null
  /**
   * Writes a system line into the thread, once per `messageId`, and answers only after it is on disk: `delivered` when
   * it wrote it, `already` when the thread already held it. It throws when the line could not be saved.
   */
  notify(threadId: string, text: string, messageId: string): Promise<'delivered' | 'already'>
  /** Posts a framed `thread_wake` notice into the thread's inbox (for `wake` mode watches), idempotent by `key`. */
  wake?(threadId: string, payload: ThreadWakePayload, key: string): Promise<'delivered' | 'already'> | void
  /** Project folders in the profile, used to resolve `owner/repo#N` when `watch_pull_request` names a repository. */
  projectFolders?(): string[]
  /** Called when a thread's agent PR watch starts, stops, or ends so the background-work row refreshes. */
  onChanged?(threadId: string): void
  /** Calls `listener` when a run of any thread ends; returns the unsubscribe function. */
  onRunEnd?(listener: (threadId: string) => void): () => void
  /** Keeps what a read said about the pull request (its state, title, draft) on the threads linked to it. */
  noteStates?(details: readonly PullRequestDetail[]): void
  clock?: () => number
  minIntervalMs?: number
  maxIntervalMs?: number
  tickMs?: number
  maxReadsPerTick?: number
  maxRequestsPerTick?: number
}

interface Due {
  threadId: string
  folder: string
  pr: PullRequestIdentity
}

/**
 * Watches the pull requests of the threads that asked, and tells the thread when checks finish or a review or comment
 * arrives. It only notifies: it never starts a turn, so nothing runs on the person's code or repository without them.
 * Bounded: one read per pull request however many threads watch it, at most `maxReadsPerTick` pull requests per tick, a floor of a minute per thread that doubles while quiet up to ten, a
 * pause for a rate limit or a sign-out, and an end after repeated failures. Each thread's progress is a sidecar file;
 * a notice is delivered through three steps (record, write, complete) so that a restart at any point repeats and loses nothing.
 */
export class PullRequestWatchService extends EventEmitter {
  private readonly entries = new Map<string, Sidecar>()
  private readonly hostPaused = new Map<string, number>()
  /** Per-thread epoch incremented on watch start/stop/mode change so an in-flight start cannot commit after a stop or replacement. */
  private readonly startEpochs = new Map<string, number>()
  /** Line comment pages already read in this tick, so threads with the same position share the request. */
  private pageReads = new Map<string, Promise<LineCommentRead>>()
  private requestsLeft = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private flight: Promise<void> | undefined
  private unsubscribe: (() => void) | undefined
  private stopped = false
  private nudged = false
  /** True until the first tick has run: a notice a restart cut off is replayed then, whatever its schedule. */
  private bootReplay = true
  private readonly clock: () => number
  private readonly minInterval: number
  private readonly maxInterval: number
  private readonly maxReads: number
  private readonly maxRequests: number

  constructor(private readonly deps: PullRequestWatchDeps) {
    super()
    this.clock = deps.clock ?? Date.now
    this.minInterval = deps.minIntervalMs ?? MIN_INTERVAL_MS
    this.maxInterval = deps.maxIntervalMs ?? MAX_INTERVAL_MS
    this.maxReads = deps.maxReadsPerTick ?? MAX_READS_PER_TICK
    this.maxRequests = deps.maxRequestsPerTick ?? MAX_REQUESTS_PER_TICK
  }

  /** Starts the timer (unref'd) and the first tick, which also replays any notice a restart cut off. */
  start(): void {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => { void this.tick() }, this.deps.tickMs ?? TICK_MS)
    this.timer.unref()
    this.unsubscribe = this.deps.onRunEnd?.((threadId) => this.onRunEnded(threadId))
    void this.tick()
  }

  /** Ends the timer and waits for the tick that is running. */
  stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.unsubscribe?.()
    this.unsubscribe = undefined
    return this.flight ?? Promise.resolve()
  }

  /** Asks for a pass soon; several changes made together share it. */
  private nudge(): void {
    if (this.nudged || this.stopped) return
    this.nudged = true
    const timer = setTimeout(() => {
      this.nudged = false
      void this.tick()
    }, 0)
    timer.unref()
  }

  /** One pass over the watched threads. Calls while one runs join it. */
  tick(): Promise<void> {
    if (this.flight) return this.flight
    if (this.stopped) return Promise.resolve()
    const run = this.run().catch((error: unknown) => {
      console.warn('pull request watch tick failed', error instanceof Error ? error.message : String(error))
    })
    this.flight = run.finally(() => { this.flight = undefined })
    return this.flight
  }

  // Turning a watch on and off ------------------------------------------------------------------------------------

  private bumpStartEpoch(threadId: string): number {
    const next = (this.startEpochs.get(threadId) ?? 0) + 1
    this.startEpochs.set(threadId, next)
    return next
  }

  /**
   * Sets the watch of a linked thread. Turning it on (from off or from an ended watch) starts a new one: a new cutoff and
   * an empty memory, so nothing that already happened is reported. Turning on a watch that runs keeps its memory.
   */
  setMode(threadId: string, mode: PullRequestWatchMode, options?: { folder?: string }): PullRequestWatchStatus {
    this.bumpStartEpoch(threadId)
    const thread = this.deps.threads.getThread(threadId)
    if (!thread) throw new PullRequestWatchError('thread_not_found', 'Thread not found')
    const link = thread.pullRequest
    if (!link) throw new PullRequestWatchError('pull_request_not_linked', 'This thread has no pull request to watch.')
    const previous = this.load(threadId)
    const wasWake = previous?.mode === 'wake' && !previous.ended
    const now = this.clock()
    if (mode === 'off') {
      // What was prepared but not yet delivered is withdrawn.
      if (previous) this.saveOrRefuse(threadId, { ...previous, mode: 'off', folder: undefined, ended: null, state: dropPendingDeliveries(previous.state), watchRevision: previous.watchRevision + 1 })
      this.writeLinkWatch(threadId, 'off')
      if (wasWake) this.deps.onChanged?.(threadId)
      return this.status(threadId)
    }
    if (mode !== 'notify' && mode !== 'event' && mode !== 'wake') throw new PullRequestWatchError('invalid_params', 'Unknown watch mode')
    if (!(previous && previous.mode !== 'off' && !previous.ended) && this.activeCount() >= MAX_WATCHED_THREADS) {
      throw new PullRequestWatchError('too_many_watches', `At most ${MAX_WATCHED_THREADS} threads can watch a pull request at once. Turn another watch off first.`)
    }
    const pr: PullRequestIdentity = { host: link.host, nameWithOwner: link.nameWithOwner, number: link.number }
    const running = previous && previous.mode !== 'off' && !previous.ended && sameLinkedPullRequest(previous.pr, pr)
    const revision = (previous?.watchRevision ?? Math.floor(now / 1000)) + 1
    const folder = options?.folder ?? (running ? previous.folder : undefined)
    const next: Sidecar = running
      ? { ...previous, mode, ...(folder ? { folder } : {}), watchRevision: revision }
      : {
          version: 1,
          mode,
          pr,
          ...(folder ? { folder } : {}),
          watchRevision: revision,
          stopGeneration: this.stopGeneration(threadId),
          state: initialWatchState(now),
          nextAt: new Date(now).toISOString(),
          intervalMs: this.minInterval,
          pausedUntil: null,
          ended: null
        }
    this.saveOrRefuse(threadId, next)
    this.writeLinkWatch(threadId, mode)
    if (wasWake || mode === 'wake') this.deps.onChanged?.(threadId)
    this.nudge()
    return this.status(threadId)
  }

  /**
   * Starts a continuous agent PR watch (`wake` mode) for `threadId`, resolving and linking the pull request if needed.
   * Returns `watching: false` when the pull request is already merged or closed.
   */
  async startAgentWatch(threadId: string, pr?: { repo: string; number: number }): Promise<AgentPullRequestWatchResult> {
    const thread = this.deps.threads.getThread(threadId)
    if (!thread) throw new PullRequestWatchError('thread_not_found', 'Thread not found')
    const stopGen = this.stopGeneration(threadId)
    const epoch = this.bumpStartEpoch(threadId)
    const resolved = await this.resolveAgentWatchTarget(threadId, thread, pr)
    const detail = resolved.detail
    if (detail.state === 'merged' || detail.state === 'closed') {
      return {
        watching: false,
        wasWatching: false,
        number: detail.number,
        url: detail.url,
        nameWithOwner: detail.identity.nameWithOwner,
        host: detail.identity.host,
        state: detail.state
      }
    }
    // Re-read thread and check whether Stop, archive, delete, unwatch, or a newer watch landed during the await.
    const currentThread = this.deps.threads.getThread(threadId)
    if (
      !currentThread ||
      !this.deps.isAvailable(threadId) ||
      currentThread.archivedAt ||
      this.stopGeneration(threadId) !== stopGen ||
      this.startEpochs.get(threadId) !== epoch
    ) {
      return {
        watching: false,
        wasWatching: false,
        number: detail.number,
        url: detail.url,
        nameWithOwner: detail.identity.nameWithOwner,
        host: detail.identity.host,
        state: 'open',
        checks: detail.checks
      }
    }
    const previous = this.load(threadId)
    const wasWatching = Boolean(previous && previous.mode === 'wake' && !previous.ended && sameLinkedPullRequest(previous.pr, detail.identity))
    const link: ThreadPullRequestLink = {
      number: detail.number,
      url: detail.url,
      host: detail.identity.host,
      nameWithOwner: detail.identity.nameWithOwner,
      headRefName: detail.headRefName,
      baseRefName: detail.baseRefName,
      headRepository: detail.headRepository,
      isCrossRepository: detail.isCrossRepository,
      linkedAt: new Date(this.clock()).toISOString()
    }
    if (!sameLinkedPullRequest(currentThread.pullRequest, detail.identity)) {
      this.deps.threads.updateThreadMeta(threadId, { pullRequest: relinked(currentThread.pullRequest, link) }, { touch: false })
    }
    const threadFolder = this.deps.folderFor(threadId)
    this.setMode(threadId, 'wake', resolved.folder && resolved.folder !== threadFolder ? { folder: resolved.folder } : undefined)
    return {
      watching: true,
      wasWatching,
      number: detail.number,
      url: detail.url,
      nameWithOwner: detail.identity.nameWithOwner,
      host: detail.identity.host,
      state: 'open',
      checks: detail.checks
    }
  }

  /** Stops the thread's agent PR watch (`wake` mode) without disturbing a user's `notify` watch. */
  stopAgentWatch(threadId: string): { watching: false; wasWatching: boolean; number?: number; nameWithOwner?: string } {
    this.bumpStartEpoch(threadId)
    const thread = this.deps.threads.getThread(threadId)
    const entry = this.load(threadId)
    if (!thread || !entry || entry.mode !== 'wake' || entry.ended) {
      return { watching: false, wasWatching: false }
    }
    const { number, nameWithOwner } = entry.pr
    this.setMode(threadId, 'off')
    return { watching: false, wasWatching: true, number, nameWithOwner }
  }

  /** Active agent PR watch for `threadId`, if any (for the background-work row and archive blockers). */
  activeAgentWatch(threadId: string): ActiveAgentPullRequestWatch | null {
    const thread = this.deps.threads.getThread(threadId)
    const link = thread?.pullRequest
    const entry = this.load(threadId)
    if (!thread || !link || !entry || entry.mode !== 'wake' || entry.ended || !sameLinkedPullRequest(entry.pr, link)) return null
    return { id: `${PR_WATCH_BACKGROUND_PREFIX}${threadId}`, pr: entry.pr, startedAt: entry.state.watchStartedAt }
  }

  private async resolveAgentWatchTarget(
    threadId: string,
    thread: Thread,
    pr?: { repo: string; number: number }
  ): Promise<{ folder: string; detail: PullRequestDetail }> {
    const threadFolder = this.deps.folderFor(threadId)
    const target: { repo: string; number: number; host?: string } | undefined = pr
      ?? (thread.pullRequest ? { repo: thread.pullRequest.nameWithOwner, number: thread.pullRequest.number, host: thread.pullRequest.host } : undefined)
    if (target) {
      const wantedRepo = target.repo.trim().toLowerCase()
      const wantedHost = target.host?.trim().toLowerCase()
      const candidates = [...new Set([threadFolder, ...(this.deps.projectFolders?.() ?? [])].filter((folder): folder is string => Boolean(folder)))]
      for (const folder of candidates) {
        let identity: { host: string; nameWithOwner: string }
        try {
          identity = await this.deps.codeHost.repositoryIdentity(folder)
        } catch {
          continue
        }
        if (identity.nameWithOwner.toLowerCase() !== wantedRepo) continue
        if (wantedHost && identity.host.toLowerCase() !== wantedHost) continue
        try {
          const detail = await this.deps.codeHost.getPullRequestDetail(folder, target.number, { force: true, lineComments: false })
          return { folder, detail }
        } catch (error) {
          throw new PullRequestWatchError('read_failed', `${target.repo}#${target.number} could not be read: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      throw new PullRequestWatchError('project_not_found', `${target.repo} is not one of the person's projects in Mousse, so its pull requests can't be watched.`)
    }
    if (!threadFolder) throw new PullRequestWatchError('project_missing', 'This thread has no project folder. Pass pr as "owner/repo#12" or its link.')
    const lookupFolder = this.deps.checkoutFolderFor?.(threadId) ?? threadFolder
    const lookup = await this.deps.codeHost.lookupPullRequest(lookupFolder, undefined, { force: true })
    if (lookup.state !== 'found') {
      throw new PullRequestWatchError('pull_request_not_linked', 'No pull request is linked to this thread or open for its branch. Pass pr as "owner/repo#12" or its link.')
    }
    try {
      const detail = await this.deps.codeHost.getPullRequestDetail(threadFolder, lookup.pullRequest.number, { force: true, lineComments: false })
      return { folder: threadFolder, detail }
    } catch (error) {
      throw new PullRequestWatchError('read_failed', `Pull request #${lookup.pullRequest.number} could not be read: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * A thread-event automation needs this thread's pull request read: a watch that is on (Notify or Wake serves it too)
   * stays as it is; otherwise one starts in `event` mode, which tells no one and only wakes the automation.
   */
  ensureEventWatch(threadId: string): PullRequestWatchStatus {
    const current = this.status(threadId)
    if ((current.mode === 'notify' || current.mode === 'event' || current.mode === 'wake') && current.state !== 'ended' && current.state !== 'off') return current
    return this.setMode(threadId, 'event')
  }

  /** No automation needs the thread's pull request any more: an `event` watch stops; a Notify watch stays. */
  releaseEventWatch(threadId: string): void {
    if (this.deps.threads.getThread(threadId)?.pullRequest?.watch === 'event') this.setMode(threadId, 'off')
  }

  /** What a thread's watch is doing, for the side card. */
  status(threadId: string): PullRequestWatchStatus {
    const thread = this.deps.threads.getThread(threadId)
    const link = thread?.pullRequest
    const entry = this.load(threadId)
    const base = { threadId, viewer: null as string | null, host: link?.host ?? null }
    if (!entry || !link || !sameLinkedPullRequest(entry.pr, link)) return { ...base, mode: 'off', state: 'off', nextCheckAt: null, ended: null }
    if (entry.ended) return { ...base, mode: 'off', state: 'ended', nextCheckAt: null, ended: entry.ended }
    if (entry.mode === 'off') return { ...base, mode: 'off', state: 'off', nextCheckAt: null, ended: null }
    const paused = entry.pausedUntil !== null && Date.parse(entry.pausedUntil) > this.clock()
    return { ...base, mode: entry.mode, state: paused ? 'paused' : 'watching', nextCheckAt: entry.pausedUntil && paused ? entry.pausedUntil : entry.nextAt, ended: null }
  }

  /** A Stop reached these threads (the one stopped and every subagent below it): their watches end at once. */
  onStopped(threadIds: readonly string[]): void {
    for (const threadId of threadIds) {
      this.bumpStartEpoch(threadId)
      if (!this.isWatched(threadId)) continue
      const entry = this.load(threadId)
      if (entry && entry.mode !== 'off' && !entry.ended) this.end(threadId, 'stopped')
    }
  }

  /** The link was removed or the thread archived or trashed: the watch ends with its line. */
  onEnded(threadId: string, reason: PullRequestWatchEnd): void {
    this.bumpStartEpoch(threadId)
    // An unlink has already cleared the link by now, so only the sidecar can say that the thread was watched.
    const entry = this.load(threadId)
    if (entry && entry.mode !== 'off' && !entry.ended) this.end(threadId, reason)
  }

  /** A run of the thread ended: the next read need not wait, and the interval starts over. */
  onRunEnded(threadId: string): void {
    if (!this.isWatched(threadId)) return
    const entry = this.load(threadId)
    if (!entry || entry.mode === 'off' || entry.ended) return
    // A run's end brings the next read forward, but never closer than the floor to the last one, however many runs end.
    const lastRead = Date.parse(entry.lastReadAt ?? '')
    const at = Math.max(this.clock(), Number.isNaN(lastRead) ? 0 : lastRead + this.minInterval)
    this.save(threadId, { ...entry, nextAt: new Date(at).toISOString(), intervalMs: this.minInterval })
    this.nudge()
  }

  // The tick -----------------------------------------------------------------------------------------------------

  private async run(): Promise<void> {
    try {
      await this.pass()
    } finally {
      this.bootReplay = false
    }
  }

  private async pass(): Promise<void> {
    const now = this.clock()
    this.pageReads = new Map()
    this.requestsLeft = this.maxRequests
    const due: Due[] = []
    for (const thread of this.deps.threads.listAllThreads()) {
      const link = thread.pullRequest
      if (!link?.watch || link.watch === 'off') continue
      // A link an earlier version set to wake the agent now reads Notify.
      if ((link.watch as string) === 'act') this.writeLinkWatch(thread.id, 'notify')
      const entry = this.entryFor(thread.id, link)
      if (!entry || entry.mode === 'off' || entry.ended) continue
      const reason = this.ineligible(thread.id, entry)
      if (reason) {
        if (reason === 'off') continue
        this.end(thread.id, reason)
        continue
      }
      const waiting = Date.parse(entry.nextAt) > now || (entry.pausedUntil !== null && Date.parse(entry.pausedUntil) > now)
      // A notice a restart cut off goes out before anything is read: at the first tick whatever the schedule says, later
      // only when the thread is due, so a sink that keeps failing is retried on the same backoff as a read.
      if (entry.state.pending.length && (this.bootReplay || !waiting)) {
        const result = await this.replay(thread.id, entry.watchRevision)
        if (result === 'ended') {
          const ended = this.entries.get(thread.id)?.ended?.reason
          if (ended) this.emit('updated', { threadId: thread.id, number: entry.pr.number, changes: [`ended:${ended}`] })
        }
        if (result !== 'ok') continue
      }
      const current = this.entries.get(thread.id)
      if (!current || current.watchRevision !== entry.watchRevision || current.mode === 'off' || current.ended) continue
      if (Date.parse(current.nextAt) > now) continue
      if (current.pausedUntil !== null && Date.parse(current.pausedUntil) > now) continue
      if ((this.hostPaused.get(current.pr.host.toLowerCase()) ?? 0) > now) continue
      const folder = current.folder ?? this.deps.folderFor(thread.id)
      if (!folder) {
        // The project was removed: nothing can be read, and nothing will bring it back.
        this.end(thread.id, 'project_missing')
        continue
      }
      due.push({ threadId: thread.id, folder, pr: current.pr })
    }
    due.sort((a, b) => Date.parse(this.entries.get(a.threadId)!.nextAt) - Date.parse(this.entries.get(b.threadId)!.nextAt))
    const groups = new Map<string, Due[]>()
    for (const item of due) {
      const key = pullRequestIdentityKey(item.pr)
      groups.set(key, [...(groups.get(key) ?? []), item])
    }
    let reads = 0
    for (const members of groups.values()) {
      if (this.stopped || reads >= this.maxReads || this.requestsLeft <= 0) break
      const host = members[0].pr.host.toLowerCase()
      if (this.hostIsPaused(host)) continue
      reads++
      this.requestsLeft--
      const captured = new Map(members.map((member) => [member.threadId, this.entries.get(member.threadId)!.watchRevision]))
      let detail: PullRequestDetail | null = null
      let failure: unknown = null
      try {
        // One read serves every thread that watches this pull request.
        detail = await this.deps.codeHost.getPullRequestDetail(members[0].folder, members[0].pr.number, { force: true, lineComments: false })
        if (pullRequestIdentityKey(detail.identity) !== pullRequestIdentityKey(members[0].pr)) {
          throw new PullRequestReadError(`The project's repository is ${detail.identity.nameWithOwner}, not ${members[0].pr.nameWithOwner}, where this pull request is.`, 'not-found')
        }
      } catch (error) {
        failure = error
      }
      if (detail && failure === null) {
        try {
          this.deps.noteStates?.([detail])
        } catch {
          // The sidebar's state is a display; a failed write waits for the next read.
        }
      }
      for (const member of members) {
        // A rate limit met by one thread of the group (or by the read itself) holds back the rest of it.
        if (this.stopped || this.hostIsPaused(host)) break
        await this.processMember(member, captured.get(member.threadId)!, detail, failure)
      }
    }
  }

  private async processMember(member: Due, revision: number, detail: PullRequestDetail | null, failure: unknown): Promise<void> {
    if (!this.current(member.threadId, revision)) return
    if (failure !== null || !detail) {
      this.readFailed(member.threadId, failure)
      return
    }
    const host = member.pr.host.toLowerCase()
    // Out of requests for this tick: the thread stays due and goes first in the next.
    if (this.requestsLeft <= 0 || this.hostIsPaused(host)) return
    const viewer = await this.deps.codeHost.viewerLogin(member.folder)
    if (!this.current(member.threadId, revision) || this.hostIsPaused(host)) return
    const entry = this.entries.get(member.threadId)!
    const state = entry.state
    const startedAt = this.clock()
    const identity = pullRequestIdentityKey(member.pr)
    let incremental: LineCommentRead | undefined
    let reconcile: LineCommentRead | undefined
    try {
      incremental = await this.readPages(`since|${identity}|${state.lineCursor.since}|${state.lineCursor.page}`, () => this.deps.codeHost.listLineCommentsSince(member.folder, member.pr, state.lineCursor))
      if (reconcileDue(state, startedAt) && this.requestsLeft > 0 && !this.hostIsPaused(host) && this.current(member.threadId, revision)) {
        const createdSince = hostTimestamp(cutoffMs(state.watchStartedAt) - 1000)
        reconcile = await this.readPages(`created|${identity}|${createdSince}|${state.reconcile.page}`, () => this.deps.codeHost.listLineCommentsCreatedSince(member.folder, member.pr, createdSince, state.reconcile.page))
      }
    } catch (error) {
      if (this.current(member.threadId, revision)) this.readFailed(member.threadId, error)
      return
    }
    // After the awaits: a Stop, an Off, an unlink or a settle that came meanwhile delivers nothing.
    if (!this.current(member.threadId, revision)) return
    const now = this.clock()
    const lineComments: PullRequestComment[] = [...(incremental?.comments ?? []), ...(reconcile?.comments ?? [])]
    const evaluated = evaluatePullRequestWatch(state, detail, lineComments, viewer, now, { mode: entry.mode })
    let next = advanceWatchReads(evaluated.next, { incremental, reconcile }, now)
    next = { ...next, readFailures: 0, notFound: 0 }
    const changed = evaluated.changes.length > 0
    // An `event` watch tells no one: what it reports is remembered as delivered, and only the automation wakes.
    const silent = entry.mode === 'event'
    if (silent && changed) next = { ...next, deliveredIds: [...next.deliveredIds, ...changeIds(evaluated.changes)] }
    this.emit('read', { threadId: member.threadId, headSha: detail.headSha || null, previousHead: state.headSha, at: now })
    // The baseline only records, so it does not count as a quiet read.
    const intervalMs = changed || state.baseline ? this.minInterval : Math.min(entry.intervalMs * 2, this.maxInterval)
    // One notice for everything that changed (and in `wake` mode, a one-time wake on merge/close before ending).
    const idPrefix = `pr-update:${member.threadId}:${entry.watchRevision}`
    const notices: Array<{ idPrefix: string; text: string; ids: string[]; delivery?: 'notify' | 'wake'; label?: string; endAfter?: PullRequestWatchEnd }> = []
    if (entry.mode === 'wake') {
      const wakeId = `${idPrefix}:${next.seq}`
      if (changed) {
        notices.push({
          idPrefix,
          delivery: 'wake',
          label: formatPullRequestWakeLabel(evaluated.changes, detail.identity, evaluated.ended === 'wake_limit' ? 'wake_limit' : null),
          text: formatPullRequestWakeNotice(evaluated.changes, detail, { wakeId, wakeLimitReached: evaluated.ended === 'wake_limit' }),
          ids: changeIds(evaluated.changes),
          ...(evaluated.ended === 'wake_limit' ? { endAfter: 'wake_limit' as const } : {})
        })
      } else if (evaluated.ended === 'merged' || evaluated.ended === 'closed') {
        notices.push({
          idPrefix,
          delivery: 'wake',
          label: formatPullRequestWakeLabel([], detail.identity, evaluated.ended),
          text: formatPullRequestWakeEndNotice(evaluated.ended, detail, wakeId),
          ids: [],
          endAfter: evaluated.ended
        })
      }
    } else if (changed && !silent) {
      notices.push({ idPrefix, text: formatPullRequestNotice(evaluated.changes, detail), ids: changeIds(evaluated.changes) })
    }
    const prepared = prepareDeliveries(next, notices, now)
    // Step 1 must be on disk before the thread is written to: if it cannot be written, nothing is delivered and the read repeats.
    try {
      this.saveStrict(member.threadId, { ...entry, state: prepared.next, intervalMs, nextAt: new Date(now + intervalMs).toISOString(), pausedUntil: null, lastReadAt: new Date(startedAt).toISOString() })
    } catch (error) {
      if (this.current(member.threadId, revision)) this.readFailed(member.threadId, error)
      return
    }
    const replayed = await this.replay(member.threadId, revision)
    if (replayed === 'failed') return
    if (changed) {
      this.emit('updated', {
        threadId: member.threadId,
        number: detail.number,
        changes: changeKinds(evaluated.changes),
        headSha: detail.headSha || null,
        viewer,
        remarks: evaluated.changes.flatMap((change): WatchRemark[] =>
          change.kind === 'review' ? [{ kind: 'review' as const, author: change.review.author, at: Date.parse(remarkActivityTime(change.review.submittedAt, change.review.editedAt) ?? '') }]
            : change.kind === 'comment' ? [{ kind: 'comment' as const, author: change.comment.author, at: Date.parse(remarkActivityTime(change.comment.createdAt, change.comment.editedAt) ?? '') }]
              : [])
      })
    }
    if (replayed === 'ended') {
      const ended = this.entries.get(member.threadId)?.ended?.reason
      if (ended) this.emit('updated', { threadId: member.threadId, number: detail.number, changes: [`ended:${ended}`] })
      return
    }
    if (evaluated.ended && this.current(member.threadId, revision)) this.end(member.threadId, evaluated.ended)
  }

  // Delivery -----------------------------------------------------------------------------------------------------

  /**
   * Steps 2 and 3 of a delivery for every notice prepared and not yet complete: write it into the thread (idempotent by
   * the delivery id), then record its remarks as delivered. A terminal `endAfter` delivery persists `ended` in the same
   * atomic write as completing the delivery so no crash window can re-deliver it. Returns `'ok'` when all pending items
   * drained without ending the watch, `'ended'` when a terminal `endAfter` completed and ended the watch, or `'failed'`
   * when delivery failed or the watch became ineligible.
   */
  private async replay(threadId: string, revision: number): Promise<'ok' | 'ended' | 'failed'> {
    for (;;) {
      const entry = this.entries.get(threadId)
      if (!entry || entry.watchRevision !== revision) return 'failed'
      const delivery = entry.state.pending[0]
      if (!delivery) return 'ok'
      const reason = this.ineligible(threadId, entry)
      if (reason) {
        this.save(threadId, { ...entry, state: dropPendingDeliveries(entry.state) })
        if (reason !== 'off') this.end(threadId, reason)
        return 'failed'
      }
      try {
        if (delivery.delivery === 'wake' && this.deps.wake) {
          await this.deps.wake(
            threadId,
            {
              kind: 'thread_wake',
              wakeId: delivery.deliveryId,
              label: delivery.label ?? 'Following up · pull request update',
              brief: `Pull request #${entry.pr.number} update`,
              text: delivery.text,
              attention: 'needed'
            },
            `pr-watch:${delivery.deliveryId}`
          )
        } else {
          await this.deps.notify(threadId, delivery.text, `msg:${delivery.deliveryId}`)
        }
      } catch (error) {
        if (this.current(threadId, revision)) this.readFailed(threadId, error)
        return 'failed'
      }
      const after = this.entries.get(threadId)
      if (!after || after.watchRevision !== revision) return 'failed'
      const completed = completeDelivery(after.state, delivery.deliveryId)
      // The delivery must have left the queue, or this loop would never end.
      if (completed === after.state) return 'failed'
      const endReason = delivery.endAfter
      // Step 3 is not acknowledged unless it is on disk. For terminal deliveries (`endAfter`), persist `ended` in the
      // same atomic write so a restart immediately after delivery never leaves the watch active.
      try {
        if (endReason) {
          const endedAt = new Date(this.clock()).toISOString()
          this.saveStrict(threadId, {
            ...after,
            ended: { reason: endReason, at: endedAt },
            state: dropPendingDeliveries(completed),
            watchRevision: after.watchRevision + 1
          })
        } else {
          this.saveStrict(threadId, { ...after, state: completed })
        }
      } catch (error) {
        if (this.current(threadId, revision)) this.readFailed(threadId, error)
        return 'failed'
      }
      if (endReason) {
        if (endReason !== 'unlinked') this.writeLinkWatch(threadId, 'off')
        if (after.mode === 'wake') this.deps.onChanged?.(threadId)
        return 'ended'
      }
    }
  }

  // Failures and ends --------------------------------------------------------------------------------------------

  private readFailed(threadId: string, error: unknown): void {
    const entry = this.entries.get(threadId)
    if (!entry) return
    const now = this.clock()
    const kind = error instanceof PullRequestReadError ? error.kind : 'error'
    if (kind === 'rate-limited') {
      // Waiting it out is not a failure; every watch on the host waits.
      const until = now + RATE_LIMIT_PAUSE_MS
      this.hostPaused.set(entry.pr.host.toLowerCase(), until)
      for (const [id, other] of this.entries) {
        if (other.mode !== 'off' && !other.ended && other.pr.host.toLowerCase() === entry.pr.host.toLowerCase()) {
          this.save(id, { ...other, pausedUntil: new Date(until).toISOString(), nextAt: new Date(until).toISOString() })
        }
      }
      return
    }
    const state: WatchState = { ...entry.state }
    if (kind === 'not-found') state.notFound += 1
    else state.readFailures += 1
    if (kind === 'not-found' && state.notFound >= NOT_FOUND_LIMIT) {
      this.save(threadId, { ...entry, state })
      this.end(threadId, 'not_found')
      return
    }
    if (kind !== 'not-found' && state.readFailures >= READ_FAILURE_LIMIT) {
      this.save(threadId, { ...entry, state })
      this.end(threadId, kind === 'unauthenticated' || kind === 'not-github' || kind === 'gh-missing' ? 'signed_out' : 'read_failures')
      return
    }
    const signedOut = kind === 'unauthenticated' || kind === 'not-github' || kind === 'gh-missing'
    // A sign-out waits longer each time, up to half an hour; any other failure doubles the interval up to the cap.
    const intervalMs = signedOut ? Math.min(Math.max(entry.intervalMs * 2, RATE_LIMIT_PAUSE_MS), SIGNED_OUT_PAUSE_MAX_MS) : Math.min(entry.intervalMs * 2, this.maxInterval)
    const until = new Date(now + intervalMs).toISOString()
    this.save(threadId, { ...entry, state, intervalMs, nextAt: until, pausedUntil: signedOut ? until : null })
  }

  /** Ends the watch: nothing more is read, the link says it is off, and the thread gets a line that names why. */
  private end(threadId: string, reason: PullRequestWatchEnd): void {
    const entry = this.entries.get(threadId) ?? this.load(threadId)
    if (!entry) return
    const wasWake = entry.mode === 'wake' && !entry.ended
    const now = new Date(this.clock()).toISOString()
    this.save(threadId, { ...entry, ended: { reason, at: now }, state: dropPendingDeliveries(entry.state), watchRevision: entry.watchRevision + 1 })
    if (reason !== 'unlinked') this.writeLinkWatch(threadId, 'off')
    if (wasWake) this.deps.onChanged?.(threadId)
    if (reason === 'trashed') return
    // A `wake` watch already delivered a framed wake notice for merged/closed/wake_limit; skip a duplicate passive line.
    if (!(wasWake && (reason === 'merged' || reason === 'closed' || reason === 'wake_limit'))) {
      const line = watchEndedLine(reason, entry.pr.number)
      void this.deps.notify(threadId, line, `msg:pr-watch-ended:${threadId}:${entry.watchRevision}`).catch(() => undefined)
    }
    this.emit('updated', { threadId, number: entry.pr.number, changes: [`ended:${reason}`] })
  }

  /** Why this watch may not deliver now, or null. `off` means it was turned off and is only to be skipped. */
  private ineligible(threadId: string, entry: Sidecar): PullRequestWatchEnd | 'off' | null {
    const thread = this.deps.threads.getThread(threadId)
    if (!thread || !this.deps.isAvailable(threadId)) return 'trashed'
    if (thread.archivedAt) return 'archived'
    const link = thread.pullRequest
    if (!link || !sameLinkedPullRequest(link, entry.pr)) return 'unlinked'
    if (!link.watch || link.watch === 'off' || entry.mode === 'off') return 'off'
    // Any Stop that reached the thread, whichever entry point, raised its generation.
    if (this.stopGeneration(threadId) !== entry.stopGeneration) return 'stopped'
    return null
  }

  /** The entry is still the one a read began with and the thread may still receive. */
  private current(threadId: string, revision: number): boolean {
    const entry = this.entries.get(threadId)
    if (!entry || entry.watchRevision !== revision || entry.ended || entry.mode === 'off') return false
    const reason = this.ineligible(threadId, entry)
    if (reason === null) return true
    if (reason !== 'off') this.end(threadId, reason)
    return false
  }

  private stopGeneration(threadId: string): number {
    const store = this.deps.runStore()
    return store ? currentStopGeneration(store, threadId) : 0
  }

  /** Whether the thread's link says it is watched; cheap, so every run end and Stop can ask. */
  private isWatched(threadId: string): boolean {
    const watch = this.deps.threads.getThread(threadId)?.pullRequest?.watch
    return Boolean(watch && watch !== 'off')
  }

  private activeCount(): number {
    let count = 0
    for (const thread of this.deps.threads.listAllThreads()) {
      const watch = thread.pullRequest?.watch
      if (watch && watch !== 'off') count++
    }
    return count
  }

  // Storage ------------------------------------------------------------------------------------------------------

  /** The sidecar of a thread that is watched by its link: made new when it is missing, unreadable, or for another pull request. */
  private entryFor(threadId: string, link: ThreadPullRequestLink): Sidecar | undefined {
    const existing = this.load(threadId)
    if (existing && sameLinkedPullRequest(existing.pr, link)) return existing
    const now = this.clock()
    const fresh: Sidecar = {
      version: 1,
      mode: link.watch === 'wake' ? 'wake' : link.watch === 'event' ? 'event' : 'notify',
      pr: { host: link.host, nameWithOwner: link.nameWithOwner, number: link.number },
      watchRevision: (existing?.watchRevision ?? Math.floor(now / 1000)) + 1,
      stopGeneration: this.stopGeneration(threadId),
      state: initialWatchState(now),
      nextAt: new Date(now).toISOString(),
      intervalMs: this.minInterval,
      pausedUntil: null,
      ended: null
    }
    this.save(threadId, fresh)
    return fresh
  }

  private path(threadId: string): string | null {
    try {
      return join(this.deps.threads.getThreadDir(threadId), WATCH_SIDECAR_FILE)
    } catch {
      return null
    }
  }

  private load(threadId: string): Sidecar | undefined {
    const cached = this.entries.get(threadId)
    if (cached) return cached
    const file = this.path(threadId)
    if (!file || !existsSync(file)) return undefined
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as Sidecar
      if (value?.version !== 1 || !value.state || !value.pr) return undefined
      // A watch an older Mousse ended because its thread was archived says so as `settled`.
      if ((value.ended?.reason as string | undefined) === 'settled') value.ended = { ...value.ended!, reason: 'archived' }
      const current = notifyOnly(value)
      this.entries.set(threadId, current)
      return current
    } catch {
      return undefined
    }
  }

  /**
   * Writes the state, and only then makes it the state in memory: a write that fails throws and leaves the previous state.
   * Used wherever a failed write would break the handoff (before a delivery, after it, and when the person changes the watch).
   */
  private saveStrict(threadId: string, entry: Sidecar): void {
    const file = this.path(threadId)
    if (!file) throw new Error('The thread folder is not available to save the watch.')
    atomicWriteJsonSync(file, entry)
    this.entries.set(threadId, entry)
  }

  /** `saveStrict` for a change a person asked for: a refusal they can read when it cannot be saved. */
  private saveOrRefuse(threadId: string, entry: Sidecar): void {
    try {
      this.saveStrict(threadId, entry)
    } catch (error) {
      throw new PullRequestWatchError('watch_not_saved', `The watch could not be saved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Memory first, then the file, for what is only a schedule or a counter: a failed write is repeated by the next one. */
  private save(threadId: string, entry: Sidecar): void {
    this.entries.set(threadId, entry)
    const file = this.path(threadId)
    if (!file) return
    try {
      atomicWriteJsonSync(file, entry)
    } catch (error) {
      console.warn('pull request watch state could not be saved', { threadId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  private hostIsPaused(host: string): boolean {
    return (this.hostPaused.get(host) ?? 0) > this.clock()
  }

  /** A page read shared by the threads of one tick that ask for the same position; every read spends requests from the tick's budget. */
  private async readPages(key: string, read: () => Promise<LineCommentRead>): Promise<LineCommentRead> {
    const shared = this.pageReads.get(key)
    if (shared) return shared
    const started = read().then((result) => {
      this.requestsLeft -= Math.max(1, result.pages ?? 1)
      return result
    })
    this.pageReads.set(key, started)
    try {
      return await started
    } catch (error) {
      this.pageReads.delete(key)
      throw error
    }
  }

  private writeLinkWatch(threadId: string, watch: PullRequestWatchMode): void {
    try {
      const link = this.deps.threads.getThread(threadId)?.pullRequest
      if (!link || link.watch === watch) return
      this.deps.threads.updateThreadMeta(threadId, { pullRequest: { ...link, watch } }, { touch: false })
    } catch {
      // The thread is being removed; nothing to show.
    }
  }
}

/**
 * A sidecar as a watch that only notifies keeps it. One an earlier version wrote for a watch that woke the agent reads as
 * Notify, and the wakes it had prepared are dropped. The remarks in them were not remembered yet, so the next read
 * reports them as a notice; a check result in them was already recorded as seen, so it is not reported again.
 */
function notifyOnly(entry: Sidecar): Sidecar {
  const legacy = entry as Omit<Sidecar, 'mode'> & { mode: string }
  if (legacy.mode !== 'act' && !entry.state.pending.some((delivery) => (delivery as { mode?: string }).mode === 'act')) return entry
  const pending = entry.state.pending.filter((delivery) => (delivery as { mode?: string }).mode !== 'act')
  return { ...entry, mode: legacy.mode === 'act' ? 'notify' : entry.mode, state: { ...entry.state, pending } }
}
