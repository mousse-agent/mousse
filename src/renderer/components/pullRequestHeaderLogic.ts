import type { IssueDetail, IssueLabel } from '../../shared/issues'
import type { PullRequestChange, PullRequestChanged } from '../../shared/pullRequestChanges'
import { remarkNodeId, type PageActivity, type Reaction, type ReactionCount } from '../../shared/pullRequestRemarks'
import type { PullRequestCheck, PullRequestDetail } from '../../shared/pullRequests'
import { summarizeReviewers } from './pullRequestPanelLogic'

/** Pure helpers for the head of a pull request's or issue's page. No React or store imports, so tests can load it. */

export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** A number as the page writes it: 1,297. */
export const countText = (count: number): string => count.toLocaleString('en-US')

export interface Reviewer {
  name: string
  mark: 'approved' | 'changes' | 'waiting' | null
  /** Asked to review, and has not since. */
  asked: boolean
  /** The verdict is about an older commit than the newest. */
  outdated: boolean
  /** Where they stand, after their name: "approved, before the newest commit". */
  words: string
}

const VERDICTS = {
  approved: { mark: 'approved', words: 'approved' },
  changes_requested: { mark: 'changes', words: 'asked for changes' },
  commented: { mark: null, words: 'commented' },
  dismissed: { mark: null, words: 'review dismissed' },
  pending: { mark: null, words: 'has not sent the review' }
} as const

/** Everyone who reviewed, who stands in the way first, then those who are only asked. Asked again, a reviewer is waited for. */
export function reviewersOf(detail: Pick<PullRequestDetail, 'author' | 'reviews' | 'reviewRequests'>): Reviewer[] {
  const asked = detail.reviewRequests ?? []
  const reviewed = summarizeReviewers(detail.reviews).filter(({ author }) => !sameName(author, detail.author)).map((summary): Reviewer => {
    if (asked.some((name) => sameName(name, summary.author))) return { name: summary.author, mark: 'waiting', asked: true, outdated: false, words: 'asked to review again' }
    const { mark, words } = VERDICTS[summary.verdict]
    const outdated = mark !== null && summary.decidedBy.outdated
    return { name: summary.author, mark, asked: false, outdated, words: outdated ? `${words}, before the newest commit` : words }
  })
  const waiting = asked
    .filter((name) => !reviewed.some((reviewer) => sameName(reviewer.name, name)))
    .map((name): Reviewer => ({ name, mark: 'waiting', asked: true, outdated: false, words: 'asked to review' }))
  return [...reviewed, ...waiting]
}

const without = (names: readonly string[], removed: readonly string[]): string[] => names.filter((name) => !removed.some((other) => sameName(name, other)))
const withNames = (names: readonly string[], change: { add: readonly string[]; remove: readonly string[] }): string[] =>
  [...without(names, [...change.remove, ...change.add]), ...change.add]

