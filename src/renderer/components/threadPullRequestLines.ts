import type { PullRequestDetail, PullRequestIdentity, ThreadPullRequestSummary } from '../../shared/pullRequests'
import { pullRequestReviewState } from './sideCard/gitSectionLogic'

export type PullRequestLineState = 'open' | 'draft' | 'merged' | 'closed'
export type PullRequestLineTone = 'passing' | 'failing' | 'pending'

/** One pull request in the pop-up of a thread row's count: what the thread saved, with the host's latest read when there is one. */
export interface PullRequestLine {
  key: string
  number: number
  url: string
  title: string
  /** Null when neither the thread nor the host has said yet. */
  state: PullRequestLineState | null
  /** Where its checks stand: only for an open pull request that has checks. */
  checks: { tone: PullRequestLineTone; label: string } | null
  /** Where it stands with its reviewers: only for an open pull request the host gave a decision on. */
  review: { tone: PullRequestLineTone; label: string } | null
  /** When it last changed, merged or closed, by the host's clock; null until its detail was read. */
  changedAt: string | null
}

export interface PullRequestGroup {
  /** `owner/repo`, named only when the thread's pull requests span several repositories. */
  repository: string | null
  lines: PullRequestLine[]
}

const STATE_LABELS: Record<PullRequestLineState, string> = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' }

export function pullRequestStateLabel(state: PullRequestLineState | null): string | null {
  return state ? STATE_LABELS[state] : null
}

/** The repository a saved pull request belongs to, read from its link; null for a link that is not a web address. */
export function pullRequestIdentityOf(entry: Pick<ThreadPullRequestSummary, 'url' | 'nameWithOwner' | 'number'>): PullRequestIdentity | null {
  try {
    const url = new URL(entry.url)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return { host: url.host, nameWithOwner: entry.nameWithOwner, number: entry.number }
  } catch {
    return null
  }
}

/**
 * Whether the pop-up reads this pull request from the host: one the thread last saw open, or never saw at all. A merged
 * or closed one stays as saved; its checks and reviews no longer change anything.
 */
export function readsLive(entry: Pick<ThreadPullRequestSummary, 'state'>): boolean {
  return entry.state === undefined || entry.state === 'open'
}

function checksOf(counts: ThreadPullRequestSummary['checkCounts']): PullRequestLine['checks'] {
  if (!counts?.total) return null
  const { failed, pending, waiting } = counts
  if (failed) return { tone: 'failing', label: `${failed} failed` }
  if (pending) return { tone: 'pending', label: waiting >= pending ? 'Waiting for approval' : `${pending} running` }
  return { tone: 'passing', label: 'Checks passed' }
}

/** One line of the pop-up; `detail` is the host's read, absent until it arrives (the saved line shows meanwhile). */
export function pullRequestLine(entry: ThreadPullRequestSummary, detail: PullRequestDetail | null | undefined): PullRequestLine {
  const base = detail ?? null
  const rawState = base?.state ?? entry.state
  const isDraft = base ? base.isDraft : entry.isDraft === true
  const state: PullRequestLineState | null = rawState === 'open' && isDraft ? 'draft' : rawState ?? null
  const open = state === 'open' || state === 'draft'
  const review = base && open ? pullRequestReviewState(base, base.reviewDecision) : null
  return {
    key: entry.url,
    number: entry.number,
    url: entry.url,
    title: base?.title || entry.title || `Pull request #${entry.number}`,
    state,
    checks: open ? checksOf((base ?? entry).checkCounts) : null,
    // A draft says Draft once already; a review line that only repeats it is left out.
    review: review && review.tone !== 'neutral' ? { tone: review.tone, label: review.label } : null,
    changedAt: base ? base.mergedAt ?? base.closedAt ?? base.updatedAt ?? null : null
  }
}

/**
 * The pop-up's lines, newest first (a thread saves its pull requests oldest first), grouped by repository when they span
 * several.
 */
export function pullRequestGroups(entries: readonly ThreadPullRequestSummary[], detailOf: (entry: ThreadPullRequestSummary) => PullRequestDetail | null | undefined): PullRequestGroup[] {
  const newestFirst = [...entries].reverse()
  const repositories = new Set(newestFirst.map((entry) => entry.nameWithOwner.toLowerCase()))
  if (repositories.size <= 1) return [{ repository: null, lines: newestFirst.map((entry) => pullRequestLine(entry, detailOf(entry))) }]
  const groups = new Map<string, PullRequestGroup>()
  for (const entry of newestFirst) {
    const key = entry.nameWithOwner.toLowerCase()
    let group = groups.get(key)
    if (!group) groups.set(key, group = { repository: entry.nameWithOwner, lines: [] })
    group.lines.push(pullRequestLine(entry, detailOf(entry)))
  }
  return [...groups.values()]
}

/** The pop-up's header beside the count: `2 open · 1 merged`, states with none left out. */
export function pullRequestStateCounts(lines: readonly PullRequestLine[]): string {
  const order: PullRequestLineState[] = ['open', 'draft', 'merged', 'closed']
  return order
    .map((state) => ({ state, count: lines.filter((line) => line.state === state).length }))
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${count} ${STATE_LABELS[state].toLowerCase()}`)
    .join(' · ')
}
