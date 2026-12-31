import type { HostReference, IssueLabel } from './issues'
import type { PageActivity, RemarkCode } from './pullRequestRemarks'

/**
 * Pull request types shared by the daemon, the desktop app and other clients. They name
 * no hosting service: a `CodeHost` implementation fills them in.
 */

/** Told to every agent, thread and bot alike: a bare number can't be opened, and doesn't say which repository it is in. */
export const PULL_REQUEST_LINK_RULE = 'Link every pull request you mention in a reply or report: [#123](its full https address), never a bare number.'

export type PullRequestCheckState = 'passing' | 'failing' | 'pending' | 'none'

export interface GitPullRequestInfo {
  number: number
  title: string
  url: string
  state: 'open' | 'closed' | 'merged'
  isDraft: boolean
  /** The branch the pull request comes from and the one it targets; the host reports them with the lookup. */
  headRefName?: string
  baseRefName?: string
  checks: PullRequestCheckState
  /** `waiting` counts checks that need a maintainer's approval to run; they are also in `pending`. */
  checkCounts: { passed: number; failed: number; pending: number; waiting: number; total: number }
  /** When the host was asked, in ms by the clock of the computer that asked: of two answers the one asked for later is newer. */
  askedAt?: number
}

export type GitPullRequestLookup =
  /** `others` are the branch's earlier (or other) pull requests in this repository, newest first; absent from older daemons. */
  | { state: 'found'; pullRequest: GitPullRequestInfo; others?: GitPullRequestInfo[] }
  /** isDefaultBranch is null when the repository's default branch could not be read. */
  | { state: 'none'; isDefaultBranch: boolean | null }
  | {
      state: 'unavailable'
      reason: 'gh-missing' | 'unauthenticated' | 'not-github' | 'no-branch' | 'rate-limited' | 'error'
      message: string
      /** When the host answers again (ISO), with `rate-limited` and when the host says so. */
      resetAt?: string
    }

export interface PullRequestCheck {
  name: string
  state: PullRequestCheckState | 'skipped' | 'waiting'
  url: string | null
  workflowName?: string
  startedAt?: string
  /** When a check run finished, by the host's clock; absent for a status and for one still running. */
  completedAt?: string
  /** The host's ids of the job and the run it is part of: its log can be read and it can run again. Absent for a check of another service. */
  job?: string
  run?: string
}

/** The end of a check's log: what its failed step printed last. */
export interface PullRequestCheckLog {
  /** The step that failed; null when the host names none. */
  step: string | null
  /** Oldest first, without times and colours. */
  lines: string[]
  /** The step printed more before these. */
  truncated: boolean
  /** Why there are no lines, in words for a person. */
  none: string | null
}

/** The branches a pull request can target, the repository's default branch first. */
export interface PullRequestBaseBranches {
  defaultBranch: string | null
  branches: string[]
}

export interface CreatePullRequestInput {
  title: string
  body: string
  base: string
  draft: boolean
  /** The branch the pull request is opened from, named explicitly so a checkout that moved meanwhile cannot change it. */
  head: string
}

/** What the create form submits; the scope supplies the branch and the folder. */
export interface PullRequestFormInput {
  title: string
  body: string
  base: string
  draft: boolean
}

/** A title and description proposed for a branch. `source` says whether a model or the plain fallback wrote it. */
export interface PullRequestDraft {
  title: string
  body: string
  base: string
  source: 'model' | 'heuristic'
}

/** `existing` is true when the branch already had an open pull request, which is returned instead of a new one. */
export interface CreatePullRequestResult {
  pullRequest: GitPullRequestInfo
  existing: boolean
}

/** Names the folder a pull request call runs in: a project's folder or a thread's own worktree. */
export interface PullRequestRef {
  projectId?: string
  threadId?: string
}

/**
 * Everything a pull request action needs, captured when it starts and never read from the active
 * thread or the current checkout afterwards: the folder (`projectId` or `threadId`, as for every
 * pull request call), the thread whose conversation drafts the description and receives the link,
 * the folder's path (the key of the cached lookup) and the branch the action is bound to.
 */
export interface PullRequestScope extends PullRequestRef {
  originThreadId: string | null
  path: string
  branch: string
}

export interface RepositoryIdentity {
  host: string
  nameWithOwner: string
}

export interface PullRequestIdentity extends RepositoryIdentity {
  number: number
}

