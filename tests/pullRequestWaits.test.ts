import { describe, expect, it } from 'vitest'
import { groupPulls, listedWait, mergeStrip } from '../src/renderer/components/pullRequestWaits'
import type { PullRequestDetail } from '../src/shared/pullRequests'
import type { ListedPullRequest } from '../src/shared/repositoryLists'

const NONE = { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 }
const checks = (counts: Partial<typeof NONE>) => ({ ...NONE, ...counts, total: Object.entries(counts).reduce((all, [name, count]) => (name === 'waiting' ? all : all + count), 0) })
let last = 0
const row = (patch: Partial<ListedPullRequest> = {}): ListedPullRequest => ({
  kind: 'pull', number: ++last, title: `Change ${last}`, url: `https://github.com/acme/app/pull/${last}`, author: 'ada', labels: [], state: 'open', isDraft: false,
  headRefName: 'change', updatedAt: '2026-12-20T10:00:00Z', mergedAt: null, reviewDecision: null, mergeState: 'clean', checkCounts: checks({ passed: 3 }), ...patch
})

const CASES: ReadonlyArray<readonly [string, Partial<ListedPullRequest>, yours: readonly ['you' | 'others', string], theirs: string]> = [
  ['nothing in the way', {}, ['you', 'Ready to merge'], 'Ready to merge'],
  ['a failed check', { mergeState: 'blocked', checkCounts: checks({ failed: 1, passed: 2 }) }, ['you', '1 check failed'], '1 check failed'],
  ['two failed checks while others run', { mergeState: 'blocked', checkCounts: checks({ failed: 2, pending: 4 }) }, ['you', '2 checks failed'], '2 checks failed'],
  ['conflicts, before a failed check', { mergeState: 'conflicting', checkCounts: checks({ failed: 1 }) }, ['you', 'Conflicts'], 'Conflicts'],
  ['changes requested', { mergeState: 'blocked', reviewDecision: 'changes_requested' }, ['you', 'Changes asked'], 'Changes asked'],
  ['changes requested while checks run', { mergeState: 'blocked', reviewDecision: 'changes_requested', checkCounts: checks({ pending: 1 }) }, ['you', 'Changes asked'], 'Changes asked'],
  ['a branch behind its base', { mergeState: 'behind' }, ['you', 'Behind its base'], 'Behind its base'],
  ['checks running', { mergeState: 'blocked', checkCounts: checks({ pending: 2, passed: 1 }) }, ['others', '2 checks running'], '2 checks running'],
  ['checks running that also need a review', { mergeState: 'blocked', reviewDecision: 'review_required', checkCounts: checks({ pending: 1 }) }, ['others', '1 check running'], '1 check running'],
  ['checks that need approval to run', { mergeState: 'blocked', checkCounts: checks({ pending: 1, waiting: 1 }) }, ['others', '1 check needs approval'], '1 check needs approval'],
  ['waiting for review', { mergeState: 'blocked', reviewDecision: 'review_required' }, ['others', 'Waiting for review'], 'Waiting for review'],
  ['rules of the base', { mergeState: 'blocked' }, ['you', 'Rules not met'], 'Rules not met'],
  ['GitHub still working it out', { mergeState: 'unknown' }, ['you', 'Checks passed'], 'Checks passed'],
  ['a draft', { isDraft: true, mergeState: 'blocked' }, ['you', 'Draft'], 'Draft'],
  ['a draft with a failed check', { isDraft: true, mergeState: 'blocked', checkCounts: checks({ failed: 1 }) }, ['you', '1 check failed'], '1 check failed'],
  ['a draft whose checks run', { isDraft: true, mergeState: 'blocked', checkCounts: checks({ pending: 1 }) }, ['you', 'Draft'], 'Draft']
]

describe('what a pull request of the lists waits on', () => {
  it.each(CASES)('%s', (_name, facts, [on, text], theirs) => {
    expect(listedWait(row(facts), 'yours')).toMatchObject({ on, text })
    // Nobody else's waits on the person, whatever is wrong with it, but one their review is asked on always does.
    expect(listedWait(row(facts), null)).toMatchObject({ on: 'others', text: theirs })
    expect(listedWait(row(facts), 'asked')).toMatchObject(facts.isDraft ? { on: 'others' } : { on: 'you', text: 'Review asked' })
  })

  it.each(CASES)('its page never says it can merge where the list says it cannot: %s', (_name, facts) => {
    const page = { ...row(facts), baseRefName: 'main', reviews: [], reviewRequests: [], comments: [] } as unknown as PullRequestDetail
    expect(mergeStrip(page)?.tone === 'ready').toBe(listedWait(row(facts), 'yours').text === 'Ready to merge')
  })
})

it('groups every row once: reviews asked, then the person\'s own with drafts last, then the others in the host\'s order', () => {
  const asked = [row(), row({ isDraft: true })]
  const yours = [row({ isDraft: true }), row(), row({ mergeState: 'blocked', checkCounts: checks({ pending: 1 }) }), row({ mergeState: 'conflicting' })]
  const open = [row({ isDraft: true }), row({ mergeState: 'conflicting' }), row()]
  const { you, others } = groupPulls({ asked: { rows: asked }, yours: { rows: yours }, open: { rows: open } })
  expect(you.map((pull) => pull.row)).toEqual([asked[0], yours[1], yours[3], yours[0]])
  expect(others.map((pull) => pull.row)).toEqual([asked[1], yours[2], ...open])
})
