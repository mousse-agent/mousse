import type { IssueDetail, IssueLabel } from './issues'
import type { PullRequestDetail, ViewedPullRequest } from './pullRequests'

/**
 * What a person changes on an open pull request or issue from its page. The host numbers both together and keeps their
 * labels, people, text and state the same way, so one call serves both.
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

/** What a change made different, as the host answered. */
export type PullRequestChanged = Partial<
  Pick<PullRequestDetail, 'title' | 'body' | 'isDraft' | 'reviewRequests'> & Pick<IssueDetail, 'state' | 'stateReason' | 'labels' | 'assignees'>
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

/** Checks a change a client sent, for a pull request or an issue; throws with what is wrong. */
export function parsePullRequestChange(value: unknown, kind: 'pull' | 'issue'): PullRequestChange {
  const type = value && typeof value === 'object' ? (value as { type?: unknown }).type : undefined
  if (kind === 'issue' && (type === 'reviewers' || type === 'draft' || type === 'update-branch')) throw new Error(`An issue has no ${type}`)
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
    default:
      throw new Error('change.type is not known')
  }
}