/**
 * A pull request, or with `kind` an issue, opened from a link. `threadId` is set when the link is in a thread of another
 * computer (its qualified id): it is read there, with that computer's GitHub login, and here when that fails.
 */
export interface ViewedPullRequest extends PullRequestIdentity {
  kind?: 'issue'
  threadId?: string
}

/** The key shared reads of one pull request use, whichever folder asked. */
export function pullRequestIdentityKey(identity: PullRequestIdentity): string {
  return `${identity.host.toLowerCase()}\u0000${identity.nameWithOwner.toLowerCase()}\u0000${identity.number}`
}

/** What the host says about the approval of a pull request; null when no review is required and none was given. */
export type PullRequestReviewDecision = 'approved' | 'changes_requested' | 'review_required'

export type PullRequestReviewVerdict = 'approved' | 'changes_requested' | 'commented' | 'dismissed' | 'pending'

export interface PullRequestReview {
  id: string
  author: string
  /** The host's word for how the author relates to the repository, for example `OWNER`, `MEMBER` or `NONE`. */
  authorAssociation: string
  state: PullRequestReviewVerdict
  body: string
  bodyTruncated: boolean
  submittedAt: string | null
  /** The review was made on another commit than the newest one. */
  outdated: boolean
  /** The author changed the review after posting it. */
  edited: boolean
  /** When the review body was last edited, by the host's clock; absent when never edited or unknown. */
  editedAt?: string | null
  url: string
}

/** A comment on the conversation (`path` is null) or on a line of the diff. */
export interface PullRequestComment {
  id: string
  author: string
  authorAssociation: string
  body: string
  /** The body was cut; the full text is on the host. */
  bodyTruncated: boolean
  createdAt: string
  edited: boolean
  /** When the comment body was last edited, by the host's clock; absent when never edited or unknown. */
  editedAt?: string | null
  url: string
  path: string | null
  /** Null for a conversation comment, and for a line comment whose line is no longer in the diff. */
  line: number | null
  startLine: number | null
  side: 'LEFT' | 'RIGHT' | null
  inReplyTo: string | null
  /** The id a line comment is changed by on the host, where `id` is another; see `remarkNodeId`. */
  nodeId?: string
  /** The code the first comment of a thread is about. */
  code?: RemarkCode
  /** Where a line comment was made: the newest commit then, and its lines in that one. */
  made?: { commit: string; line: number; startLine: number | null }
}

/** A pull request with everything the side card and the pull request panel show. */
export interface PullRequestDetail extends GitPullRequestInfo {
  identity: PullRequestIdentity
  body: string
  /** The description was cut; the full text is on the host. */
  bodyTruncated?: boolean
  author: string
  /** How the author relates to the repository, as the host says it: `OWNER`, `MEMBER`, `COLLABORATOR`, `NONE`, ... */
  authorAssociation: string
  headRefName: string
  baseRefName: string
  headSha: string
  /** `owner/repo` of the head branch; null when that repository was deleted. */
  headRepository: string | null
  baseRepository: string
  isCrossRepository: boolean
  reviewDecision: PullRequestReviewDecision | null
  reviews: PullRequestReview[]
  /** Who is asked to review and has not since: logins, and teams as `owner/team`. Null when the host did not say. */
  reviewRequests: string[] | null
  /** Logins. */
  assignees: string[]
  labels: IssueLabel[]
  additions: number
  deletions: number
  changedFiles: number
  /** Null when the host did not say. */
  commitCount: number | null
  /** The issues a merge closes. */
  closingIssues: HostReference[]
  /** Conversation comments and line comments, oldest first. */
  comments: PullRequestComment[]
  /** More line comments exist than the newest ones held in `comments`. */
  commentsTruncated: boolean
  /** Why line comments are missing from `comments`, in the host's words: reading them failed, and the rest was read. */
  lineCommentsError?: string
  /** Every check with its own state and link. */
  checkRuns: PullRequestCheck[]
  createdAt: string
  updatedAt: string
  mergedAt: string | null
  closedAt: string | null
  /** Whether the host would merge it now; absent from older daemons, which reads as unknown. */
  mergeState?: PullRequestMergeState
  /** What is around the comments and reviews; absent when it could not be read. */
  activity?: PageActivity
  /**
   * Address in a remark -> where GitHub serves it: its proxy copy of an outside image (`camo.githubusercontent.com`), and
   * the signed address of an attached image or video (`attachmentAddress`), which ends after minutes and is never stored
   * or logged. Absent from older daemons.
   */
  imageProxies?: Record<string, string>
}

