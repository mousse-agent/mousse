import { parseRepositoryPage, type RepositoryIdentity } from '../../../shared/pullRequests'
import { REPOSITORY_LIST_PAGE, type ListedIssue, type ListedPullRequest, type ListedRow, type RepositoryListFilter, type RepositoryListKind, type RepositoryListPart, type RepositoryListRead, type RepositoryListState } from '../../../shared/repositoryLists'
import type { OpenPullRequest } from '../../lib/openPullRequests'
import { countText } from '../pullRequestHeaderLogic'
import { relativeTime } from '../pullRequestPanelLogic'
import { groupPulls, listedWait, type ListedWait } from '../pullRequestWaits'

/** Pure helpers of the lists. No React or store imports, so tests can load it. */

/** What a project's lists show: which one, the words searched for, and the filter. */
export interface ListView {
  kind: RepositoryListKind
  text: string
  state: RepositoryListState | null
  mine: boolean
  label: string | null
}

export const FIRST_VIEW: ListView = { kind: 'pulls', text: '', state: null, mine: false, label: null }

/** What was saved of a view; anything unknown in it is as at first. */
export function savedView(value: unknown): ListView {
  const { kind, state, mine, label } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return {
    ...FIRST_VIEW,
    ...(kind === 'issues' ? { kind } : {}),
    ...(state === 'open' || state === 'closed' || (state === 'merged' && kind !== 'issues') ? { state } : {}),
    mine: mine === true,
    label: typeof label === 'string' && label ? label : null
  }
}

/** The other list. Only pull requests are merged; a merged one is a closed one there. */
export const withKind = (view: ListView, kind: RepositoryListKind): ListView => ({ ...view, kind, state: kind === 'issues' && view.state === 'merged' ? 'closed' : view.state })

export const withoutFilter = (view: ListView): ListView => ({ ...view, state: null, mine: false, label: null })

/** What the host is asked for; null shows the groups. */
export function listFilter({ text, state, mine, label }: ListView): RepositoryListFilter | null {
  const typed = text.trim()
  if (!typed && !state && !mine && !label) return null
  return { ...(typed ? { text: typed } : {}), ...(state ? { state } : {}), ...(mine ? { mine } : {}), ...(label ? { label } : {}) }
}

const STATE_WORDS = { open: 'Open', closed: 'Closed', merged: 'Merged' } as const

/** The filter in words: "Open, by me, bug"; null without one. */
export function filterText({ state, mine, label }: ListView): string | null {
  const parts = [state && STATE_WORDS[state], mine && 'by me', label].filter(Boolean).join(', ')
  return parts ? parts.slice(0, 1).toUpperCase() + parts.slice(1) : null
}

/** The page of an address typed or pasted, on github.com or the repository's own host. */
export function linkedPage(text: string, repository: RepositoryIdentity | null): OpenPullRequest | null {
  const page = parseRepositoryPage(text)
  if (!page || (page.host !== 'github.com' && page.host !== repository?.host.toLowerCase())) return null
  const { kind, ...identity } = page
  return kind === 'issue' ? { ...identity, kind } : identity
}

