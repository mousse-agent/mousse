/**
 * What a sidebar row shows beside its title, kept in the thread's own metadata at write time so the list never opens a
 * thread's database: the latest reply as one clipped line (written when a turn ends), and the pull requests the thread
 * was linked to (`threadPullRequestsOf`).
 */
import { describe, expect, it } from 'vitest'
import { threadPullRequestsOf, type ThreadPullRequestLink } from '../src/shared/pullRequests'

describe('the pull requests a row counts', () => {
  const link = (number: number): ThreadPullRequestLink => ({
    number, url: `https://github.com/acme/app/pull/${number}`, host: 'github.com', nameWithOwner: 'acme/app',
    headRefName: 'f', baseRefName: 'main', headRepository: 'acme/app', isCrossRepository: false, linkedAt: '2026-11-01T00:00:00.000Z'
  })
  const entry = (number: number, over = {}) => ({ number, url: `https://github.com/acme/app/pull/${number}`, nameWithOwner: 'acme/app', ...over })

  it('counts the link of a thread linked before the list was kept, once', () => {
    expect(threadPullRequestsOf({ pullRequest: link(3) })).toEqual([entry(3)])
    expect(threadPullRequestsOf({ pullRequest: link(3), pullRequests: [entry(3, { state: 'open' })] })).toEqual([entry(3, { state: 'open' })])
    expect(threadPullRequestsOf({})).toEqual([])
  })
})
