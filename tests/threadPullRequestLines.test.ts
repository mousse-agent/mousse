import { describe, expect, it } from 'vitest'
import type { PullRequestDetail, ThreadPullRequestSummary } from '../src/shared/pullRequests'
import { pullRequestGroups, pullRequestIdentityOf, pullRequestLine, pullRequestStateCounts, readsLive } from '../src/renderer/components/threadPullRequestLines'

const summary = (number: number, extra: Partial<ThreadPullRequestSummary> = {}): ThreadPullRequestSummary => ({
  number,
  url: `https://github.com/acme/app/pull/${number}`,
  nameWithOwner: 'acme/app',
  title: `Change ${number}`,
  state: 'open',
  ...extra
})

const detail = (number: number, extra: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  number,
  title: `Change ${number} (host)`,
  url: `https://github.com/acme/app/pull/${number}`,
  state: 'open',
  isDraft: false,
  checks: 'passing',
  checkCounts: { passed: 3, failed: 0, pending: 0, waiting: 0, total: 3 },
  reviewDecision: null,
  updatedAt: '2026-12-04T10:00:00Z',
  mergedAt: null,
  closedAt: null,
  ...extra
} as PullRequestDetail)

describe('pull request pop-up lines', () => {
  it('shows the saved line until the host is read', () => {
    const line = pullRequestLine(summary(7), null)
    expect(line).toMatchObject({ title: 'Change 7', state: 'open', checks: null, review: null, changedAt: null })
  })

  it('shows failing checks before running ones, and the review the host decided', () => {
    const line = pullRequestLine(summary(7), detail(7, {
      checkCounts: { passed: 10, failed: 2, pending: 1, waiting: 0, total: 13 },
      reviewDecision: 'changes_requested'
    }))
    expect(line.title).toBe('Change 7 (host)')
    expect(line.checks).toEqual({ tone: 'failing', label: '2 failed' })
    expect(line.review).toEqual({ tone: 'failing', label: 'Changes requested' })
    expect(line.changedAt).toBe('2026-12-04T10:00:00Z')
  })

  it('says running while checks run, passed when all pass, and nothing with no checks', () => {
    expect(pullRequestLine(summary(1), detail(1, { checkCounts: { passed: 1, failed: 0, pending: 2, waiting: 0, total: 3 } })).checks)
      .toEqual({ tone: 'pending', label: '2 running' })
    expect(pullRequestLine(summary(1), detail(1)).checks).toEqual({ tone: 'passing', label: 'Checks passed' })
    expect(pullRequestLine(summary(1), detail(1, { checkCounts: { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 } })).checks).toBeNull()
  })

  it('takes the host state over the saved one, and a merged pull request shows no checks or review', () => {
    const line = pullRequestLine(summary(3), detail(3, { state: 'merged', mergedAt: '2026-12-03T09:00:00Z', reviewDecision: 'approved' }))
    expect(line).toMatchObject({ state: 'merged', checks: null, review: null, changedAt: '2026-12-03T09:00:00Z' })
  })

  it('calls an open draft Draft once, without a review line that repeats it', () => {
    expect(pullRequestLine(summary(4, { isDraft: true }), null).state).toBe('draft')
    const line = pullRequestLine(summary(4), detail(4, { isDraft: true }))
    expect(line.state).toBe('draft')
    expect(line.review).toBeNull()
  })

  it('reads from the host only pull requests last seen open, or never seen', () => {
    expect(readsLive({ state: 'open' })).toBe(true)
    expect(readsLive({})).toBe(true)
    expect(readsLive({ state: 'merged' })).toBe(false)
    expect(readsLive({ state: 'closed' })).toBe(false)
  })

  it('reads the host from the link, and refuses a link that is not a web address', () => {
    expect(pullRequestIdentityOf(summary(5, { url: 'https://github.example.com/acme/app/pull/5' })))
      .toEqual({ host: 'github.example.com', nameWithOwner: 'acme/app', number: 5 })
    expect(pullRequestIdentityOf(summary(5, { url: 'not a url' }))).toBeNull()
    expect(pullRequestIdentityOf(summary(5, { url: 'file:///x' }))).toBeNull()
  })

  it('lists newest first, grouped by repository only when they span several', () => {
    const one = pullRequestGroups([summary(1), summary(2)], () => null)
    expect(one).toHaveLength(1)
    expect(one[0].repository).toBeNull()
    expect(one[0].lines.map((line) => line.number)).toEqual([2, 1])

    const other = summary(9, { nameWithOwner: 'acme/bots', url: 'https://github.com/acme/bots/pull/9' })
    const two = pullRequestGroups([summary(1), other, summary(2)], () => null)
    expect(two.map((group) => group.repository)).toEqual(['acme/app', 'acme/bots'])
    expect(two[0].lines.map((line) => line.number)).toEqual([2, 1])
  })

  it('counts states for the header, leaving out the ones with none', () => {
    const lines = [summary(1), summary(2, { state: 'merged' }), summary(3), summary(4, { isDraft: true })].map((entry) => pullRequestLine(entry, null))
    expect(pullRequestStateCounts(lines)).toBe('2 open · 1 draft · 1 merged')
  })
})
