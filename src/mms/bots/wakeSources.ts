import {
  isReviewAcknowledgement,
  remarkEditedAfter,
  type PullRequestCheck,
  type PullRequestComment,
  type PullRequestReview
} from '../../shared/pullRequests'
import { wakeCheckNames, wakeOnFits, type BotWakeEvent, type BotWakeFired } from '../../shared/bots/personal/wakes'

/**
 * What a bot's wakes wait on, read from the rest of Mousse (`BotEngineHost.wakeThread`, `pullRequestState`): a thread of
 * the owner's as it stands now, and a pull request of a repository the owner has as a project. `MmsProfileServices`
 * wires the reads; these only decide.
 */

/**
 * `runId`: the run it works on now, when running; a wake set then waits for that run's end. `busy`, when running or idle
 * and the reader can tell (`WakeThreadDeps.busy`): whether the thread is still busy, for a wake on its being done.
 */
export type WakeThreadState = { state: 'running' | 'idle' | 'archived' | 'deleted' | 'unreachable'; title?: string; runId?: string; lastRun?: { status: string; endedAt?: string }; busy?: boolean }

export interface WakeThreadDeps {
  /** The thread's record; undefined when it is gone. */
  thread(threadId: string): { name?: string; archivedAt?: string } | undefined
  /** Whether the thread is in the trash or being deleted. */
  trashed(threadId: string): boolean
  /** Whether a bot whose home thread is `from` may see the thread (`botThreadReach`). */
  reachable(from: string, threadId: string): boolean
  /** Whether a run of the thread works, waits its turn, or is paused by a usage limit (it goes on by itself). */
  working(threadId: string): boolean
  /** The thread's newest run. */
  lastRun(threadId: string): { status: string; endedAt?: string | null } | undefined
  /**
   * The run the thread works on now (live, paused, the one its turn still saves though it ended, or the first waiting
   * its turn); undefined when none.
   */
  currentRun?(threadId: string): string | undefined
  /** One run of the thread, and whether it has ended; undefined when it is unknown. */
  run?(threadId: string, runId: string): { status: string; endedAt?: string | null; ended: boolean } | undefined
  /**
   * Whether the thread is still busy for thread `from`: a run live or queued, or anything it started or that waits to
   * start its next turn (the rule a subagent's result waits on, `childBusy`), or a wake-up of its own still to come
   * besides one waiting for `from` to be done (two threads waiting for each other to be done would wait for ever).
   */
  busy?(threadId: string, from: string): boolean
}

/**
 * A thread as a wake sees it. Deleted (or trashed) and archived come before reach: a gone thread is gone for anyone.
 * `runId`: the run a wake waits for. Once it has ended the thread is done for that wake, with that run's outcome, though
 * a later run works now; while it works the thread is running, though another run of it just ended.
 */
export function wakeThreadState(deps: WakeThreadDeps, from: string, threadId: string, runId?: string, settled?: boolean): WakeThreadState {
  const thread = deps.thread(threadId)
  if (!thread || deps.trashed(threadId)) return { state: 'deleted' }
  if (!deps.reachable(from, threadId)) return { state: 'unreachable' }
  const title = thread.name?.trim() || undefined
  if (thread.archivedAt) return { state: 'archived', ...(title ? { title } : {}) }
  // Read only for a wake on the thread being done (`settled`): the other wakes never use it.
  const busy = settled && deps.busy ? { busy: deps.busy(threadId, from) } : {}
  const awaited = runId ? deps.run?.(threadId, runId) : undefined
  if (awaited?.ended) return { state: 'idle', ...(title ? { title } : {}), lastRun: { status: awaited.status, ...(awaited.endedAt ? { endedAt: awaited.endedAt } : {}) }, ...busy }
  if (awaited) return { state: 'running', ...(title ? { title } : {}), runId: runId!, ...busy }
  const last = () => {
    const run = deps.lastRun(threadId)
    return run ? { lastRun: { status: run.status, ...(run.endedAt ? { endedAt: run.endedAt } : {}) } } : {}
  }
  if (deps.working(threadId)) {
    const current = deps.currentRun?.(threadId)
    // A turn still saving a run that ended, with nothing else to do, is done: its last run says how it ended.
    return { state: 'running', ...(title ? { title } : {}), ...(current ? { runId: current } : {}), ...busy, ...(busy.busy === false ? last() : {}) }
  }
  return { state: 'idle', ...(title ? { title } : {}), ...last(), ...busy }
}

