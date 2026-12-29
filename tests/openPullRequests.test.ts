import { describe, expect, it } from 'vitest'
import { openPullRequestTabs, withoutPullRequest, withoutPullRequestLists, withPullRequestLists, withPullRequestOpen, withPullRequestTab, type OpenPullRequests } from '../src/renderer/lib/openPullRequests'
import type { ViewedPullRequest } from '../src/shared/pullRequests'
import type { MainView } from '../src/shared/types'

const page = (number: number, more: Partial<ViewedPullRequest> = {}): ViewedPullRequest => ({ host: 'github.com', nameWithOwner: 'acme/app', number, ...more })
const NONE: OpenPullRequests = { openPullRequests: [], viewedPullRequest: null }
const opened = (...pages: ViewedPullRequest[]) => pages.reduce(withPullRequestOpen, NONE)
const numbers = (state: Partial<OpenPullRequests>) => openPullRequestTabs(state).map(({ number }) => number)

describe('the open pull requests and issues of a panel', () => {
  it('open each in a tab of its own, and one that is open goes to its tab', () => {
    const state = opened(page(1), page(2), page(3), page(1, { nameWithOwner: 'Acme/App' }))
    expect(numbers(state)).toEqual([1, 2, 3])
    expect(state.viewedPullRequest).toMatchObject({ number: 1 })
    // An issue and a pull request of another computer are other pages, though the number is the same.
    expect(numbers(opened(page(1), page(1, { kind: 'issue' }), page(1, { threadId: 'there:t1' })))).toEqual([1, 1, 1])
  })

  it('stay open under the lists', () => {
    expect(withPullRequestLists(opened(page(1), page(2)))).toMatchObject({ viewedPullRequest: null, openPullRequests: [{ number: 1 }, { number: 2 }] })
  })

  it('closing shows the next one, then the one before, and the lists after the last', () => {
    let state = { ...opened(page(1), page(2), page(3), page(2)), openedSurfaceKinds: ['git', 'pullRequest'] as MainView[], mainView: 'pullRequest' as MainView }
    const close = (number: number) => { state = { ...state, ...withoutPullRequest(state, page(number)) } }
    close(2)
    expect(state.viewedPullRequest).toMatchObject({ number: 3 })
    close(3)
    expect(state.viewedPullRequest).toMatchObject({ number: 1 })
    close(1)
    expect(state).toMatchObject({ viewedPullRequest: null, openPullRequests: [], mainView: 'pullRequest' })
  })

  it('closing one that is not shown leaves the shown one', () => {
    const state = { ...opened(page(1), page(2)), openedSurfaceKinds: ['pullRequest'] as MainView[], mainView: 'pullRequest' as MainView }
    expect(withoutPullRequest(state, page(1))).toEqual({ openPullRequests: [page(2)] })
  })

  it('closing the last one while the lists are closed shows another view, never an empty one', () => {
    const state = { ...opened(page(1)), openedSurfaceKinds: ['git'] as MainView[], mainView: 'pullRequest' as MainView }
    expect(withoutPullRequest(state, page(1))).toMatchObject({ openPullRequests: [], mainView: 'git' })
  })

  it('closing the lists shows the first open one in their place', () => {
    expect(withoutPullRequestLists(withPullRequestLists(opened(page(1), page(2))))).toMatchObject({ viewedPullRequest: { number: 1 } })
    expect(withoutPullRequestLists(opened(page(1), page(2)))).toEqual({})
  })

  it('an issue that is a pull request becomes it in its place, and joins the tab that one already has', () => {
    const issue = page(2, { kind: 'issue' })
    const alone = opened(page(1), issue, page(3), issue)
    const changed = { ...alone, ...withPullRequestTab(alone, issue, { ...page(2), title: 'It' }) }
    expect(changed).toEqual({ openPullRequests: [page(1), { ...page(2), title: 'It' }, page(3)], viewedPullRequest: page(2) })
    const both = opened(page(2), issue)
    expect(withPullRequestTab(both, issue, { ...page(2), title: 'It' }).openPullRequests).toEqual([{ ...page(2), title: 'It' }])
  })

  it('a panel saved before there were tabs opens the one it showed, and keeps it when more are opened', () => {
    const saved = { viewedPullRequest: page(7) } as Partial<OpenPullRequests>
    expect(numbers(saved)).toEqual([7])
    expect(numbers(withPullRequestOpen({ openPullRequests: [], viewedPullRequest: page(7) }, page(8)))).toEqual([7, 8])
  })
})
