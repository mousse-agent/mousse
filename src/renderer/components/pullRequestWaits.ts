import type { PullRequestDetail } from '../../shared/pullRequests'
import type { ListedPullRequest, RepositoryListPart } from '../../shared/repositoryLists'
import { countText, reviewersOf } from './pullRequestHeaderLogic'
import type { PullRequestCheckRowTone } from './sideCard/gitSectionLogic'

/** What an open pull request waits for: the one rule of its page and of the lists. No React or store imports, so tests can load it. */

export type PullRequestWait = 'conflicts' | 'checks-failed' | 'changes' | 'behind' | 'checks-running' | 'checks-held' | 'review' | 'rules' | 'unstable' | 'unknown'

type MergeFacts = Pick<PullRequestDetail, 'mergeState' | 'checkCounts' | 'reviewDecision'>

/** Everything that keeps an open pull request from merging, what is in the way most first; none when it can merge. */
export function pullRequestWaits({ mergeState, checkCounts: { failed, pending, waiting }, reviewDecision }: MergeFacts): PullRequestWait[] {
  const waits: PullRequestWait[] = []
  if (mergeState === 'conflicting') waits.push('conflicts')
  if (failed > 0) waits.push('checks-failed')
  // Someone's changes hold it up only where the repository says so.
  if (reviewDecision === 'changes_requested') waits.push('changes')
  if (mergeState === 'behind') waits.push('behind')
  if (pending > 0) waits.push(waiting >= pending ? 'checks-held' : 'checks-running')
  if (reviewDecision === 'review_required') waits.push('review')
  if (waits.length > 0 || mergeState === 'clean') return waits
  return [mergeState === 'blocked' ? 'rules' : mergeState === 'unstable' ? 'unstable' : 'unknown']
}

/** Whether an open pull request can merge, in one line, with what would move it on. */
export interface MergeStrip {
  tone: 'ready' | 'blocked' | 'conflict' | 'waiting' | 'draft' | 'behind'
  /** Before `text`, where there is room. */
  lead?: string
  text: string
  /** After `text`, where there is room: how far the branch is behind, when nothing waits for that. */
  note?: string
  action: 'ready' | 'update-branch' | null
}

const plural = (count: number, one: string, many: string): string => `${countText(count)} ${count === 1 ? one : many}`