/**
 * Whether the host would merge a pull request now (GitHub's `mergeStateStatus`, with `mergeable` for conflicts).
 * `clean` merges; `unstable` merges with checks that are not passing; `unknown` is still being worked out by the host.
 */
export type PullRequestMergeState = 'clean' | 'unstable' | 'blocked' | 'behind' | 'conflicting' | 'draft' | 'unknown'

/** How a pull request is merged: a merge commit, one squashed commit, or its commits rebased onto the base. */
export type PullRequestMergeMethod = 'merge' | 'squash' | 'rebase'

/** A pull request after a merge or a close, read back from the host. */
export interface PullRequestActionResult {
  pullRequest: GitPullRequestInfo
  /** The method a merge used; absent for a close. */
  method?: PullRequestMergeMethod
}

/** One open pull request in the project's list, with what is needed to pick one to start a thread from. */
export interface PullRequestListItem {
  number: number
  title: string
  url: string
  isDraft: boolean
  author: string
  headRefName: string
  /** The head branch lives in another repository (a fork). */
  isCrossRepository: boolean
  updatedAt: string
}

/** A pull request named by the user: a number, or a URL or `gh pr checkout` command that also names a repository. */
export interface PullRequestReference {
  number: number
  /** Present when the text named a repository (a URL). */
  host?: string
  nameWithOwner?: string
}

const PULL_REQUEST_REFERENCE_MAX = 2048
const POSITIVE_INTEGER = /^[1-9]\d{0,14}$/

/**
 * Reads a pull request from what a user pastes: `123`, `#123`, `https://<host>/<owner>/<repo>/pull/123`
 * (with anything after the number, such as `/files`), or `gh pr checkout 123` with a number or URL. Only
 * `http(s)` URLs without credentials count and the number must be a positive integer; anything else is
 * null. Whether the repository is the project's is a separate check (`pullRequestReferenceMismatch`).
 */
export function parsePullRequestReference(text: string): PullRequestReference | null {
  let value = text.trim()
  if (!value || value.length > PULL_REQUEST_REFERENCE_MAX) return null
  const command = /^gh\s+pr\s+checkout\s+(\S+)$/i.exec(value)
  if (command) value = command[1]
  const plain = /^#?(\d+)$/.exec(value)
  if (plain) return POSITIVE_INTEGER.test(plain[1]) ? { number: Number(plain[1]) } : null
  const page = parseRepositoryPage(value)
  return page?.kind === 'pull' ? { number: page.number, host: page.host, nameWithOwner: page.nameWithOwner } : null
}

/**
 * The pull request or issue a web address of the host names: `https://<host>/<owner>/<repo>/pull/<number>` or
 * `…/issues/<number>`, with anything after the number. Only `http(s)` without credentials; null for any other text.
 */
export function parseRepositoryPage(text: string): (PullRequestIdentity & { kind: 'pull' | 'issue' }) | null {
  const value = text.trim()
  if (!value || value.length > PULL_REQUEST_REFERENCE_MAX) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || !url.hostname) return null
  const [owner, repository, kind, number] = url.pathname.split('/').filter((segment, index) => index > 0 || segment !== '').map((segment) => {
    try {
      return decodeURIComponent(segment)
    } catch {
      return ''
    }
  })
  if (!owner || !repository || (kind !== 'pull' && kind !== 'issues') || number === undefined || !POSITIVE_INTEGER.test(number)) return null
  if ([owner, repository].some((segment) => /[\s\\/]/.test(segment))) return null
  return { kind: kind === 'pull' ? 'pull' : 'issue', number: Number(number), host: url.host.toLowerCase(), nameWithOwner: `${owner}/${repository}` }
}

/**
 * Why a reference cannot be started from the project whose repository is `identity`; null when it can. A bare
 * number always belongs to the project's repository. A URL must name its host and `owner/repo`, compared
 * ignoring case.
 */
export function pullRequestReferenceMismatch(reference: PullRequestReference, identity: RepositoryIdentity): string | null {
  if (reference.host === undefined || reference.nameWithOwner === undefined) return null
  if (reference.host.toLowerCase() === identity.host.toLowerCase() && reference.nameWithOwner.toLowerCase() === identity.nameWithOwner.toLowerCase()) return null
  return `That pull request belongs to ${reference.host}/${reference.nameWithOwner}, not this project's repository (${identity.host}/${identity.nameWithOwner}).`
}

