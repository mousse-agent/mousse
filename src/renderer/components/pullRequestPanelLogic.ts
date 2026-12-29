import type {
  GitPullRequestLookup,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  PullRequestReview,
  PullRequestReviewVerdict
} from '../../shared/pullRequests'
import type { IssueDetail } from '../../shared/issues'
import { formatMousseFileLink } from '../../shared/chatReferences'
import { GITHUB_CAMO_ORIGIN, GITHUB_SIGNED_ORIGIN, attachmentAddress, safeWebUrl, stripHtmlComments } from '../../shared/pullRequestText'
import { isGitHubSignedOut } from '../lib/githubSignIn'
import { formatDurationShort } from '../utils/responseTimeline'
import type { PullRequestCheckRowTone } from './sideCard/gitSectionLogic'

/** Pure helpers for the pull request panel. No React or store imports, so tests can load it. */

export { relativeTime } from './sideCard/gitSectionLogic'

/** How much the panel draws before "Show more": a pull request can carry thousands of remarks. */
export const PANEL_LIMITS = {
  /** Reviews, conversation comments, checks and file groups listed at first. */
  listed: 25,
  /** File groups that start open; the rest start closed and draw nothing until opened. */
  openFiles: 3,
  /** Line threads of one file listed before "Show more". */
  threadsPerFile: 15,
  /** Replies of one thread listed at first: the newest ones. */
  repliesPerThread: 5,
  /** How many more a "Show more" adds. */
  step: 50
} as const

/** The first `shown` items and how many are left out. */
export function showFirst<T>(items: readonly T[], shown: number): { items: readonly T[]; hidden: number } {
  const count = Math.max(0, Math.min(items.length, Math.floor(shown)))
  return { items: count === items.length ? items : items.slice(0, count), hidden: items.length - count }
}

/** The last `shown` items, in their order, and how many before them are left out. */
export function showLast<T>(items: readonly T[], shown: number): { items: readonly T[]; hidden: number } {
  const count = Math.max(0, Math.min(items.length, Math.floor(shown)))
  return { items: count === items.length ? items : items.slice(items.length - count), hidden: items.length - count }
}

// ---------------------------------------------------------------------------------------------
// Comment text
// ---------------------------------------------------------------------------------------------

export { safeWebUrl }

/** Opens a web address in the user's own browser, never inside the app. */
export function openExternalUrl(url: string): void {
  const safe = safeWebUrl(url)
  if (safe) window.open(safe, '_blank', 'noopener,noreferrer')
}

/**
 * The address an image or video of a remark is loaded from; null for one that is only linked. GitHub's own hosts and its
 * copies (`PullRequestDetail.imageProxies`) are the only ones: a remark must not make the app fetch from a server its
 * author picked, which would tell that server who reads it.
 */
export function inlineMediaUrl(value: string | null | undefined, copies?: Readonly<Record<string, string>>): string | null {
  const safe = safeWebUrl(value)
  if (!safe) return null
  // An attachment of a private repository only loads from its signed address.
  const attached = attachmentAddress(safe)
  return (attached && copyAt(attached, GITHUB_SIGNED_ORIGIN, copies)) ?? githubMediaUrl(safe) ?? copyAt(safe, GITHUB_CAMO_ORIGIN, copies)
}

function copyAt(address: string, origin: string, copies: Readonly<Record<string, string>> | undefined): string | null {
  const copy = copies && Object.hasOwn(copies, address) ? safeWebUrl(copies[address]) : null
  return copy && new URL(copy).origin === origin ? copy : null
}

/** Whether a signed address has ended (or its end can't be read); one that is not signed never does. */
export function signedAddressEnded(address: string, now: number): boolean {
  const token = new URL(address).searchParams.get('jwt')
  if (!token) return false
  try {
    const { exp } = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: unknown }
    return typeof exp !== 'number' || exp * 1000 <= now
  } catch {
    return true
  }
}

