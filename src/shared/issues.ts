import type { PageActivity } from './pullRequestRemarks'
import type { PullRequestComment, PullRequestDetail, PullRequestIdentity } from './pullRequests'

/** Why an issue was closed, or `reopened` for an open one that was closed before. */
export type IssueStateReason = 'completed' | 'not_planned' | 'duplicate' | 'reopened'

export interface IssueLabel {
  name: string
  /** Six hex digits without the `#`, as the host gives it; empty when it gave none. */
  color: string
  description: string
}

/** Another issue or pull request, by its address: one that closes this one, or that this one closes. */
export interface HostReference {
  number: number
  url: string
  /** `owner/repo`. */
  repository: string
}

/** An issue with everything the panel shows. Its number is of the same row as the repository's pull requests. */
export interface IssueDetail {
  identity: PullRequestIdentity
  number: number
  title: string
  url: string
  state: 'open' | 'closed'
  stateReason: IssueStateReason | null
  author: string
  labels: IssueLabel[]
  /** Logins. */
  assignees: string[]
  milestone: string | null
  body: string
  /** The description was cut; the full text is on the host. */
  bodyTruncated?: boolean
  /** Oldest first; `path` is null in each. */
  comments: PullRequestComment[]
  /** The pull requests that close it, or did. */
  pullRequests: HostReference[]
  createdAt: string
  updatedAt: string
  closedAt: string | null
  /** What is around the comments; absent when it could not be read. */
  activity?: PageActivity
  /** Address in a remark -> where GitHub serves it, as in `PullRequestDetail`. */
  imageProxies?: Record<string, string>
}

/** What an issue's address leads to: the host numbers issues and pull requests together, so it can be a pull request's. */
export type IssueRead = { issue: IssueDetail } | { pullRequest: PullRequestDetail }
