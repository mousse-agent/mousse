import type { HostReference, IssueDetail, IssueLabel } from './issues'
import type { GitPullRequestInfo, PullRequestDetail, RepositoryIdentity } from './pullRequests'

/** The pull requests and issues of a repository, as the GitHub tab lists them. As `pullRequests.ts`, it names no hosting service. */

export type RepositoryListKind = 'pulls' | 'issues'

/**
 * The parts of a list, each with its own count and pages. `yours`: open pull requests the person opened, or open issues
 * assigned to them. `asked`: open pull requests their review is asked on. `open`: the other open ones. `recent`: merged, or
 * closed issues, of the last seven days. `found`: what a search or filter found, in place of all the others.
 */
export type RepositoryListPart = 'yours' | 'asked' | 'open' | 'recent' | 'found'

export type RepositoryListState = 'open' | 'closed' | 'merged'

/** What a list is narrowed to; an empty one is no filter. */
export interface RepositoryListFilter {
  /** Words, in the host's own search language. */
  text?: string
  /** Absent: any. `closed` leaves out merged pull requests. */
  state?: RepositoryListState
  /** Opened by the person. */
  mine?: true
  label?: string
}

export interface RepositoryListRequest {
  kind: RepositoryListKind
  filter?: RepositoryListFilter
  /** Rows to read of a part, up to `REPOSITORY_LIST_MAX`. When absent it is a page, and for `recent` only the count. */
  rows?: Partial<Record<RepositoryListPart, number>>
  /** Only the next page of one part, after this cursor. */
  more?: { part: RepositoryListPart; after: string | null }
}

/** The rows of a page. */
export const REPOSITORY_LIST_PAGE = 30
export const REPOSITORY_LIST_MAX = 100

interface ListedPage {
  number: number
  title: string
  url: string
  author: string
  /** Where the host serves the author's photo. */
  photo: string | null
  labels: IssueLabel[]
}

export interface ListedPullRequest extends ListedPage, Pick<GitPullRequestInfo, 'state' | 'isDraft' | 'checkCounts'>, Pick<PullRequestDetail, 'headRefName' | 'updatedAt' | 'mergedAt' | 'reviewDecision'> {
  kind: 'pull'
  /** Read in full only for the person's own pull requests and those they are asked to review; otherwise a conflict or `unknown`. */
  mergeState: NonNullable<PullRequestDetail['mergeState']>
}

export interface ListedIssue extends ListedPage, Pick<IssueDetail, 'state' | 'stateReason' | 'createdAt' | 'closedAt'> {
  kind: 'issue'
  /** The pull requests that close it, or did; the first two. */
  pullRequests: HostReference[]
}

export type ListedRow = ListedPullRequest | ListedIssue

export interface RepositoryListPartRead {
  total: number
  rows: ListedRow[]
  /** The cursor of the next page; null at the end, and where nothing was read but the count. */
  after: string | null
}

export interface RepositoryListRead {
  repository: RepositoryIdentity
  /** The login whose account read it. */
  viewer: string
  /** Every open pull request and issue of the repository. */
  open: Record<RepositoryListKind, number>
  parts: Partial<Record<RepositoryListPart, RepositoryListPartRead>>
}
