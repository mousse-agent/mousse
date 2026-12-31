import type { UserAction } from './gitPolicy'
import type { FileDiffText } from './pullRequestGuide'
import type { IssueDetail } from '../../shared/issues'
import type { PullRequestChange, PullRequestChanged, PullRequestChoiceKind, PullRequestChoices } from '../../shared/pullRequestChanges'
import type { PullRequestCommits, PullRequestFileContent, PullRequestFiles } from '../../shared/pullRequestFiles'
import type {
  CreatePullRequestInput,
  GitPullRequestInfo,
  GitPullRequestLookup,
  LineCommentRead,
  PullRequestBaseBranches,
  PullRequestCheckLog,
  PullRequestDetail,
  PullRequestIdentity,
  PullRequestListItem,
  PullRequestMergeMethod,
  PullRequestStanding,
  RepositoryIdentity,
  ThreadPullRequestSummary
} from '../../shared/pullRequests'
import type { RepositoryListRead, RepositoryListRequest } from '../../shared/repositoryLists'

/** Minimal title and description of a linked pull request or issue, used as reference context when naming a thread. */
export interface LinkSubject {
  readonly url: string
  readonly kind: 'pull' | 'issue'
  readonly number: number
  readonly title: string
  readonly body: string
}

/** A branch as it was pushed: the repository it went to, its name there, the commit it was left at, and when, in ms. */
export interface PushedBranch {
  nameWithOwner: string
  branch: string
  commit: string
  at: number
}

export type FoundPullRequest = PullRequestStanding & Pick<ThreadPullRequestSummary, 'number' | 'nameWithOwner'>

export interface LinkSubjectQuery {
  readonly host: string
  readonly nameWithOwner: string
  readonly kind: 'pull' | 'issue'
  readonly number: number
}

/**
 * Everything Mousse asks a code hosting service about pull requests. GitHub through `gh` is
 * the only implementation; callers depend on this interface, never on `gh`. `cwd` only picks the
 * command's working folder: shared reads are keyed by the repository, not by folder.
 */