/** Whether a thread working or idle is done, for a wake on `settled`: not busy, or, read with no `busy`, idle. */
function threadDone(seen: WakeThreadState): boolean {
  return seen.busy === undefined ? seen.state === 'idle' : !seen.busy
}

/** Checks belong to headSha in the same host read; never reuse checks from an earlier head. */
export interface WakePullRequestState {
  state: 'open' | 'closed' | 'merged'
  title?: string
  headSha?: string
  checkRuns?: Array<Pick<PullRequestCheck, 'name' | 'state' | 'completedAt'>>
  reviews?: Array<Pick<PullRequestReview, 'id' | 'state' | 'author' | 'submittedAt' | 'editedAt'>>
  comments?: Array<Pick<PullRequestComment, 'id' | 'author' | 'body' | 'createdAt' | 'editedAt' | 'path'>>
  /** Signed-in viewer login for this host; used to skip the viewer's own PR comments. */
  viewer?: string | null
  /** When it merged or closed, by the host's clock. */
  mergedAt?: string | null
  closedAt?: string | null
}

export interface PullRequestStateDeps {
  /** The folders of the owner's projects. */
  folders(): string[]
  /** "owner/name" of a folder's repository (its code host's identity); throws when it has none. */
  repository(folder: string): Promise<string>
  /** A pull request of the folder's repository: its state and title; with `notBefore`, as read from then on. */
  pullRequest(folder: string, number: number, fresh?: { notBefore: number }): Promise<WakePullRequestState>
}

/**
 * A pull request's state, read through the first of the owner's projects whose repository is `repo` (compared without
 * case, as GitHub names them). `none` when no project is that repository; `problem` when the read failed.
 */
export async function pullRequestStateOf(deps: PullRequestStateDeps, repo: string, number: number, fresh?: { notBefore: number }): Promise<WakePullRequestState | { none: true } | { problem: string }> {
  const wanted = repo.trim().toLowerCase()
  for (const folder of deps.folders()) {
    let name: string
    try {
      name = await deps.repository(folder)
    } catch {
      continue
    }
    if (name.toLowerCase() !== wanted) continue
    try {
      const read = await deps.pullRequest(folder, number, fresh)
      return {
        state: read.state,
        ...(read.title ? { title: read.title } : {}),
        ...(read.headSha ? { headSha: read.headSha } : {}),
        ...(read.checkRuns ? { checkRuns: read.checkRuns } : {}),
        ...(read.reviews ? { reviews: read.reviews } : {}),
        ...(read.comments ? { comments: read.comments } : {}),
        ...(read.viewer !== undefined ? { viewer: read.viewer } : {}),
        ...(read.mergedAt ? { mergedAt: read.mergedAt } : {}),
        ...(read.closedAt ? { closedAt: read.closedAt } : {})
      }
    } catch (error) {
      return { problem: error instanceof Error ? error.message : String(error) }
    }
  }
  return { none: true }
}

// -- What a wake decides from those reads ------------------------------------------------------------------------------
//
// One decider for every wake that waits on a thread or a pull request: a personal bot's (`BotEngine`) and a thread
// agent's (`ThreadWakes`). Each reads the thread or the pull request its own way, then asks these.

type ThreadWakeEvent = Extract<BotWakeEvent, { kind: 'thread' }>
/** How often one wake, a bot's or a thread's, reads its pull request. */
export const PR_WAKE_READ_MS = 2 * 60_000

type PullRequestWakeEvent = Extract<BotWakeEvent, { kind: 'pr' }>

