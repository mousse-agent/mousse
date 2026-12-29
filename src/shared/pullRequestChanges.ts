import type { IssueDetail, IssueLabel } from './issues'
import { MAX_REMARK, MAX_REVIEW_COMMENTS, REACTIONS, type RemarkChange, type RemarkSend, type ReviewLineComment } from './pullRequestRemarks'
import type { PullRequestComment, PullRequestDetail, ViewedPullRequest } from './pullRequests'

/**
 * What a person changes on a pull request or issue from its page. The host numbers both together and keeps their
 * labels, people, text, comments and state the same way, so one call serves both.
 */

/** A text as it was when the person started to edit it, and what they made of it. */
export interface TextEdit {
  from: string
  to: string
}

export type PullRequestChange =
  /** `add` goes first, so nothing is ever left with neither. Reviewers are logins, or teams as `owner/team`. */
  | { type: 'labels' | 'assignees' | 'reviewers'; add: string[]; remove: string[] }
  /** Refused when the text on the host is no longer `from`. */
  | { type: 'text'; title?: TextEdit; body?: TextEdit }
  | { type: 'state'; open: boolean; reason?: 'completed' | 'not_planned' }
  | { type: 'draft'; draft: boolean }
  /** Brings the base branch into the pull request's, with a merge commit or by rebasing its commits. */
  | { type: 'update-branch'; method: 'merge' | 'rebase' }
  /** Runs one job again, or every failed job of the runs. `ids` are the host's (`PullRequestCheck.job` and `run`). */
  | { type: 'rerun'; what: 'job' | 'failed-jobs'; ids: string[] }
  /** Lets the runs start that wait because the change comes from someone new to the repository. */
  | { type: 'approve-runs'; ids: string[] }
  /** Comments and reviews. */
  | RemarkChange

/** What a change made different, as the host answered; `added` is a comment it now has. */
export type PullRequestChanged = Partial<
  Pick<PullRequestDetail, 'title' | 'body' | 'isDraft' | 'reviewRequests'> & Pick<IssueDetail, 'state' | 'stateReason' | 'labels' | 'assignees'>
  & { added: PullRequestComment }
>

/** The pull request or issue a change is made to. With a thread or project of another computer it is made there, with that computer's login. */
export interface PullRequestTarget extends ViewedPullRequest {
  projectId?: string
}

export type PullRequestChoiceKind = 'labels' | 'people'

/** What a picker offers: the repository's labels, or the people who can be assigned and asked to review. */
export interface PullRequestChoices {
  labels: IssueLabel[]
  /** Logins. */
  people: string[]
  /** By login, where the host serves their photo. */
  photos: Record<string, string>
  /** There are more than were read. */
  truncated: boolean
  /** Whether the account may change them; null when the host did not say. */
  canChange: boolean | null
}

/** The most labels or people one change adds or removes. */
const MAX_NAMES = 100
const MAX_TITLE = 256
/** The longest description the host takes. */
export const MAX_DESCRIPTION = 65_536

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}(?:\[bot\])?$/
const TEAM = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/
const LABEL = /^[^\u0000-\u001f\u007f]{1,200}$/

const NAME_RULES: Record<'labels' | 'assignees' | 'reviewers', (name: string) => boolean> = {
  labels: (name) => LABEL.test(name) && name.trim() !== '',
  assignees: (name) => LOGIN.test(name),
  reviewers: (name) => LOGIN.test(name) || TEAM.test(name)
}

function fields(value: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} must be an object`)
  const extra = Object.keys(value).find((key) => !allowed.includes(key))
  if (extra) throw new Error(`${what}.${extra} is not allowed`)
  return value as Record<string, unknown>
}

function names(value: unknown, valid: (name: string) => boolean, what: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_NAMES) throw new Error(`${what} must be a list of at most ${MAX_NAMES} names`)
  for (const name of value) if (typeof name !== 'string' || !valid(name)) throw new Error(`${what} has a name that cannot be used`)
  return [...new Set(value as string[])]
}

function edit(value: unknown, what: string, max: number): TextEdit | undefined {
  if (value === undefined) return undefined
  const { from, to } = fields(value, ['from', 'to'], what)
  if (typeof from !== 'string' || typeof to !== 'string' || from.length > MAX_DESCRIPTION || to.length > max) throw new Error(`${what} must be at most ${max} characters`)
  return { from, to }
}

function oneOf<const T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (!allowed.includes(value as T)) throw new Error(`${what} must be ${allowed.join(' or ')}`)
  return value as T
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${what} must be true or false`)
  return value
}

/** Runs or jobs one change names. */
const MAX_RUNS = 50

function hostIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RUNS) throw new Error(`change.ids must be a list of 1 to ${MAX_RUNS} ids`)
  return [...new Set(value.map((id) => matching(id, /^\d{1,20}$/, 'change.ids')))]
}

const SEND_KEY = /^[A-Za-z0-9-]{8,64}$/
/** The host's own ids (GitHub's are Base64 with `_`). */
const NODE_ID = /^[A-Za-z0-9_+/=-]{4,200}$/

function matching(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`${what} is not valid`)
  return value
}

function words(value: unknown, what: string, required: boolean): string {
  if (typeof value !== 'string' || value.length > MAX_REMARK) throw new Error(`${what} must be at most ${MAX_REMARK} characters`)
  if (required && !value.trim()) throw new Error(`${what} is empty`)
  return value
}

function send(value: unknown): RemarkSend {
  const p = fields(value, ['key', 'tried'], 'change.send')
  if (p.tried !== undefined && (typeof p.tried !== 'string' || p.tried.length > 40 || Number.isNaN(Date.parse(p.tried)))) throw new Error('change.send.tried must be a time')
  return { key: matching(p.key, SEND_KEY, 'change.send.key'), ...(p.tried ? { tried: p.tried as string } : {}) }
}

