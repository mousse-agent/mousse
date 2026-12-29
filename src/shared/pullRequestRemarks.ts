/**
 * What the page of a pull request or issue shows around its comments and reviews (who may do what, reactions, resolved
 * threads, pushes and label changes), and what a person writes there. As `pullRequests.ts`, it names no hosting service.
 */

export const REACTIONS = ['THUMBS_UP', 'THUMBS_DOWN', 'LAUGH', 'HOORAY', 'CONFUSED', 'HEART', 'ROCKET', 'EYES'] as const
export type Reaction = (typeof REACTIONS)[number]

export interface ReactionCount {
  content: Reaction
  count: number
  /** The account that reads the page is among them. */
  mine: boolean
}

/** What the host says of a thread on a line of the diff. */
export interface RemarkThread {
  /** The host's id of the thread, which resolves it. */
  id: string
  /** The review its first comment came with; null when the host did not say. */
  reviewId: string | null
  resolved: boolean
  resolvedBy: string | null
  /** The code it is about has changed since. */
  outdated: boolean
  /** The account may resolve it, or open it again when it is resolved. */
  canResolve: boolean
  canReply: boolean
}

/** What happened on the page besides comments and reviews. */
export type PageEvent = { id: string; at: string; actor: string } & (
  | { type: 'commit'; sha: string; title: string }
  | { type: 'force-push'; sha: string }
  | { type: 'label'; added: boolean; name: string; color: string }
  | { type: 'state'; to: 'merged' | 'closed' | 'reopened' | 'ready' | 'draft'; reason?: 'not_planned' | 'duplicate' }
)

/** Read beside the page's text, in one request. */
export interface PageActivity {
  /** The login that reads the page: its own comments can be edited and deleted. */
  viewer: string
  /** The account may push to the repository, so it may run checks again and approve runs. */
  canWrite: boolean
  /** How many commits its base branch has that a pull request does not; null where that is not known. */
  behind: number | null
  /** Workflow runs of the newest commit that wait for someone to let them start. */
  waitingRuns: Array<{ id: string; name: string }>
  /** By login, where the host serves the photo of someone who is on the page. */
  photos: Record<string, string>
  /** Logins of the authors that are apps. */
  bots: string[]
  /** Oldest first: the newest ones, when there are more than one read holds. */
  events: PageEvent[]
  /** There are older pushes and changes than `events` holds. */
  eventsTruncated: boolean
  /** By the id of the thread's first comment. A thread the read did not reach is not in it. */
  threads: Record<string, RemarkThread>
  /** By the id of the comment or review; one without reactions is not in it. */
  reactions: Record<string, ReactionCount[]>
}

/** The most characters kept of a line of `RemarkCode`, its first mark counted. */
export const REMARK_CODE_LINE_CHARS = 240

/** The end of the diff a line comment was made on: its lines with their `+`, `-` or space, and the numbers the first one has. */
export interface RemarkCode {
  /** Each cut at `REMARK_CODE_LINE_CHARS`. */
  lines: string[]
  oldStart: number
  newStart: number
}

export type ReviewVerdict = 'comment' | 'approve' | 'request_changes'

/** A comment on lines of the diff that goes out with a review. `startLine` is the first of several lines. */
export interface ReviewLineComment {
  path: string
  line: number
  startLine?: number
  side: 'LEFT' | 'RIGHT'
  body: string
}

/**
 * Names one attempt to send, so that it never lands twice: the same `key` is answered with what the first one did, and
 * with `tried` (when the same words were first sent, ISO) the host is asked whether they arrived before they are sent.
 */
export interface RemarkSend {
  key: string
  tried?: string
}

export type RemarkChange =
  | { type: 'comment'; body: string; send: RemarkSend }
  /** `to` is the first comment of a thread on the diff. */
  | { type: 'reply'; to: string; body: string; send: RemarkSend }
  /** `head` is the commit the person looked at; the review belongs to it. */
  | { type: 'review'; verdict: ReviewVerdict; body: string; head: string; comments: ReviewLineComment[]; send: RemarkSend }
  /** `remark` is the host's id (`remarkNodeId`). Refused when the text on the host is no longer `from`. */
  | { type: 'edit'; remark: string; from: string; to: string }
  | { type: 'delete'; remark: string }
  | { type: 'react'; remark: string; content: Reaction; on: boolean }
  | { type: 'resolve'; thread: string; resolved: boolean }

/** The id a comment or review is changed by on the host. */
export function remarkNodeId(remark: { id: string; nodeId?: string }): string {
  return remark.nodeId ?? remark.id
}

/** The longest comment the host takes. */
export const MAX_REMARK = 65_536
/** Line comments one review can carry. */
export const MAX_REVIEW_COMMENTS = 100