/**
 * A wake on a thread as it is kept, once the thread is one it may wait on (with its title); or why not, in words for
 * the agent. By `on` (absent: `turn`, kept without `on`): `turn` needs the thread working now and waits for that run;
 * `settled` needs it still busy (it may be idle with a monitor running); `archived` takes it working or idle. `clock`
 * says a time as the agent reads it.
 */
export function threadWakeEvent(event: Pick<ThreadWakeEvent, 'threadId' | 'on'>, seen: WakeThreadState | undefined, clock: (iso: string) => string): ThreadWakeEvent | { problem: string } {
  if (!seen) return { problem: 'Wake-ups on threads can\'t be set here.' }
  if (!wakeOnFits(event.on, 'thread')) return { problem: 'With thread, on is settled, turn or archived.' }
  if (seen.state === 'unreachable') return { problem: `Thread ${event.threadId} is not available to you.` }
  if (seen.state === 'archived' || seen.state === 'deleted') return { problem: `Thread ${event.threadId} is ${seen.state}.` }
  const title = seen.title ? { title: seen.title.slice(0, 120) } : {}
  const ended = seen.lastRun ? `: its last turn ended ${seen.lastRun.status}${seen.lastRun.endedAt ? ` at ${clock(seen.lastRun.endedAt)}` : ''}` : ''
  if (event.on === 'archived') return { kind: 'thread', threadId: event.threadId, ...title, on: 'archived' }
  if (event.on === 'settled') {
    if (threadDone(seen)) return { problem: `Thread ${event.threadId} is done now${ended}, and nothing it started still runs. Read it instead of waiting for it.` }
    return { kind: 'thread', threadId: event.threadId, ...title, on: 'settled' }
  }
  if (seen.state === 'idle') return { problem: `Thread ${event.threadId} isn't working now${ended}. Read it instead of waiting for it.` }
  return { kind: 'thread', threadId: event.threadId, ...title, ...(seen.runId ? { runId: seen.runId } : {}) }
}

type ReviewActivityItem =
  | { kind: 'review'; id: string; at: string; ms: number; edited: boolean; reportable: boolean; review: Pick<PullRequestReview, 'id' | 'state' | 'author' | 'submittedAt' | 'editedAt'> }
  | { kind: 'comment'; id: string; at: string; ms: number; edited: boolean; reportable: boolean; comment: Pick<PullRequestComment, 'id' | 'author' | 'body' | 'createdAt' | 'editedAt' | 'path'> }

/**
 * Submitted reviews and conversation comments with their latest activity timestamp (`editedAt ?? submittedAt/createdAt`).
 * Conversation comments by the signed-in viewer and CodeRabbit review-triggered acks are kept for the initial cursor
 * (so comments already on the PR never re-trigger) but marked non-reportable so they do not wake the thread.
 */
function reviewActivityItems(read: WakePullRequestState): ReviewActivityItem[] {
  const items: ReviewActivityItem[] = []
  for (const review of read.reviews ?? []) {
    if (!review.submittedAt || !Number.isFinite(Date.parse(review.submittedAt))) continue
    const editedAt = remarkEditedAfter(review.submittedAt, review.editedAt)
    const at = editedAt ?? review.submittedAt
    items.push({
      kind: 'review',
      id: review.id,
      at,
      ms: Date.parse(at),
      edited: Boolean(editedAt),
      reportable: review.state === 'approved' || review.state === 'changes_requested' || review.state === 'commented',
      review
    })
  }
  const viewerUnknown = read.viewer === null
  const viewerName = read.viewer?.toLowerCase() ?? null
  for (const comment of read.comments ?? []) {
    if (comment.path !== null && comment.path !== undefined) continue
    if (!comment.createdAt || !Number.isFinite(Date.parse(comment.createdAt))) continue
    const editedAt = remarkEditedAfter(comment.createdAt, comment.editedAt)
    const at = editedAt ?? comment.createdAt
    const own = viewerName !== null && comment.author.toLowerCase() === viewerName
    items.push({
      kind: 'comment',
      id: comment.id,
      at,
      ms: Date.parse(at),
      edited: Boolean(editedAt),
      reportable: !viewerUnknown && !own && !isReviewAcknowledgement(comment),
      comment
    })
  }
  return items
}

