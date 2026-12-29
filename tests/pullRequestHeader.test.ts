import { describe, expect, it } from 'vitest'
import { reviewersOf } from '../src/renderer/components/pullRequestHeaderLogic'
import { mergeStrip } from '../src/renderer/components/pullRequestWaits'
import type { PullRequestDetail, PullRequestReview } from '../src/shared/pullRequests'

const review = (author: string, state: PullRequestReview['state'], patch: Partial<PullRequestReview> = {}): PullRequestReview => ({
  id: `${author}-${state}`, author, authorAssociation: 'MEMBER', state, body: '', bodyTruncated: false, submittedAt: '2026-10-26T09:00:00Z', outdated: false, edited: false, url: '', ...patch
})
const checks = (counts: Partial<PullRequestDetail['checkCounts']>) => ({ passed: 0, failed: 0, pending: 0, waiting: 0, total: 0, ...counts })
const open = (patch: Partial<PullRequestDetail>) => ({
  state: 'open', isDraft: false, author: 'ada', baseRefName: 'main', mergeState: 'clean', reviewDecision: null, reviews: [], reviewRequests: [], checkCounts: checks({}), ...patch
}) as PullRequestDetail

describe('whether a pull request can merge, and why not', () => {
  it.each<[string, Partial<PullRequestDetail>, string, 'ready' | 'update-branch' | null]>([
    ['nothing in the way', {}, 'Ready to merge', null],
    ['approved', { reviews: [review('mira', 'approved'), review('jonas', 'approved'), review('sam', 'commented')] }, 'Ready to merge, 2 approvals', null],
    ['a failed check and a request for changes', { mergeState: 'blocked', checkCounts: checks({ failed: 1 }), reviewDecision: 'changes_requested', reviews: [review('mira', 'changes_requested')] }, 'Can’t merge yet: 1 check failed, and mira asked for changes', null],
    ['changes asked by someone the repository does not count', { reviews: [review('mira', 'changes_requested')] }, 'Ready to merge', null],
    ['no review yet', { mergeState: 'blocked', reviewDecision: 'review_required' }, 'Can’t merge yet: it needs an approving review', null],
    ['a rule GitHub does not name', { mergeState: 'blocked' }, 'Can’t merge yet: the rules of main aren’t met', null],
    ['checks that run', { mergeState: 'blocked', checkCounts: checks({ pending: 2 }) }, '2 checks still running', null],
    ['conflicts, which no check matters for', { mergeState: 'conflicting', checkCounts: checks({ failed: 1 }) }, 'Conflicts with main', null],
    ['behind', { mergeState: 'behind' }, 'Behind main', 'update-branch'],
    ['a draft', { mergeState: 'draft', isDraft: true }, 'Draft', 'ready'],
    ['not known yet', { mergeState: 'unknown' }, 'GitHub is working out whether it can merge', null]
  ])('%s', (_name, patch, text, action) => {
    const strip = mergeStrip(open(patch))!
    expect([strip.lead, strip.text].filter(Boolean).join(' ')).toBe(text)
    expect(strip.action).toBe(action)
  })

  it.each<[string, Partial<PullRequestDetail>, number | null, string, string | undefined]>([
    ['that has to be updated', { mergeState: 'behind' }, 12, '12 commits behind main', undefined],
    ['that has to be updated and has a failed check', { mergeState: 'behind', checkCounts: checks({ failed: 1 }) }, 1, '1 commit behind main, and 1 check failed', undefined],
    ['with conflicts', { mergeState: 'conflicting' }, 1254, 'Conflicts with main, 1,254 commits behind', undefined],
    ['that can merge as it is', {}, 15, 'Ready to merge', '15 commits behind main'],
    ['with everything of its base', {}, 0, 'Ready to merge', undefined],
    ['whose count GitHub did not give', { mergeState: 'behind' }, null, 'Behind main', undefined],
    ['that was just updated', { mergeState: 'unknown' }, 12, 'GitHub is working out whether it can merge', undefined]
  ])('says how far a branch is behind: one %s', (_name, patch, behind, text, note) => {
    const strip = mergeStrip(open({ ...patch, activity: { behind } as PullRequestDetail['activity'] }))!
    expect([strip.text, strip.note]).toEqual([text, note])
  })

  it('says nothing of one that is not open', () => {
    expect(mergeStrip(open({ state: 'merged' }))).toBeNull()
  })
})

it('names each reviewer once with where they stand: asked again, on an older commit, only asked, and not the author', () => {
  const stand = reviewersOf(open({
    reviews: [review('ada', 'commented'), review('mira', 'changes_requested'), review('jonas', 'approved', { outdated: true })],
    reviewRequests: ['Mira', 'acme/core']
  })).map(({ name, mark, asked, outdated }) => ({ name, mark, asked, outdated }))
  expect(stand).toEqual([
    { name: 'mira', mark: 'waiting', asked: true, outdated: false },
    { name: 'jonas', mark: 'approved', asked: false, outdated: true },
    { name: 'acme/core', mark: 'waiting', asked: true, outdated: false }
  ])
})