/** The page as it will be once GitHub took the change; `labels` are the ones the change may add, with their colours. */
export function withPullRequestChange<T extends PullRequestDetail | IssueDetail>(page: T, change: PullRequestChange, labels: readonly IssueLabel[] = []): T {
  switch (change.type) {
    case 'labels': {
      const has = (name: string) => page.labels.some((label) => sameName(label.name, name))
      const added = change.add.filter((name) => !has(name)).map((name) => labels.find((label) => sameName(label.name, name)) ?? { name, color: '', description: '' })
      return { ...page, labels: [...page.labels.filter((label) => !change.remove.some((name) => sameName(name, label.name))), ...added] }
    }
    case 'assignees':
      return { ...page, assignees: withNames(page.assignees, change) }
    case 'reviewers':
      return 'reviewRequests' in page ? { ...page, reviewRequests: withNames(page.reviewRequests ?? [], change) } : page
    case 'draft':
      // Whether it would merge is worked out anew.
      return { ...page, isDraft: change.draft, mergeState: change.draft ? 'draft' : 'unknown' }
    case 'state':
      return { ...page, state: change.open ? 'open' : 'closed', ...('stateReason' in page ? { stateReason: change.open ? 'reopened' : change.reason ?? 'completed' } : {}) }
    case 'update-branch':
      return { ...page, mergeState: 'unknown' }
    case 'rerun': {
      if (!('checkRuns' in page)) return page
      const again = (check: PullRequestCheck) => check.state === 'failing' && change.ids.includes((change.what === 'job' ? check.job : check.run) ?? '')
      const begun = page.checkRuns.filter(again).length
      const failed = page.checkCounts.failed - begun
      return begun === 0 ? page : {
        ...page,
        checkRuns: page.checkRuns.map((check) => (again(check) ? { ...check, state: 'pending' } : check)),
        checkCounts: { ...page.checkCounts, failed, pending: page.checkCounts.pending + begun },
        checks: failed > 0 ? 'failing' : 'pending'
      }
    }
    case 'approve-runs':
      return withActivity(page, ({ waitingRuns }) => ({ waitingRuns: waitingRuns.filter(({ id }) => !change.ids.includes(id)) }))
    case 'edit': {
      const edited = <R extends { id: string; nodeId?: string; body: string }>(remarks: readonly R[]) =>
        remarks.map((remark) => (remarkNodeId(remark) === change.remark ? { ...remark, body: change.to, bodyTruncated: false, edited: true } : remark))
      return { ...page, comments: edited(page.comments), ...('reviews' in page ? { reviews: edited(page.reviews) } : {}) }
    }
    case 'delete':
      return { ...page, comments: page.comments.filter((comment) => remarkNodeId(comment) !== change.remark) }
    case 'react': {
      const remark = [...page.comments, ...('reviews' in page ? page.reviews : [])].find((other) => remarkNodeId(other) === change.remark)
      return remark ? withActivity(page, (activity) => ({ reactions: { ...activity.reactions, [remark.id]: withReaction(activity.reactions[remark.id] ?? [], change.content, change.on) } })) : page
    }
    case 'resolve':
      return withActivity(page, ({ threads, viewer }) => ({
        threads: Object.fromEntries(Object.entries(threads).map(([first, thread]) =>
          [first, thread.id === change.thread ? { ...thread, resolved: change.resolved, resolvedBy: change.resolved ? viewer : null } : thread]))
      }))
    default:
      // Words on their way to the host show once it has them.
      return page
  }
}

function withActivity<T extends PullRequestDetail | IssueDetail>(page: T, change: (activity: PageActivity) => Partial<PageActivity>): T {
  return page.activity ? { ...page, activity: { ...page.activity, ...change(page.activity) } } : page
}

function withReaction(counts: readonly ReactionCount[], content: Reaction, on: boolean): ReactionCount[] {
  const held = counts.find((other) => other.content === content)
  if (on === (held?.mine ?? false)) return [...counts]
  if (!held) return [...counts, { content, count: 1, mine: true }]
  return counts.flatMap((other) => (other !== held ? other : on || held.count > 1 ? { content, count: held.count + (on ? 1 : -1), mine: on } : []))
}

/** The page once the host took the change and answered with `changed`. */
export function withPullRequestAnswer<T extends PullRequestDetail | IssueDetail>(page: T, change: PullRequestChange, { added, ...changed }: PullRequestChanged): T {
  const next = { ...withPullRequestChange(page, change), ...changed }
  return !added || next.comments.some(({ id }) => id === added.id) ? next : { ...next, comments: [...next.comments, added] }
}

/** Changes waiting to be sent, as one: what was asked last about a name counts. */
export function joinNameChanges(changes: ReadonlyArray<{ add: readonly string[]; remove: readonly string[] }>): { add: string[]; remove: string[] } {
  const wanted = new Map<string, boolean>()
  for (const { add, remove } of changes) {
    for (const name of add) wanted.set(name, true)
    for (const name of remove) wanted.set(name, false)
  }
  const named = (on: boolean) => [...wanted].filter(([, value]) => value === on).map(([name]) => name)
  return { add: named(true), remove: named(false) }
}