/**
 * A wake on a pull request as it is kept, once it is an open pull request of one of the person's projects; or why not.
 * `whose` names the person in the refusal ("your owner's", "the person's"). A review wake keeps a cursor from GitHub's
 * own read (across submitted reviews and conversation comments, including edits), so only newer activity wakes, whatever
 * this computer's clock says.
 */
export function pullRequestWakeEvent(event: Pick<PullRequestWakeEvent, 'repo' | 'number' | 'on'>, read: WakePullRequestState | { none: true } | { problem: string }, whose: string): PullRequestWakeEvent | { problem: string } {
  if (!wakeOnFits(event.on, 'pr')) return { problem: 'on is merged, checks or review.' }
  if ('none' in read) return { problem: `${event.repo} is not one of ${whose} projects in Mousse, so its pull requests can't be watched.` }
  if ('problem' in read) return { problem: `${event.repo}#${event.number} couldn't be read: ${read.problem}` }
  if (read.state === 'merged') return { problem: `${event.repo}#${event.number} is merged already.` }
  if (read.state === 'closed') return { problem: `${event.repo}#${event.number} is closed without merging.` }
  const activity = reviewActivityItems(read)
  const newest = activity.reduce<string | null>((at, item) => !at || item.ms > Date.parse(at) ? item.at : at, null)
  const newestMs = newest ? Date.parse(newest) : Number.NaN
  const reviewAfter = { at: newest, ids: newest ? activity.filter((item) => item.ms === newestMs).map((item) => item.id) : [] }
  return { kind: 'pr', repo: event.repo, number: event.number, ...(event.on ? { on: event.on } : {}), ...(event.on === 'review' ? { reviewAfter } : {}) }
}

/**
 * What happened to a wake's thread by now, or undefined while it still works (or can't be read now). A wake on
 * `archived` fires once the thread is archived; one on `settled` once it is done or archived. Neither fires on a turn's
 * end while the thread is still busy.
 */
export function threadWakeOutcome(event: ThreadWakeEvent, seen: WakeThreadState | undefined): BotWakeFired | undefined {
  if (!seen) return undefined
  const title = seen.title ?? event.title
  const named = title ? { title: title.slice(0, 120) } : {}
  if (event.on === 'archived' || event.on === 'settled') {
    if (seen.state === 'archived') return { kind: 'thread', threadId: event.threadId, status: 'archived', archived: true, ...named }
    if (seen.state === 'running' || seen.state === 'idle') {
      if (event.on === 'archived' || !threadDone(seen)) return undefined
      return { kind: 'thread', threadId: event.threadId, status: seen.lastRun?.status ?? 'completed', settled: true, ...named }
    }
  }
  if (seen.state === 'running') return undefined
  if (seen.state === 'unreachable') return { kind: 'ended', reason: 'unreachable' }
  if (seen.state === 'archived') return { kind: 'ended', reason: 'thread_archived' }
  if (seen.state === 'deleted') return { kind: 'ended', reason: 'thread_deleted' }
  return { kind: 'thread', threadId: event.threadId, status: seen.lastRun?.status ?? 'completed', ...(title ? { title: title.slice(0, 120) } : {}) }
}

/**
 * What happened to a wake's pull request by now, from one read, or undefined while it is still to come or the read
 * failed (tried again later, until the wake gives up). `setAt`: when the wake was set, the cutoff of an older review
 * wake that has no GitHub cursor.
 */
export function pullRequestWakeOutcome(event: PullRequestWakeEvent, read: WakePullRequestState | { none: true } | { problem: string } | undefined, setAt: string): BotWakeFired | undefined {
  return pullRequestWakeHappened(event, read, setAt)?.fired
}

/**
 * As `pullRequestWakeOutcome`, with when it happened by the host's own clock (`at`, ms): the merge, the close, the last
 * check to finish, the review. No `at` when the read gives no time for it (a status check, an older code host).
 */