/** What the start dialog shows for the pull request a pasted reference names. */
export interface PullRequestSummary {
  number: number
  title: string
  url: string
  state: GitPullRequestInfo['state']
  isDraft: boolean
  author: string
  headRefName: string
  isCrossRepository: boolean
}

export interface ResolvedPullRequestSummary {
  pullRequest: PullRequestSummary
  /** Threads that already work on this pull request (not archived). */
  threads: Array<{ id: string; name: string }>
  /** Starting turns on `extensions.worktreeConfig` in the repository (see `WORKTREE_CONFIG_NOTICE`), so the dialog says so first. */
  enablesWorktreeConfig: boolean
}

/**
 * What Start from pull request tells the person when it turns on Git's per-worktree settings in their repository. A
 * worktree of someone else's commits needs them to keep that worktree's hooks and filters off. It is written once,
 * as part of the start, and left on.
 */
export const WORKTREE_CONFIG_NOTICE = "Starting also turns on extensions.worktreeConfig in this repository's Git settings, so the worktree can keep hooks and filters off. It stays on."
export const WORKTREE_CONFIG_NEEDED = "Starting from a pull request needs extensions.worktreeConfig turned on in this repository's Git settings, so the worktree can keep hooks and filters off. It is off. Start again from a Mousse that asks first, or turn it on with `git config extensions.worktreeConfig true`."
export const WORKTREE_CONFIG_ENABLED = "Turned on extensions.worktreeConfig in this repository's Git settings, so the worktree keeps hooks and filters off. It stays on."

export interface StartPullRequestThreadInput {
  projectId: string
  /** A number, or a URL or `gh pr checkout` command naming the pull request. */
  reference: string
  /** Send the seed (and `message`) as the thread's first message; the GUI puts the seed in the composer instead. */
  send?: boolean
  message?: string
  /** Allow a merged or closed pull request. */
  allowClosed?: boolean
  /** Start even though another thread already works on this pull request. */
  allowDuplicate?: boolean
  /**
   * The person was shown `WORKTREE_CONFIG_NOTICE` and started anyway, so the start may turn on `extensions.worktreeConfig`.
   * Without it, a repository with the setting off is refused (`pull_request_worktree_config_needed`) and nothing changes.
   */
  allowWorktreeConfig?: boolean
}

/** What starting a thread from a pull request returns beside the thread itself. */
export interface StartPullRequestThreadResult {
  /** The message the thread starts from: the pull request's title, description and open review comments. */
  seed: string
  /** The commit the thread's worktree starts at. */
  headSha: string
  /** The pull request's head moved between the host's answer and the fetch, so the thread starts at the newer commit. */
  headMoved: boolean
  /** True when the seed was sent as the thread's first message. */
  sent: boolean
  /** Why a requested send did not happen (the text is from people who are not owners, members or collaborators, or the send failed); null otherwise. */
  withheld: string | null
  /** `WORKTREE_CONFIG_ENABLED` when this start turned on `extensions.worktreeConfig` in the repository; null when it changed no repository setting. */
  repositoryConfigChange: string | null
}

/** Where a thread's Push goes and why, when the thread is linked to a pull request. */
export interface PullRequestPushTarget {
  /** The local remote and the branch Push updates; null when Push keeps its usual target. */
  remote: string | null
  branch: string | null
  /** Why Push keeps its usual target ("push by hand"); null when the pull request's branch is the target. */
  reason: string | null
}

/**
 * What a watch does when its pull request changes:
 * - `notify`: the thread gets a passive notice line (never wakes the agent).
 * - `event`: an automation wakes on the changes and the thread gets no notice (`notify` and `wake` serve it too).
 * - `wake`: started by a person or by the thread's agent (`watch_pull_request`); wakes the thread via its inbox
 *   (`thread_wake`) on checks, new or edited reviews/comments, merge conflicts, and merge/close.
 */
export type PullRequestWatchMode = 'off' | 'notify' | 'event' | 'wake'

/** One page-bounded read of line comments: `drained` says the read reached the end; otherwise it continues at `nextPage`. */
export interface LineCommentRead {
  comments: PullRequestComment[]
  drained: boolean
  nextPage: number
  /** The latest time any comment read was updated, as the host wrote it; null when none was read. */
  newestUpdatedAt: string | null
  /** How many requests the read made. */
  pages?: number
}

/** Why a watch ended; the thread gets a line that names it. */
export const PULL_REQUEST_WATCH_ENDS = [
  'merged', 'closed', 'id_cap', 'read_failures', 'not_found', 'signed_out', 'stopped', 'unlinked',
  'project_missing', 'archived', 'trashed'
] as const

