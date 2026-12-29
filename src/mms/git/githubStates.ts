import type { IssueStateReason } from '../../shared/issues'
import type { GitPullRequestInfo, PullRequestCheck, PullRequestCheckState, PullRequestMergeState, PullRequestReviewDecision } from '../../shared/pullRequests'

/** GitHub's words for where checks, reviews, merges and issues stand, in the ones the app uses. */

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE'])
const FAILED_STATES = new Set(['FAILURE', 'ERROR'])
const PENDING_STATES = new Set(['PENDING', 'EXPECTED'])
/** A workflow run held until a maintainer approves it; it has not run and has not failed. */
const WAITING_CONCLUSION = 'ACTION_REQUIRED'

export interface PullRequestCheckSummary {
  checks: PullRequestCheckState
  checkCounts: GitPullRequestInfo['checkCounts']
}

export function upper(value: unknown): string {
  return typeof value === 'string' ? value.toUpperCase() : ''
}

/** Maps gh's statusCheckRollup (CheckRun and StatusContext items) to one summary. */
export function summarizeCheckRollup(rollup: unknown): PullRequestCheckSummary {
  const counts = { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 }
  for (const item of Array.isArray(rollup) ? rollup : []) {
    if (!item || typeof item !== 'object') continue
    const { status, conclusion, state } = item as Record<string, unknown>
    counts.total++
    if (FAILED_CONCLUSIONS.has(upper(conclusion)) || FAILED_STATES.has(upper(state))) counts.failed++
    else if (upper(conclusion) === WAITING_CONCLUSION) {
      counts.waiting++
      counts.pending++
    } else if ((upper(status) && upper(status) !== 'COMPLETED') || PENDING_STATES.has(upper(state))) counts.pending++
    else counts.passed++
  }
  const checks: PullRequestCheckState = counts.failed > 0
    ? 'failing'
    : counts.pending > 0
      ? 'pending'
      : counts.total > 0
        ? 'passing'
        : 'none'
  return { checks, checkCounts: counts }
}

/** The state one check shows. Skipped and neutral runs are neither passing nor failing, so they are named apart. */
export function checkItemState(item: Record<string, unknown>): PullRequestCheck['state'] {
  const conclusion = upper(item.conclusion)
  const status = upper(item.status)
  const state = upper(item.state)
  if (FAILED_CONCLUSIONS.has(conclusion) || FAILED_STATES.has(state)) return 'failing'
  if (conclusion === WAITING_CONCLUSION) return 'waiting'
  if ((status && status !== 'COMPLETED') || PENDING_STATES.has(state)) return 'pending'
  if (conclusion === 'SKIPPED' || conclusion === 'NEUTRAL') return 'skipped'
  return 'passing'
}

/** The host's review decision; an empty one (no review required, none given) is null. */
export function parseReviewDecision(value: unknown): PullRequestReviewDecision | null {
  const decision = upper(value)
  if (decision === 'APPROVED') return 'approved'
  if (decision === 'CHANGES_REQUESTED') return 'changes_requested'
  if (decision === 'REVIEW_REQUIRED') return 'review_required'
  return null
}

const MERGE_STATES: Record<string, PullRequestMergeState> = {
  CLEAN: 'clean',
  // Hooks run after the merge; the merge itself is clean.
  HAS_HOOKS: 'clean',
  UNSTABLE: 'unstable',
  BLOCKED: 'blocked',
  BEHIND: 'behind',
  DIRTY: 'conflicting',
  DRAFT: 'draft'
}

/** GitHub's `mergeable` and `mergeStateStatus` as one state; a conflict wins over whatever else is said. */
export function parseMergeState(mergeable: unknown, mergeStateStatus: unknown): PullRequestMergeState {
  if (upper(mergeable) === 'CONFLICTING') return 'conflicting'
  return MERGE_STATES[upper(mergeStateStatus)] ?? 'unknown'
}

export const ISSUE_REASONS: Record<string, IssueStateReason> = { COMPLETED: 'completed', NOT_PLANNED: 'not_planned', DUPLICATE: 'duplicate', REOPENED: 'reopened' }