export function pullRequestWakeHappened(event: PullRequestWakeEvent, read: WakePullRequestState | { none: true } | { problem: string } | undefined, setAt: string): { fired: BotWakeFired; at?: number } | undefined {
  if (!read || 'none' in read || 'problem' in read) return undefined
  const timed = (fired: BotWakeFired, iso: string | null | undefined) => {
    const at = iso ? Date.parse(iso) : Number.NaN
    return Number.isFinite(at) ? { fired, at } : { fired }
  }
  const pr = { kind: 'pr' as const, repo: event.repo, number: event.number, ...(read.title ? { title: read.title.slice(0, 120) } : {}) }
  const ending = read.state === 'merged'
    ? timed(event.on && event.on !== 'merged' ? { kind: 'ended', reason: 'pr_merged' } : { ...pr, state: 'merged' }, read.mergedAt)
    : read.state === 'closed' ? timed({ kind: 'ended', reason: 'pr_closed' }, read.closedAt) : undefined
  if (!event.on || event.on === 'merged') return ending
  const awaited = awaitedPullRequestEvent(event, read, setAt, pr, timed)
  // The checks or the review, and the merge or the close: the one that happened first by the host's own times wins, so a
  // review submitted before a merge both seen in one read still counts. One with no time comes after one with a time.
  if (!ending || !awaited) return ending ?? awaited
  return (awaited.at ?? Number.POSITIVE_INFINITY) < (ending.at ?? Number.POSITIVE_INFINITY) ? awaited : ending
}

/** The finished checks of a checks wake, or the first review after its cutoff of a review wake, whatever the state. */
function awaitedPullRequestEvent(
  event: PullRequestWakeEvent,
  read: WakePullRequestState,
  setAt: string,
  pr: { kind: 'pr'; repo: string; number: number; title?: string },
  timed: (fired: BotWakeFired, iso: string | null | undefined) => { fired: BotWakeFired; at?: number }
): { fired: BotWakeFired; at?: number } | undefined {
  if (event.on === 'checks') {
    const checks = read.checkRuns
    // Missing/unknown checks cannot prove completion; skipped checks are complete but neither passed nor failed.
    if (!read.headSha || !checks?.length || checks.some((check) => !['passing', 'failing', 'skipped', 'waiting'].includes(check.state))) return undefined
    const failedNames = checks.filter((check) => check.state === 'failing').map((check) => check.name)
    const waitingNames = checks.filter((check) => check.state === 'waiting').map((check) => check.name)
    // They finished when the last of them did; one with no time leaves it unknown.
    const ends = checks.map((check) => check.completedAt ? Date.parse(check.completedAt) : Number.NaN)
    const last = ends.every(Number.isFinite) ? new Date(Math.max(...ends)).toISOString() : undefined
    return timed({ ...pr, state: 'checks', headSha: read.headSha.slice(0, 7), waiting: waitingNames.length, waitingNames: wakeCheckNames(waitingNames), passed: checks.filter((check) => check.state === 'passing').length, failed: failedNames.length, failedNames: wakeCheckNames(failedNames) }, last)
  }
  if (event.on === 'review') {
    const item = reviewActivityItems(read)
      .filter((candidate) => {
        if (!candidate.reportable) return false
        // Older stored wakes have no GitHub cursor; retain their original cutoff until they end.
        if (!event.reviewAfter) return candidate.ms > Date.parse(setAt)
        if (!event.reviewAfter.at) return true
        const cutoff = Date.parse(event.reviewAfter.at)
        return candidate.ms > cutoff || (candidate.ms === cutoff && !event.reviewAfter.ids.includes(candidate.id))
      })
      .sort((a, b) => a.ms - b.ms)[0]
    if (item?.kind === 'review' && (item.review.state === 'approved' || item.review.state === 'changes_requested' || item.review.state === 'commented'))
      return timed({ ...pr, state: 'review', reviewState: item.review.state, reviewer: item.review.author, ...(item.edited ? { edited: true } : {}) }, item.at)
    if (item?.kind === 'comment')
      return timed({ ...pr, state: 'review', reviewState: 'commented', reviewer: item.comment.author, comment: true, ...(item.edited ? { edited: true } : {}) }, item.at)
  }
  return undefined
}