export type PullRequestWatchEnd = (typeof PULL_REQUEST_WATCH_ENDS)[number]

export type PullRequestWatchPause = 'rate-limited' | 'signed-out'

/** What a thread's watch is doing now, for the Pull request tab. */
export interface PullRequestWatchStatus {
  threadId: string
  mode: PullRequestWatchMode
  /** `watching`: polling; `paused`: waiting out a rate limit or a sign-out; `ended`: stopped on its own, see `ended`; `off`. */
  state: 'watching' | 'paused' | 'ended' | 'off'
  /** What a paused watch waits out; null when it is not paused. */
  paused: PullRequestWatchPause | null
  /** When the next read is due; null when nothing is scheduled. */
  nextCheckAt: string | null
  ended: { reason: PullRequestWatchEnd; at: string } | null
  /** The account the host's credential belongs to; its own comments are not reported. */
  viewer: string | null
  host: string | null
}

/** A thread's link to a pull request, set when it creates one, starts from one, or watches one. */
export interface ThreadPullRequestLink {
  number: number
  url: string
  host: string
  nameWithOwner: string
  headRefName: string
  baseRefName: string
  headRepository: string | null
  isCrossRepository: boolean
  linkedAt: string
  /** The thread was started from this pull request, so its worktree begins at the pull request's head and Push may go to its branch. */
  startedFromPullRequest?: true
}

/** Whether `link` is the same pull request as `other` (host, repository and number, ignoring case). */
export function sameLinkedPullRequest(link: Pick<ThreadPullRequestLink, 'host' | 'nameWithOwner' | 'number'> | undefined, other: Pick<ThreadPullRequestLink, 'host' | 'nameWithOwner' | 'number'> | undefined): boolean {
  if (!link || !other) return false
  return link.number === other.number && link.host.toLowerCase() === other.host.toLowerCase() && link.nameWithOwner.toLowerCase() === other.nameWithOwner.toLowerCase()
}

/** What the counts of a pull request's checks say together: one that failed counts before those still running. */
export function checkStateOf({ failed, pending, total }: GitPullRequestInfo['checkCounts']): PullRequestCheckState {
  return failed > 0 ? 'failing' : pending > 0 ? 'pending' : total > 0 ? 'passing' : 'none'
}

/** Where a pull request stands, as every read of the host says it. */
export type PullRequestStanding = Pick<GitPullRequestInfo, 'url' | 'title' | 'state' | 'isDraft' | 'checkCounts' | 'askedAt'>

/**
 * A pull request of a thread, as its sidebar row and side card show it (`Thread.pullRequests`): one it was linked to, or
 * one that came from what it pushed. Kept in the thread's own metadata, so the list never asks the host. The rest is as
 * the host last said, all of it at once: with a `state`, no `checkCounts` means it has no checks.
 */
export interface ThreadPullRequestSummary {
  number: number
  url: string
  nameWithOwner: string
  title?: string
  state?: GitPullRequestInfo['state']
  isDraft?: true
  checkCounts?: GitPullRequestInfo['checkCounts']
  /** When the host was asked and first said this. */
  askedAt?: number
}

/** The most pull requests a thread keeps in its list; past it the oldest leaves. */
export const MAX_THREAD_PULL_REQUESTS = 20
const SUMMARY_TITLE_CHARS = 120

const sameUrl = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** What the host said about a pull request, as a summary's fields. */
export function pullRequestSummaryFields(info: PullRequestStanding): Omit<ThreadPullRequestSummary, 'number' | 'url' | 'nameWithOwner'> {
  const title = info.title.replace(/\s+/g, ' ').trim()
  return {
    ...(title ? { title: [...title].length > SUMMARY_TITLE_CHARS ? `${[...title].slice(0, SUMMARY_TITLE_CHARS - 1).join('')}…` : title } : {}),
    state: info.state,
    ...(info.isDraft ? { isDraft: true as const } : {}),
    ...(info.checkCounts.total ? { checkCounts: info.checkCounts } : {}),
    ...(info.askedAt ? { askedAt: info.askedAt } : {})
  }
}

/** The summary of a link, before anything else is known about it. */
export function summaryOfLink(link: Pick<ThreadPullRequestLink, 'number' | 'url' | 'nameWithOwner'>): ThreadPullRequestSummary {
  return { number: link.number, url: link.url, nameWithOwner: link.nameWithOwner }
}