function lineNumber(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${what} must be a line number`)
  return value as number
}

function lineComment(value: unknown): ReviewLineComment {
  const p = fields(value, ['path', 'line', 'startLine', 'side', 'body'], 'change.comments')
  if (typeof p.path !== 'string' || !p.path || p.path.length > 4096 || p.path.includes('\0')) throw new Error('change.comments.path is not valid')
  const line = lineNumber(p.line, 'change.comments.line')
  const startLine = p.startLine === undefined ? undefined : lineNumber(p.startLine, 'change.comments.startLine')
  if (startLine !== undefined && startLine >= line) throw new Error('change.comments.startLine must be before the line')
  return { path: p.path, line, ...(startLine ? { startLine } : {}), side: oneOf(p.side, ['LEFT', 'RIGHT'], 'change.comments.side'), body: words(p.body, 'change.comments.body', true) }
}

function remarkChange(value: unknown, type: unknown): RemarkChange | null {
  switch (type) {
    case 'comment': {
      const p = fields(value, ['type', 'body', 'send'], 'change')
      return { type, body: words(p.body, 'change.body', true), send: send(p.send) }
    }
    case 'reply': {
      const p = fields(value, ['type', 'to', 'body', 'send'], 'change')
      return { type, to: matching(p.to, /^\d{1,20}$/, 'change.to'), body: words(p.body, 'change.body', true), send: send(p.send) }
    }
    case 'review': {
      const p = fields(value, ['type', 'verdict', 'body', 'head', 'comments', 'send'], 'change')
      if (!Array.isArray(p.comments) || p.comments.length > MAX_REVIEW_COMMENTS) throw new Error(`change.comments must be a list of at most ${MAX_REVIEW_COMMENTS}`)
      const verdict = oneOf(p.verdict, ['comment', 'approve', 'request_changes'], 'change.verdict')
      const comments = p.comments.map(lineComment)
      // The host takes an approval without words, and a comment without its own when it has line comments.
      const body = words(p.body, 'change.body', verdict === 'request_changes' || (verdict === 'comment' && comments.length === 0))
      return { type, verdict, body, head: matching(p.head, /^[0-9a-f]{7,64}$/i, 'change.head'), comments, send: send(p.send) }
    }
    case 'edit': {
      const p = fields(value, ['type', 'remark', 'from', 'to'], 'change')
      return { type, remark: matching(p.remark, NODE_ID, 'change.remark'), from: words(p.from, 'change.from', false), to: words(p.to, 'change.to', true) }
    }
    case 'delete':
      return { type, remark: matching(fields(value, ['type', 'remark'], 'change').remark, NODE_ID, 'change.remark') }
    case 'react': {
      const p = fields(value, ['type', 'remark', 'content', 'on'], 'change')
      return { type, remark: matching(p.remark, NODE_ID, 'change.remark'), content: oneOf(p.content, REACTIONS, 'change.content'), on: flag(p.on, 'change.on') }
    }
    case 'resolve': {
      const p = fields(value, ['type', 'thread', 'resolved'], 'change')
      return { type, thread: matching(p.thread, NODE_ID, 'change.thread'), resolved: flag(p.resolved, 'change.resolved') }
    }
    default:
      return null
  }
}

/** Checks a change a client sent, for a pull request or an issue; throws with what is wrong. */
export function parsePullRequestChange(value: unknown, kind: 'pull' | 'issue'): PullRequestChange {
  const type = value && typeof value === 'object' ? (value as { type?: unknown }).type : undefined
  if (kind === 'issue' && ['reviewers', 'draft', 'update-branch', 'rerun', 'approve-runs', 'reply', 'review', 'resolve'].includes(type as string)) throw new Error(`An issue has no ${type}`)
  const remark = remarkChange(value, type)
  if (remark) return remark
  switch (type) {
    case 'labels':
    case 'assignees':
    case 'reviewers': {
      const p = fields(value, ['type', 'add', 'remove'], 'change')
      const add = names(p.add, NAME_RULES[type], 'change.add')
      const remove = names(p.remove, NAME_RULES[type], 'change.remove')
      if (add.length + remove.length === 0) throw new Error('change names nothing to add or remove')
      return { type, add, remove }
    }
    case 'text': {
      const p = fields(value, ['type', 'title', 'body'], 'change')
      const title = edit(p.title, 'change.title', MAX_TITLE)
      const body = edit(p.body, 'change.body', MAX_DESCRIPTION)
      if (title && !title.to.trim()) throw new Error('The title is empty')
      if (!title && !body) throw new Error('change names no text')
      return { type, ...(title ? { title } : {}), ...(body ? { body } : {}) }
    }
    case 'state': {
      const p = fields(value, ['type', 'open', 'reason'], 'change')
      const open = flag(p.open, 'change.open')
      if (p.reason === undefined) return { type, open }
      if (open || kind !== 'issue') throw new Error('Only closing an issue has a reason')
      return { type, open, reason: oneOf(p.reason, ['completed', 'not_planned'], 'change.reason') }
    }
    case 'draft':
      return { type, draft: flag(fields(value, ['type', 'draft'], 'change').draft, 'change.draft') }
    case 'update-branch':
      return { type, method: oneOf(fields(value, ['type', 'method'], 'change').method, ['merge', 'rebase'], 'change.method') }
    case 'rerun': {
      const p = fields(value, ['type', 'what', 'ids'], 'change')
      return { type, what: oneOf(p.what, ['job', 'failed-jobs'], 'change.what'), ids: hostIds(p.ids) }
    }
    case 'approve-runs':
      return { type, ids: hostIds(fields(value, ['type', 'ids'], 'change').ids) }
    default:
      throw new Error('change.type is not known')
  }
}