/** The page a number leads to. Pull requests and issues share their numbers: one no list shows is opened as an issue, which finds out. */
export function numberedPage(text: string, repository: RepositoryIdentity | null, rows: readonly ListedRow[]): OpenPullRequest | null {
  const number = Number(/^\s*#?([1-9]\d{0,9})\s*$/.exec(text)?.[1])
  if (!number || !repository) return null
  const row = rows.find((other) => other.number === number)
  return (row && rowPage(row)) ?? { ...repository, number, kind: 'issue' }
}

export function rowPage(row: Pick<ListedRow, 'url' | 'title'>): OpenPullRequest | null {
  const page = parseRepositoryPage(row.url)
  if (!page) return null
  const { kind, ...identity } = page
  return { ...identity, ...(kind === 'issue' ? { kind } : {}), title: row.title }
}

export interface ShownRow {
  row: ListedRow
  /** What an open pull request waits for. */
  wait?: ListedWait
}

export interface ListGroup {
  key: string
  title: string
  /** "14", or "30+" while more of it may come. */
  count: string
  rows: ShownRow[]
  /** The part its next rows are read of, and how many come; null at its end. */
  more: { part: RepositoryListPart; count: number } | null
  /** Starts folded; its rows are read when it is opened. */
  folds?: boolean
}

function nextPage(read: RepositoryListRead, part: RepositoryListPart): ListGroup['more'] {
  const { total, rows, after } = read.parts[part] ?? { total: 0, rows: [], after: null }
  return after === null ? null : { part, count: Math.min(REPOSITORY_LIST_PAGE, Math.max(total - rows.length, 1)) }
}

const pullRows = (rows: readonly ListedRow[] | undefined) => (rows ?? []).filter((row): row is ListedPullRequest => row.kind === 'pull')

/** The groups of a list that was read, empty ones left out. */
export function listGroups(read: RepositoryListRead, kind: RepositoryListKind): ListGroup[] {
  const { parts } = read
  const recent = parts.recent ?? { total: 0, rows: [], after: null }
  const ended: ListGroup = {
    key: 'recent', title: kind === 'pulls' ? 'Merged this week' : 'Closed this week', count: countText(recent.total), rows: recent.rows.map((row) => ({ row })), more: nextPage(read, 'recent'), folds: true
  }
  if (kind === 'issues') {
    const group = (part: 'yours' | 'open', title: string): ListGroup => ({
      key: part, title, count: countText(parts[part]?.total ?? 0), rows: (parts[part]?.rows ?? []).map((row) => ({ row })), more: nextPage(read, part)
    })
    return [group('yours', 'Assigned to you'), group('open', 'Open'), ended].filter(({ count }) => count !== '0')
  }
  const { you, others } = groupPulls({ yours: { rows: pullRows(parts.yours?.rows) }, asked: { rows: pullRows(parts.asked?.rows) }, open: { rows: pullRows(parts.open?.rows) } })
  const moreOfYours = nextPage(read, 'asked') ?? nextPage(read, 'yours')
  const own = others.length - (parts.open?.rows.length ?? 0)
  return [
    { key: 'you', title: 'Waiting on you', count: `${countText(you.length)}${moreOfYours ? '+' : ''}`, rows: you, more: moreOfYours },
    { key: 'others', title: 'Waiting on others', count: countText(own + (parts.open?.total ?? 0)), rows: others, more: nextPage(read, 'open') },
    ended
  ].filter(({ count }) => count !== '0')
}

/** What a search or filter found, in one group. */
export function foundGroup(read: RepositoryListRead): ListGroup {
  const { total, rows } = read.parts.found ?? { total: 0, rows: [] }
  const shown = rows.map((row): ShownRow => (row.kind === 'pull' && row.state === 'open'
    ? { row, wait: listedWait(row, row.author.toLowerCase() === read.viewer.toLowerCase() ? 'yours' : null) }
    : { row }))
  return { key: 'found', title: `${countText(total)} found`, count: '', rows: shown, more: nextPage(read, 'found') }
}

export const ago = (time: string | null, now: number): string => {
  const age = relativeTime(time ?? '', now)
  return age === 'now' ? 'just now' : age && `${age} ago`
}

const ISSUE_ENDS = { completed: 'completed', not_planned: 'not planned', duplicate: 'duplicate' } as const

function issueDetails({ state, stateReason, createdAt, closedAt, pullRequests }: ListedIssue, now: number): string[] {
  const linked = pullRequests.map(({ number }) => `#${number}`).join(', ')
  return [
    state === 'open' ? `opened ${ago(createdAt, now)}` : `${stateReason && stateReason !== 'reopened' ? ISSUE_ENDS[stateReason] : 'closed'} ${ago(closedAt, now)}`,
    ...(linked ? [`linked ${linked}`] : [])
  ]
}

/** The quiet line under a row's title, what matters most first: what does not fit is left out whole. */
export function rowDetails(row: ListedRow, now: number): string[] {
  if (row.kind === 'issue') return issueDetails(row, now)
  return [row.state === 'merged' ? `merged ${ago(row.mergedAt, now)}` : ago(row.updatedAt, now), row.headRefName].filter(Boolean)
}