export interface CodeHost {
  /**
   * Tells `listener` what every read here says about pull requests, once per answer of the host (a value served again
   * from a cache is not told again), with when it was asked (`askedAt`). Never an older answer after a newer one: no read
   * here says where one stood before what was said of it already. Returns how to stop.
   */
  onPullRequests(listener: (standings: readonly PullRequestStanding[]) => void): () => void
  /**
   * In one request to `host`: for each of `pushes`, the pull requests from that branch that hold the pushed commit and
   * were not over before it, in the order given, or null for one the host gave no answer about; and where the pull
   * requests at `urls` stand, which only `onPullRequests` tells. Not cached; throws as a detail read does.
   */
  followPullRequests(host: string, pushes: readonly PushedBranch[], urls: readonly string[]): Promise<Array<FoundPullRequest[] | null>>
  /** Host and `owner/repo` of the folder's repository; cached for 10 minutes per folder. */
  repositoryIdentity(cwd: string): Promise<RepositoryIdentity>
  /**
   * Reads a pull request or issue's title and description by explicit host, `owner/repo`, kind and number.
   * Cached briefly per link and returns null on any error, timeout, or missing `gh` CLI (never throws).
   */
  readLinkSubject?(link: LinkSubjectQuery, options?: { cwd?: string; timeoutMs?: number }): Promise<LinkSubject | null>
  /** The pull request for a branch, by default the folder's current one. Cached for 30 seconds per repository and branch. */
  lookupPullRequest(cwd: string, branch?: string, options?: { force?: boolean }): Promise<GitPullRequestLookup>
  /**
   * One pull request of the folder's repository with its reviews, comments and each check. Cached for 30
   * seconds per pull request and shared by every folder of the repository. A failure throws a
   * `PullRequestReadError` carrying the host's own message. With `lineComments: false` the line comments are not read (`comments` holds
   * the conversation only): a watch reads them itself, a page at a time, and keeps its own cache entry. With `notBefore`
   * (ms) only a read started at or after that time answers: no value cached, nor a read in flight, from before it.
   */
  getPullRequestDetail(cwd: string, number: number, options?: { force?: boolean; lineComments?: boolean; notBefore?: number }): Promise<PullRequestDetail>
  /**
   * One pull request identified explicitly by host, `owner/repo` and number (no local folder required).
   * Shares the same per-pull-request 30-second cache as `getPullRequestDetail`.
   */
  getPullRequestDetailByIdentity?(identity: PullRequestIdentity, options?: { force?: boolean; lineComments?: boolean }): Promise<PullRequestDetail>
  /**
   * One issue by host, `owner/repo` and number, with its comments; null when that number is a pull request. Cached and
   * failing as `getPullRequestDetailByIdentity`.
   */
  getIssueByIdentity(identity: PullRequestIdentity, options?: { force?: boolean }): Promise<IssueDetail | null>
  /** What a labels or people picker offers for the repository of a pull request or issue. Cached for 30 seconds; fails as a detail read does. */
  listChoices(identity: PullRequestIdentity, what: PullRequestChoiceKind): Promise<PullRequestChoices>
  /** The end of the log of one job of the repository's checks (`PullRequestCheck.job`). A log that can't be read says why in its answer. */
  checkLog(identity: PullRequestIdentity, job: string): Promise<PullRequestCheckLog>
  /** Whether each of these jobs or runs ran for `commit`. Asked of the host each time: a check's own link can name any it likes. */
  ranForCommit(identity: PullRequestIdentity, commit: string, of: 'job' | 'run', ids: readonly string[]): Promise<boolean>
  /** The files a pull request changes, or with `commit` one of its commits. Cached for 30 seconds; fails as a detail read does. */
  listPullRequestFiles(identity: PullRequestIdentity, options?: { commit?: string; force?: boolean }): Promise<PullRequestFiles>
  /** Both sides of one file of that list, as they are at the list's `headSha`; only a file in the list is read. */
  readPullRequestFile(identity: PullRequestIdentity, file: { path: string; headSha: string; commit?: string }): Promise<PullRequestFileContent>
  /** Every file of that list with its diff as text, at `headSha`; a diff of more than `max` characters is null. */
  readPullRequestDiff(identity: PullRequestIdentity, headSha: string, max: number): Promise<FileDiffText[]>
  /** A page of the pull request's commits, newest first; `before` is the page's before it. Cached for 30 seconds. */
  listPullRequestCommits(identity: PullRequestIdentity, options?: { before?: string; force?: boolean }): Promise<PullRequestCommits>
  /**
   * Changes one pull request or issue, named by its repository and number, and returns what the host says is different
   * now. A refusal throws a `PullRequestChangeError` with the reason for a person.
   */
  changeByIdentity(identity: PullRequestIdentity, kind: 'pull' | 'issue', change: PullRequestChange, userRequested: UserAction): Promise<PullRequestChanged>
  /** `userRequested` is the user's Create pull request action; the central Git check (`gitPolicy`) needs it for any change on the host. */
  createPullRequest(cwd: string, input: CreatePullRequestInput, userRequested: UserAction): Promise<GitPullRequestInfo>
  listBaseBranches(cwd: string): Promise<PullRequestBaseBranches>
  /** The merge method the host's own merge button offers the signed-in account in the folder's repository; null when it cannot be read. */
  defaultMergeMethod(cwd: string): Promise<PullRequestMergeMethod | null>
  /**
   * Merges a pull request of the folder's repository and returns it as read back. The head branch is kept. With `headSha`
   * the host refuses when the head moved since. A failure throws with the host's own reason.
   */
  mergePullRequest(cwd: string, number: number, options: { method: PullRequestMergeMethod; headSha?: string }, userRequested: UserAction): Promise<GitPullRequestInfo>
  /** Closes a pull request of the folder's repository without merging it, keeping its branch; returns it as read back. */
  closePullRequest(cwd: string, number: number, userRequested: UserAction): Promise<GitPullRequestInfo>
  /**
   * The remote that points at the folder's repository, else `origin`, else the only remote; null when there is none.
   * With `identity` it is only a remote whose URL is exactly that repository (same host and `owner/repo`, whatever
   * the scheme), never a fallback: a fetch or a push must not go to a repository that is merely nearby. With
   * `push` every URL the remote pushes to (`pushurl`, URL rewrites) must be that repository as well.
   */
  remoteForRepository(cwd: string, identity?: RepositoryIdentity, options?: { push?: boolean }): Promise<string | null>
  /** The open pull requests of the folder's repository, most recently updated first. Cached for 30 seconds per repository. */
  listPullRequests(cwd: string, options?: { limit?: number; force?: boolean }): Promise<PullRequestListItem[]>
  /** The pull requests or issues of the folder's repository as the GitHub tab lists them, in one request. Cached for 30 seconds; fails as `listPullRequests` does. */
  readRepositoryList(cwd: string, request: RepositoryListRequest, options?: { force?: boolean }): Promise<RepositoryListRead>
  /**
   * Fetches a pull request's head commit into `refs/mousse/pull/<number>/head` of the folder's repository from the remote
   * whose URL is the pull request's repository, and returns the commit. The head may live in a fork; it is read through the
   * base repository, so no remote is added. Nothing from the fetched commits runs.
   */
  fetchPullRequestHead(cwd: string, pullRequest: PullRequestIdentity): Promise<string>
  /** Deletes the ref `fetchPullRequestHead` wrote once nothing needs it, only if it still holds `sha`. Never throws. */
  releasePullRequestHead(cwd: string, pullRequest: PullRequestIdentity, sha: string): Promise<void>
  /** The default branch name already looked up for this folder, or undefined. Never contacts the host. */
  cachedDefaultBranch(cwd: string): string | undefined
  /**
   * Line comments of a pull request updated at or after `cursor.since`, oldest update first, `maxPages` pages of 100 from
   * `cursor.page`. Not cached: a watch reads its own position. `drained` is true when a page came back short.
   */
  listLineCommentsSince(cwd: string, pullRequest: PullRequestIdentity, cursor: { since: string; page: number }, maxPages?: number): Promise<LineCommentRead>
  /**
   * Line comments created at or after `createdSince`, newest creation first, from page `page`. Creation order is never changed
   * by an edit, so a read that continues over several calls enumerates the same set. `drained` is true on a short page or as soon
   * as a page holds a comment older than `createdSince` (an older one only appears because it was edited since).
   */
  listLineCommentsCreatedSince(cwd: string, pullRequest: PullRequestIdentity, createdSince: string, page: number, maxPages?: number): Promise<LineCommentRead>
  /** The account the host's credential belongs to, or null when it cannot be read; cached for 10 minutes per host. */
  viewerLogin(cwd: string): Promise<string | null>
}