function sentence(parts: readonly string[]): string {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`
}

export function mergeStrip(detail: PullRequestDetail): MergeStrip | null {
  if (detail.state !== 'open') return null
  const base = detail.baseRefName || 'the base branch'
  const waits = pullRequestWaits(detail)
  const conflicting = waits[0] === 'conflicts'
  const commits = detail.activity?.behind ? `${plural(detail.activity.behind, 'commit', 'commits')} behind` : null
  if (conflicting) {
    const conflicts = `${detail.isDraft ? 'Draft, conflicts' : 'Conflicts'} with ${base}${commits ? `, ${commits}` : ''}`
    return { tone: 'conflict', text: conflicts, action: detail.isDraft ? 'ready' : null }
  }
  const strip = openStrip(detail, waits, base, commits)
  // While GitHub works it out, after an update too, the last count may be the one from before.
  return commits && strip.tone !== 'behind' && detail.mergeState !== 'unknown' ? { ...strip, note: `${commits} ${base}` } : strip
}

function openStrip(detail: PullRequestDetail, waits: readonly PullRequestWait[], base: string, commits: string | null): MergeStrip {
  if (detail.isDraft) return { tone: 'draft', text: 'Draft', action: 'ready' }
  const reviewers = reviewersOf(detail)
  const against = reviewers.filter(({ mark }) => mark === 'changes').map(({ name }) => name)
  const { failed, pending, waiting } = detail.checkCounts
  const reasons = waits.flatMap((wait) => {
    switch (wait) {
      case 'checks-failed': return `${plural(failed, 'check', 'checks')} failed`
      case 'changes': return against.length > 0 ? `${sentence(against)} asked for changes` : 'changes were asked for'
      case 'review': return 'it needs an approving review'
      default: return []
    }
  })
  if (waits.includes('behind')) {
    const behind = commits ? `${commits} ${base}` : `Behind ${base}`
    return { tone: 'behind', text: reasons.length > 0 ? `${behind}, and ${sentence(reasons)}` : behind, action: 'update-branch' }
  }
  if (reasons.length > 0) return { tone: 'blocked', lead: 'Can’t merge yet:', text: sentence(reasons), action: null }
  switch (waits[0]) {
    case 'checks-running': return { tone: 'waiting', text: `${plural(pending, 'check', 'checks')} still running`, action: null }
    case 'checks-held': return { tone: 'waiting', text: `${plural(waiting, 'check waits', 'checks wait')} for approval to run`, action: null }
    case 'rules': return { tone: 'blocked', lead: 'Can’t merge yet:', text: `the rules of ${base} aren’t met`, action: null }
    case 'unstable': return { tone: 'blocked', text: 'Some checks did not pass', action: null }
    case 'unknown': return { tone: 'waiting', text: 'GitHub is working out whether it can merge', action: null }
  }
  const approvals = reviewers.filter(({ mark }) => mark === 'approved').length
  return { tone: 'ready', text: approvals > 0 ? `Ready to merge, ${plural(approvals, 'approval', 'approvals')}` : 'Ready to merge', action: null }
}

/** A row's words at its end, and whether the pull request waits on the person who looks. */
export interface ListedWait {
  on: 'you' | 'others'
  /** Empty where nothing is known. */
  text: string
  tone: 'failing' | 'waiting' | 'ready' | 'quiet'
  /** The icon the checks have on the page, for words about them. */
  check?: PullRequestCheckRowTone
}

/** What only its author can move on, even while something else runs. */
const AUTHORS: ReadonlySet<PullRequestWait> = new Set(['conflicts', 'checks-failed', 'changes', 'behind', 'rules', 'unstable'])
/** Said of a draft too: they are to be put right before it is ready. */
const OF_DRAFTS: ReadonlySet<PullRequestWait> = new Set(['conflicts', 'checks-failed', 'changes'])

const checks = (count: number, what: string) => `${count} ${count === 1 ? 'check' : 'checks'} ${what}`

function waitWords(wait: PullRequestWait, { failed, pending, waiting, total }: MergeFacts['checkCounts']): Omit<ListedWait, 'on'> {
  switch (wait) {
    case 'conflicts': return { text: 'Conflicts', tone: 'failing' }
    case 'checks-failed': return { text: checks(failed, 'failed'), tone: 'failing', check: 'failing' }
    case 'changes': return { text: 'Changes asked', tone: 'failing' }
    case 'behind': return { text: 'Behind its base', tone: 'waiting' }
    case 'checks-running': return { text: checks(pending, 'running'), tone: 'quiet', check: 'pending' }
    case 'checks-held': return { text: `${checks(waiting, waiting === 1 ? 'needs' : 'need')} approval`, tone: 'waiting', check: 'waiting' }
    case 'review': return { text: 'Waiting for review', tone: 'quiet' }
    case 'rules': return { text: 'Rules not met', tone: 'waiting' }
    case 'unstable': return { text: 'Checks not passed', tone: 'waiting' }
    case 'unknown': return total > 0 ? { text: 'Checks passed', tone: 'quiet', check: 'passing' } : { text: '', tone: 'quiet' }
  }
}

const DRAFT = { text: 'Draft', tone: 'quiet' } as const

/**
 * Who an open pull request of a list waits on, and for what. On the person: their own that needs something done, and
 * one their review is asked on. Whether someone else's may merge is not read, so for them the checks speak.
 */
export function listedWait(row: Pick<ListedPullRequest, 'isDraft' | 'mergeState' | 'checkCounts' | 'reviewDecision'>, own: 'yours' | 'asked' | null): ListedWait {
  const waits = pullRequestWaits(row)
  const words = (wait: PullRequestWait) => waitWords(wait, row.checkCounts)
  const drafts = row.isDraft && waits.find((wait) => OF_DRAFTS.has(wait))
  if (own === 'asked' && !row.isDraft) return { on: 'you', text: 'Review asked', tone: 'waiting' }
  if (row.isDraft) return { on: own === 'yours' ? 'you' : 'others', ...(drafts ? words(drafts) : DRAFT) }
  const toDo = waits.find((wait) => AUTHORS.has(wait))
  if (own !== 'yours') return { on: 'others', ...(waits.length > 0 ? words(toDo ?? waits[0]!) : { text: 'Ready to merge', tone: 'ready' }) }
  if (toDo) return { on: 'you', ...words(toDo) }
  if (waits.length === 0) return { on: 'you', text: 'Ready to merge', tone: 'ready' }
  // GitHub works it out within seconds, and then it is mostly ready: it does not change groups for that.
  return { on: waits[0] === 'unknown' ? 'you' : 'others', ...words(waits[0]!) }
}

export interface ListedPull {
  row: ListedPullRequest
  wait: ListedWait
}

/** The open pull requests in their two groups. The person's own come first in each, drafts after them, so more rows of others go under what is there. */
export function groupPulls(parts: Partial<Record<RepositoryListPart, { rows: readonly ListedPullRequest[] }>>): Record<ListedWait['on'], ListedPull[]> {
  const groups: Record<ListedWait['on'], ListedPull[]> = { you: [], others: [] }
  for (const part of ['asked', 'yours', 'open'] as const) {
    const own = part === 'open' ? null : part
    const rows = (parts[part]?.rows ?? []).map((row): ListedPull => ({ row, wait: listedWait(row, own) }))
    for (const pull of own ? [...rows.filter(({ row }) => !row.isDraft), ...rows.filter(({ row }) => row.isDraft)] : rows) groups[pull.wait.on].push(pull)
  }
  return groups
}