function githubMediaUrl(safe: string): string | null {
  const url = new URL(safe)
  if (url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase()
  if (host === 'github.com') return url.pathname.startsWith('/user-attachments/') || /^\/[^/]+\/[^/]+\/assets\//.test(url.pathname) ? safe : null
  return host.endsWith('.githubusercontent.com') ? safe : null
}

/** A remark as it is drawn: without its HTML comments. */
export function commentText(body: string): string {
  return stripHtmlComments(body).trim()
}

/** The page a remark is on: where its links start from, and which files "in the repository" are. */
export interface RemarkPage {
  /** The pull request's own address on the host. */
  url: string
  /** `owner/repo`. */
  repository: string
  /** The commit or branch whose files a relative link means on the host. */
  ref: string
}

/** Where a link in a remark leads: a web address, and for a file of the repository also its path there. */
export interface RemarkLink {
  url: string
  file?: CommentFileTarget
}

/** What follows `/owner/repo/` in an address of the host, so `/other/app/issues/3` is a page and `/docs/guide/a.md` a file. */
const HOST_PAGES = /^\/[^/]+\/[^/]+\/(?:issues|pull|pulls|blob|tree|raw|commit|commits|compare|discussions|releases|wiki|actions|security|labels|milestone)(?:[/?#]|$)/

/**
 * Where a link in a remark leads; null for one that is only text (a script, a mail link, an anchor). A path is a file of
 * the repository, at its line when it names one (`docs/a.md#L12`, `src/a.ts:12`); one that climbs out (`../issues/3`)
 * or starts at the host (`/owner/repo/…`) is read against the page, as a browser would.
 */
export function remarkLink(href: string | null | undefined, page: RemarkPage | null): RemarkLink | null {
  const value = href?.trim() ?? ''
  const web = safeWebUrl(value)
  if (web) return { url: web }
  if (!page || !value || value.startsWith('#') || /^[a-z][a-z0-9+-]*:/i.test(value)) return null
  if (value.startsWith('//') || value.startsWith('../') || value.toLowerCase().startsWith(`/${page.repository.toLowerCase()}/`) || HOST_PAGES.test(value)) {
    try {
      const url = safeWebUrl(new URL(value, page.url).toString())
      return url ? { url } : null
    } catch {
      return null
    }
  }
  const match = /^(.+?)(?:#L(\d+)[^#]*|:(\d+)(?::\d+|-\d+)?|[?#].*)?$/i.exec(value.replace(/^(?:\.?\/)+/, ''))
  if (!match) return null
  let path: string
  try {
    path = decodeURIComponent(match[1])
  } catch {
    return null
  }
  const line = Number(match[2] ?? match[3]) || null
  const file = commentFileTarget({ path, line, side: 'RIGHT' })
  if (!file) return null
  const at = `${page.ref}/${file.path}`.split('/').map(encodeURIComponent).join('/')
  const url = `${new URL(page.url).origin}/${page.repository}/blob/${at}${file.line ? `#L${file.line}` : ''}`
  return file.path.endsWith('/') ? { url } : { url, file }
}

// ---------------------------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------------------------

export type PullRequestPanelTone = 'passing' | 'failing' | 'pending' | 'neutral' | 'done'

const REVIEW_LABELS: Record<PullRequestReviewVerdict, string> = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  commented: 'Commented',
  dismissed: 'Dismissed',
  pending: 'Pending'
}

const REVIEW_TONES: Record<PullRequestReviewVerdict, PullRequestPanelTone> = {
  approved: 'passing',
  changes_requested: 'failing',
  commented: 'neutral',
  dismissed: 'neutral',
  pending: 'pending'
}

export function reviewLabel(state: PullRequestReviewVerdict): string {
  return REVIEW_LABELS[state]
}

export function reviewTone(state: PullRequestReviewVerdict): PullRequestPanelTone {
  return REVIEW_TONES[state]
}

/** What attention a verdict needs first: a request for changes, then approvals, then the rest. */
const VERDICT_ORDER: PullRequestReviewVerdict[] = ['changes_requested', 'approved', 'commented', 'dismissed', 'pending']

export interface ReviewerSummary {
  author: string
  /** Where the reviewer stands now: their latest approval or request for changes, unless a later review dismissed it; else their latest review. */
  verdict: PullRequestReviewVerdict
  label: string
  tone: PullRequestPanelTone
  /** The review that set the verdict. */
  decidedBy: PullRequestReview
  reviewCount: number
  /** Line comments this reviewer left. */
  lineComments: number
  /** The reviews listed under the summary, newest first: all but plain comment reviews without words, which only carry line comments. */
  reviews: PullRequestReview[]
}

function reviewTime(review: PullRequestReview): number {
  const time = review.submittedAt ? Date.parse(review.submittedAt) : Number.NaN
  return Number.isNaN(time) ? 0 : time
}

/**
 * One summary per reviewer. On the host a plain comment review does not undo an earlier approval or
 * request for changes, so the verdict is the reviewer's latest approval or request for changes, unless
 * a later review was dismissed; a reviewer who only commented is `commented`. Reviewers whose changes
 * were requested come first, then approvals, then the rest, each group by name.
 */
export function summarizeReviewers(reviews: readonly PullRequestReview[], comments: readonly PullRequestComment[] = []): ReviewerSummary[] {
  const byAuthor = new Map<string, PullRequestReview[]>()
  for (const review of reviews) {
    const list = byAuthor.get(review.author)
    if (list) list.push(review)
    else byAuthor.set(review.author, [review])
  }
  const lineComments = new Map<string, number>()
  for (const comment of comments) {
    if (comment.path !== null) lineComments.set(comment.author, (lineComments.get(comment.author) ?? 0) + 1)
  }

  const summaries: ReviewerSummary[] = []
  for (const [author, list] of byAuthor) {
    // Newest first; reviews without a time (a pending draft) count as newest, then by position.
    const newestFirst = list
      .map((review, index) => ({ review, index }))
      .sort((a, b) => {
        const pendingA = a.review.state === 'pending' ? 1 : 0
        const pendingB = b.review.state === 'pending' ? 1 : 0
        return pendingB - pendingA || reviewTime(b.review) - reviewTime(a.review) || b.index - a.index
      })
      .map(({ review }) => review)
    const submitted = newestFirst.filter((review) => review.state !== 'pending')
    const decisive = submitted.find((review) => review.state !== 'commented')
    const decidedBy = decisive ?? submitted[0] ?? newestFirst[0]
    summaries.push({
      author,
      verdict: decidedBy.state,
      label: reviewLabel(decidedBy.state),
      tone: reviewTone(decidedBy.state),
      decidedBy,
      reviewCount: list.length,
      lineComments: lineComments.get(author) ?? 0,
      reviews: newestFirst.filter((review) => review.state !== 'commented' || commentText(review.body) !== '')
    })
  }
  return summaries.sort((a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict) || (a.author < b.author ? -1 : a.author > b.author ? 1 : 0))
}

// ---------------------------------------------------------------------------------------------
// Comments grouped by file and line
// ---------------------------------------------------------------------------------------------

/** One conversation on a line: the first comment and the replies under it, oldest first. */
export interface PullRequestLineThread {
  /** The id of the first comment; stable across refreshes, so the thread keeps its place. */
  key: string
  path: string
  /** Last line of the range; null when the line is no longer in the diff. */
  line: number | null
  startLine: number | null
  side: 'LEFT' | 'RIGHT' | null
  /** The line is gone from the current diff (the code changed since the comment). */
  outdated: boolean
  root: PullRequestComment
  replies: PullRequestComment[]
}

export interface PullRequestFileGroup {
  path: string
  /** Threads on lines still in the diff first, by line; outdated ones after them. */
  threads: PullRequestLineThread[]
  /** Comments in the file, replies included. */
  commentCount: number
  outdatedCount: number
}

export interface PullRequestCommentGroups {
  /** Comments on the conversation, oldest first. */
  conversation: PullRequestComment[]
  /** Files with line comments, by path. */
  files: PullRequestFileGroup[]
  /** Line comments in all files, replies included. */
  lineCommentCount: number
}

const MAX_REPLY_DEPTH = 64

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function byTime(a: PullRequestComment, b: PullRequestComment): number {
  const left = Date.parse(a.createdAt)
  const right = Date.parse(b.createdAt)
  const order = (Number.isNaN(left) ? 0 : left) - (Number.isNaN(right) ? 0 : right)
  return order || compareText(a.id, b.id)
}

/**
 * Splits a pull request's comments into the conversation and, per file, the threads on its lines.
 * A reply (`inReplyTo`) joins the thread of the comment it answers, however deep the chain; replies
 * whose parent is not in the list (it was deleted, or the host held only the newest line comments) are a
 * thread of their own. A comment on a file with no line left is `outdated`. Comments are read once and nothing is
 * mutated, so calling it again on a refreshed detail gives the same keys.
 */
export function groupPullRequestComments(detail: Pick<PullRequestDetail, 'comments'>): PullRequestCommentGroups {
  const conversation: PullRequestComment[] = []
  const lineComments: PullRequestComment[] = []
  const byId = new Map<string, PullRequestComment>()
  for (const comment of detail.comments) {
    if (comment.path === null) {
      conversation.push(comment)
    } else {
      lineComments.push(comment)
      byId.set(comment.id, comment)
    }
  }
  conversation.sort(byTime)
  lineComments.sort(byTime)

  const rootOf = (comment: PullRequestComment): PullRequestComment => {
    let current = comment
    // A chain that loops, or runs implausibly deep, ends where it is.
    for (let depth = 0; depth < MAX_REPLY_DEPTH && current.inReplyTo !== null; depth += 1) {
      const parent = byId.get(current.inReplyTo)
      if (!parent || parent === comment) break
      current = parent
    }
    return current
  }

  const threads = new Map<string, PullRequestLineThread>()
  const replies: PullRequestComment[] = []
  // Replies whose first comment is gone (deleted, or not read) stay together, under the oldest of them.
  const orphaned = new Map<string, PullRequestComment>()
  const startOf = (comment: PullRequestComment): PullRequestComment => {
    const root = rootOf(comment)
    if (root.inReplyTo === null || byId.has(root.inReplyTo)) return root
    if (!orphaned.has(root.inReplyTo)) orphaned.set(root.inReplyTo, root)
    return orphaned.get(root.inReplyTo)!
  }
  for (const comment of lineComments) {
    const root = startOf(comment)
    if (root.id === comment.id) {
      threads.set(comment.id, {
        key: comment.id,
        path: comment.path!,
        line: comment.line,
        startLine: comment.startLine,
        side: comment.side,
        outdated: comment.line === null,
        root: comment,
        replies: []
      })
    } else {
      replies.push(comment)
    }
  }
  for (const reply of replies) {
    // The root was seen as a root above, unless the chain looped; then the reply is its own thread.
    const thread = threads.get(startOf(reply).id)
    if (thread) {
      thread.replies.push(reply)
    } else {
      threads.set(reply.id, {
        key: reply.id,
        path: reply.path!,
        line: reply.line,
        startLine: reply.startLine,
        side: reply.side,
        outdated: reply.line === null,
        root: reply,
        replies: []
      })
    }
  }

  const files = new Map<string, PullRequestFileGroup>()
  for (const thread of threads.values()) {
    let group = files.get(thread.path)
    if (!group) {
      group = { path: thread.path, threads: [], commentCount: 0, outdatedCount: 0 }
      files.set(thread.path, group)
    }
    group.threads.push(thread)
    group.commentCount += 1 + thread.replies.length
    if (thread.outdated) group.outdatedCount += 1 + thread.replies.length
  }
  for (const group of files.values()) {
    group.threads.sort((a, b) => {
      if (a.outdated !== b.outdated) return a.outdated ? 1 : -1
      return (a.line ?? 0) - (b.line ?? 0) || byTime(a.root, b.root)
    })
  }

  return {
    conversation,
    files: [...files.values()].sort((a, b) => compareText(a.path, b.path)),
    lineCommentCount: lineComments.length
  }
}

// ---------------------------------------------------------------------------------------------
// Opening a file from a comment
// ---------------------------------------------------------------------------------------------

export interface CommentFileTarget {
  /** Relative to the folder the pull request is checked out in. */
  path: string
  /** Absent when the comment's line cannot be found in the working tree. */
  line?: number
}

/**
 * Where a line comment points in the working tree. The host's path is relative to the repository; one
 * that is absolute or climbs out of it is refused, since it would open something that is not part of the
 * pull request. A comment on a line that is gone, or on the old version of a file, opens the file alone:
 * its line number does not belong to the working tree.
 */
export function commentFileTarget(comment: Pick<PullRequestComment, 'path' | 'line' | 'side'>): CommentFileTarget | null {
  const path = comment.path?.trim()
  if (!path || path.includes('\0') || path.includes('\\')) return null
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null
  if (path.split('/').some((segment) => segment === '..')) return null
  const line = comment.line !== null && comment.line > 0 && comment.side !== 'LEFT' ? Math.floor(comment.line) : undefined
  return line === undefined ? { path } : { path, line }
}

/** The link the Files surface opens: the repository path, at the comment's line when it has one. */
export function commentFileLink(comment: Pick<PullRequestComment, 'path' | 'line' | 'side'>): string | null {
  const target = commentFileTarget(comment)
  return target ? formatMousseFileLink(target.path, target.line) : null
}

// ---------------------------------------------------------------------------------------------
// What the panel shows
// ---------------------------------------------------------------------------------------------

export type PullRequestPanelState =
  /** No project, no repository, or no branch to look up. */
  | { kind: 'no-branch' }
  | { kind: 'loading' }
  /** The branch has no pull request. */
  | { kind: 'none'; branch: string | null }
  /** The repository has no remote yet, so there is nowhere to look for pull requests. */
  | { kind: 'no-remote' }
  /** The repository's remote is not on GitHub. */
  | { kind: 'not-github' }
  /** GitHub CLI is not installed. */
  | { kind: 'gh-missing' }
  /** The host refuses more requests for now, until `resetAt` (ISO) when it said; `message` is its own. */
  | { kind: 'rate-limited'; message: string; resetAt: string | null }
  /** The host could not be asked for another reason; `message` is the host's. */
  | { kind: 'unavailable'; message: string }
  /** GitHub CLI is not signed in, so nothing could be read; `message` is the CLI's own, kept for Details. */
  | { kind: 'signed-out'; message: string }
  /** The pull request or issue exists but could not be read, and nothing was read before; `message` is the host's. */
  | { kind: 'error'; message: string; number: number }
  /** `staleError` says why when a refresh failed and the earlier read stays on screen. */
  | { kind: 'ready'; detail: PullRequestDetail; staleError: string | null }
  /** The same for an issue. */
  | { kind: 'issue'; issue: IssueDetail; staleError: string | null }

/** One read of the panel's: what it got, or why not (`ReadEntry`). */
interface PanelRead<T = PullRequestDetail> {
  detail: T | null
  error: string | null
  errorReason?: string | null
  resetAt?: string | null
}

/** "Try again after 14:20." for a rate limit that ends then; "Try again later." when the host did not say or it has ended. */
export function retryAfterLine(resetAt: string | null | undefined, now = Date.now()): string {
  const at = resetAt ? new Date(resetAt) : null
  if (!at || Number.isNaN(at.getTime()) || at.getTime() <= now) return 'Try again later.'
  return `Try again after ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
}

function staleError(entry: PanelRead<unknown>): string | null {
  return entry.error !== null && entry.errorReason === 'rate-limited' ? `GitHub’s request limit is used up. ${retryAfterLine(entry.resetAt)}` : entry.error
}

function failedState(entry: PanelRead<unknown> & { error: string }, number: number): PullRequestPanelState {
  if (isGitHubSignedOut({ reason: entry.errorReason, message: entry.error })) return { kind: 'signed-out', message: entry.error }
  if (entry.errorReason === 'gh-missing') return { kind: 'gh-missing' }
  if (entry.errorReason === 'rate-limited') return { kind: 'rate-limited', message: entry.error, resetAt: entry.resetAt ?? null }
  return { kind: 'error', message: entry.error, number }
}

/** The state the panel shows, from the branch lookup and the read of the pull request it found. */
export function pullRequestPanelState(input: {
  hasBranch: boolean
  branch: string | null
  lookup: GitPullRequestLookup | null
  /** The read of the pull request the lookup found. */
  entry: PanelRead | null
}): PullRequestPanelState {
  if (!input.hasBranch) return { kind: 'no-branch' }
  const { lookup, entry } = input
  if (entry?.detail) return { kind: 'ready', detail: entry.detail, staleError: staleError(entry) }
  if (!lookup) return { kind: 'loading' }
  if (lookup.state === 'unavailable') {
    if (isGitHubSignedOut({ reason: lookup.reason, message: lookup.message })) return { kind: 'signed-out', message: lookup.message }
    if (lookup.reason === 'gh-missing') return { kind: 'gh-missing' }
    // GitHub CLI's words for a repository with no remote at all ("no git remotes found").
    if (/no git remotes? found/i.test(lookup.message)) return { kind: 'no-remote' }
    if (lookup.reason === 'not-github') return { kind: 'not-github' }
    if (lookup.reason === 'rate-limited') return { kind: 'rate-limited', message: lookup.message, resetAt: lookup.resetAt ?? null }
    return { kind: 'unavailable', message: lookup.message }
  }
  if (lookup.state === 'none') return { kind: 'none', branch: input.branch }
  if (entry?.error) return failedState({ ...entry, error: entry.error }, lookup.pullRequest.number)
  return { kind: 'loading' }
}

/** Panel state for a pull request opened explicitly from a chat link (by repository identity, independent of any branch). */
export function viewedPullRequestPanelState(number: number, entry: PanelRead | null): PullRequestPanelState {
  if (entry?.detail) return { kind: 'ready', detail: entry.detail, staleError: staleError(entry) }
  if (entry?.error) return failedState({ ...entry, error: entry.error }, number)
  return { kind: 'loading' }
}

/** The same for an issue. */
export function viewedIssuePanelState(number: number, entry: PanelRead<IssueDetail> | null): PullRequestPanelState {
  if (entry?.detail) return { kind: 'issue', issue: entry.detail, staleError: staleError(entry) }
  if (entry?.error) return failedState({ ...entry, error: entry.error }, number)
  return { kind: 'loading' }
}

const CLOSED_REASONS = { completed: 'Closed as completed', not_planned: 'Closed as not planned', duplicate: 'Closed as duplicate' } as const

export function issueBadge(issue: Pick<IssueDetail, 'state' | 'stateReason'>): { label: string; tone: PullRequestPanelTone } {
  if (issue.state === 'open') return { label: 'Open', tone: 'passing' }
  const reason = issue.stateReason && issue.stateReason !== 'reopened' ? issue.stateReason : null
  return { label: reason ? CLOSED_REASONS[reason] : 'Closed', tone: reason === 'completed' ? 'done' : 'neutral' }
}

export type PullRequestBadge = { label: 'Open' | 'Draft' | 'Merged' | 'Closed'; tone: PullRequestPanelTone }

export function pullRequestBadge(pullRequest: { state: 'open' | 'closed' | 'merged'; isDraft: boolean }): PullRequestBadge {
  if (pullRequest.state === 'merged') return { label: 'Merged', tone: 'done' }
  if (pullRequest.state === 'closed') return { label: 'Closed', tone: 'failing' }
  return pullRequest.isDraft ? { label: 'Draft', tone: 'neutral' } : { label: 'Open', tone: 'passing' }
}

/**
 * What a Merge or Close question in the panel is about: the active thread, the folder and branch its reads are made in,
 * and the pull request number. A question asked about one is never shown for, or run on, another.
 */
export function pullRequestQuestionIdentity(input: {
  threadId: string | null
  projectId: string | null
  folderThreadId: string | null
  path: string | null
  branch: string | null
  number: number | null
}): string {
  return JSON.stringify([input.threadId, input.projectId, input.folderThreadId, input.path, input.branch, input.number])
}

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------

const CHECK_SUMMARY_WORDS: Record<PullRequestCheckRowTone, string> = {
  failing: 'failed',
  waiting: 'waiting',
  pending: 'running',
  passing: 'passed',
  skipped: 'skipped'
}

/** Where a check stands, at the end of its row: "failed after 2m 14s" when the host says how long it took. */
export function checkStateText({ state, startedAt, completedAt }: Pick<PullRequestCheck, 'state' | 'startedAt' | 'completedAt'>, label: string): string {
  const took = state === 'failing' && startedAt && completedAt ? Date.parse(completedAt) - Date.parse(startedAt) : 0
  return took >= 1_000 ? `failed after ${formatDurationShort(took)}` : label.toLowerCase()
}

const FAILURE_WORDS = /((?<!\b(?:0|no) )\b(?:error|errors|err!|failed|failing|failure|failures|fail|fatal|panicked|exception)\b|[✗✖✕×❌])/i

/** A line of a log in pieces, the words that say it failed apart from the rest. */
export function logPieces(line: string): { text: string; bad: boolean }[] {
  return line.split(new RegExp(FAILURE_WORDS, 'gi')).flatMap((text, index) => (text ? [{ text, bad: index % 2 === 1 }] : []))
}

/** A check that needs a look: failed, waiting or still running. Passed and skipped ones wait behind the summary. */
export function checkNeedsAttention(tone: PullRequestCheckRowTone): boolean {
  return tone === 'failing' || tone === 'waiting' || tone === 'pending'
}

/** "1 failed", "2 running", "9 passed" for the checks' one-line summary, worst first, without zero counts. */
export function checkSummary(rows: readonly { tone: PullRequestCheckRowTone }[]): { tone: PullRequestCheckRowTone; text: string }[] {
  const counts = new Map<PullRequestCheckRowTone, number>()
  for (const row of rows) counts.set(row.tone, (counts.get(row.tone) ?? 0) + 1)
  return (['failing', 'waiting', 'pending', 'passing', 'skipped'] as const)
    .filter((tone) => counts.has(tone))
    .map((tone) => ({ tone, text: `${counts.get(tone)} ${CHECK_SUMMARY_WORDS[tone]}` }))
}