/**
 * The list with `entry` in it: what the host said in `entry` takes the place of all it said before of the same pull
 * request (by URL); a new one goes last, and the oldest leaves past `MAX_THREAD_PULL_REQUESTS`. The list itself when it
 * says nothing new.
 */
export function withThreadPullRequest(list: ThreadPullRequestSummary[], entry: ThreadPullRequestSummary): ThreadPullRequestSummary[] {
  const at = list.findIndex((known) => sameUrl(known.url, entry.url))
  if (at < 0) return [...list, entry].slice(-MAX_THREAD_PULL_REQUESTS)
  const known = list[at]
  if (!entry.state) return list
  const said = { ...summaryOfLink(known), ...(known.title ? { title: known.title } : {}), ...entry }
  if (JSON.stringify({ ...said, askedAt: known.askedAt }) === JSON.stringify(known)) return list
  const next = list.slice()
  next[at] = said
  return next
}

/**
 * Every pull request of the thread, oldest first. A thread linked before the list was kept has only its
 * `pullRequest`; that link counts as its one entry.
 */
export function threadPullRequestsOf(thread: { pullRequest?: ThreadPullRequestLink; pullRequests?: ThreadPullRequestSummary[] }): ThreadPullRequestSummary[] {
  const list = thread.pullRequests ?? []
  const link = thread.pullRequest
  if (!link || list.some((entry) => sameUrl(entry.url, link.url))) return list
  return [...list, summaryOfLink(link)]
}

/** The pull request, standing as another answer of the host says. */
export function withStanding<T extends PullRequestStanding>(pullRequest: T, { title, state, isDraft, checkCounts, askedAt }: Omit<PullRequestStanding, 'url'>): T {
  return { ...pullRequest, title, state, isDraft, checkCounts, askedAt, ...('checks' in pullRequest ? { checks: checkStateOf(checkCounts) } : {}) }
}

/** A pull request as read when the host was asked at `askedAt`, with the state and checks the thread's list has, when it heard those later. */
export function asListed<T extends GitPullRequestInfo>(pullRequest: T, listed: readonly ThreadPullRequestSummary[], askedAt = pullRequest.askedAt): T {
  const entry = listed.find((known) => sameUrl(known.url, pullRequest.url))
  if (!entry?.state || (entry.askedAt ?? 0) <= (askedAt ?? 0)) return pullRequest
  // Its title is cut short there.
  return withStanding(pullRequest, { title: pullRequest.title, state: entry.state, isDraft: entry.isDraft === true, checkCounts: entry.checkCounts ?? { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 }, askedAt: entry.askedAt })
}

/**
 * Returns `editedAt` when it is a valid timestamp strictly after `createdOrSubmittedAt` (or when the base timestamp is
 * missing/invalid); null otherwise.
 */
export function remarkEditedAfter(createdOrSubmittedAt: string | null | undefined, editedAt?: string | null): string | null {
  if (!editedAt) return null
  const editMs = Date.parse(editedAt)
  if (!Number.isFinite(editMs)) return null
  const baseMs = createdOrSubmittedAt ? Date.parse(createdOrSubmittedAt) : Number.NaN
  return !Number.isFinite(baseMs) || editMs > baseMs ? editedAt : null
}

/** The timestamp of a remark's latest activity: its edit time when edited after creation/submission, else its creation/submission time. */
export function remarkActivityTime(createdOrSubmittedAt: string | null | undefined, editedAt?: string | null): string | null {
  const edited = remarkEditedAfter(createdOrSubmittedAt, editedAt)
  if (edited) return edited
  return createdOrSubmittedAt && Number.isFinite(Date.parse(createdOrSubmittedAt)) ? createdOrSubmittedAt : null
}

/**
 * True for a review bot's auto-generated "review triggered" acknowledgement comment (such as CodeRabbit's placeholder
 * reply before the actual review finishes), so watches and review wake-ups wait for the real review instead of waking early.
 */
export function isReviewAcknowledgement(comment: { author: string; body: string }): boolean {
  return (
    comment.author.toLowerCase().replace(/\[bot\]$/, '') === 'coderabbitai' &&
    /<!-- This is an auto-generated reply by CodeRabbit -->[\s\S]*?<summary>[^\p{L}<]*Actions? performed<\/summary>\s*(?:<dl>\s*<dd>\s*<br>\s*)?(?:Full review|Review) triggered\./u.test(
      comment.body.slice(0, 1_000)
    )
  )
}
