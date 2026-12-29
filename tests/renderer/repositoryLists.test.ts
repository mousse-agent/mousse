// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitHubPanel } from '../../src/renderer/components/GitHubPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useGitPullRequestStore } from '../../src/renderer/stores/pullRequestStore'
import { useRepositoryListStore } from '../../src/renderer/stores/repositoryListStore'
import { qualifyId } from '../../src/shared/threadRef'
import type { ListedIssue, ListedPullRequest, ListedRow, RepositoryListPart, RepositoryListPartRead, RepositoryListRequest } from '../../src/shared/repositoryLists'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PAGE = 30
const pull = (number: number, patch: Partial<ListedPullRequest> = {}): ListedPullRequest => ({
  kind: 'pull', number, title: `Change ${number}`, url: `https://github.com/acme/app/pull/${number}`, author: 'ada', labels: [], state: 'open', isDraft: false, headRefName: `change-${number}`,
  updatedAt: '2026-12-20T10:00:00Z', mergedAt: null, reviewDecision: null, mergeState: 'clean', checkCounts: { passed: 1, failed: 0, pending: 0, waiting: 0, total: 1 }, ...patch
})
const issue = (number: number): ListedIssue => ({
  kind: 'issue', number, title: `Issue ${number}`, url: `https://github.com/acme/app/issues/${number}`, author: 'ada', labels: [], state: 'open', stateReason: null, createdAt: '2026-12-18T12:00:00Z', closedAt: null, pullRequests: []
})

/** What GitHub has of each part; `fail` makes it answer nothing. */
let repository: Record<'pulls' | 'issues', Partial<Record<RepositoryListPart, ListedRow[]>>>
let fail: (Error & { reason?: string }) | null
const list = vi.fn(async (_ref: { projectId: string }, { kind, filter, rows, more }: RepositoryListRequest) => {
  if (fail) throw fail
  const has = filter ? { found: Object.values(repository[kind]).flat().filter((row) => row.title.includes(filter.text ?? '')) } : repository[kind]
  const parts = Object.entries(has).filter(([part]) => !more || more.part === part).map(([part, all]): [string, RepositoryListPartRead] => {
    const from = Number(more?.after ?? 0)
    const count = part === 'recent' && !more ? rows?.recent ?? 0 : rows?.[part as RepositoryListPart] ?? PAGE
    return [part, { total: all.length, rows: all.slice(from, from + count), after: count > 0 && from + count < all.length ? String(from + count) : null }]
  })
  const open = (of: 'pulls' | 'issues') => Object.values(repository[of]).flat().filter((row) => row.state === 'open').length
  return { repository: { host: 'github.com', nameWithOwner: 'acme/app' }, viewer: 'me', open: { pulls: open('pulls'), issues: open('issues') }, parts: Object.fromEntries(parts) }
})

let host: HTMLDivElement
let root: Root
const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const show = async () => {
  await act(async () => root.render(createElement('div', { 'data-mousse': 'panel' }, createElement(GitHubPanel))))
  await settle()
}
const titles = () => [...host.querySelectorAll('.repo-row-title')].map(({ textContent }) => textContent)
const button = (words: RegExp) => [...host.querySelectorAll('button')].find(({ textContent, title }) => words.test(textContent ?? '') || words.test(title))!
const press = async (element: HTMLElement) => { await act(async () => element.click()); await settle() }
const key = async (name: string, target: Element = document.activeElement!) => { await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) }); await settle() }
const search = () => host.querySelector<HTMLInputElement>('.repo-search input')!
const type = async (text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search(), text)
    search().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const state = () => useAppStore.getState()

beforeEach(() => {
  fail = null
  repository = {
    pulls: { yours: [pull(1, { mergeState: 'conflicting' })], asked: [pull(2)], open: [pull(3), pull(4)], recent: [pull(5, { state: 'merged' })] },
    issues: { yours: [issue(6)], open: [issue(7)], recent: [] }
  }
  localStorage.clear()
  useRepositoryListStore.setState({ entries: {} })
  useGitPullRequestStore.setState({ entries: {}, details: {}, viewedDetails: {}, viewedIssues: {} })
  const pending = () => new Promise(() => undefined)
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getFilesRoot: async () => '', getActiveProjectPath: async () => null },
    git: { heads: async () => ({ projects: {}, threads: {} }) },
    workspace: { getStatus: pending },
    pullRequests: { view: pending, choices: pending, onUpdated: () => () => undefined, watchStatus: pending },
    issues: { view: pending },
    repository: { list }
  }
  useAppStore.setState({
    activeThreadId: 't1', openingThreadId: null, profileId: `prf-${Math.random()}`, projects: [{ id: 'p1', name: 'app', path: '/work/app', createdAt: '', order: 0 }] as never,
    threads: [{ id: 't1', name: 't1', projectId: 'p1' }] as never, messages: [{ id: 'm' }] as never, turnStates: {}, viewedPullRequest: null, openPullRequests: [], openedSurfaceKinds: ['pullRequest'], mainView: 'pullRequest'
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.clearAllMocks()
  vi.useRealTimers()
})

it('shows both lists from one read each, and each row opens in a tab of its own', async () => {
  await show()
  expect(titles()).toEqual(['Change 2', 'Change 1', 'Change 3', 'Change 4'])
  expect([...host.querySelectorAll('.pr-segment')].map(({ textContent }) => textContent)).toEqual(['Pull requests4', 'Issues2'])
  await press(button(/Change 3/))
  await act(async () => useAppStore.setState({ viewedPullRequest: null }))
  await press(button(/^Issues/))
  await press(button(/Issue 7/))
  expect(state().openPullRequests).toMatchObject([{ number: 3, title: 'Change 3' }, { number: 7, kind: 'issue', title: 'Issue 7' }])
  expect(state().viewedPullRequest).toMatchObject({ number: 7, kind: 'issue' })
  expect(list).toHaveBeenCalledTimes(2)
})

it('reads the merged ones only when their group is opened', async () => {
  await show()
  expect(titles()).not.toContain('Change 5')
  await press(button(/Merged this week/))
  expect(titles()).toContain('Change 5')
  expect(list.mock.calls.at(-1)?.[1]).toEqual({ kind: 'pulls', more: { part: 'recent', after: null } })
})

it('brings more rows under the ones that are there, and a refresh keeps them all', async () => {
  repository.pulls.open = Array.from({ length: 70 }, (_, index) => pull(100 + index))
  await show()
  await press(button(/^Show 30 more$/))
  await press(button(/^Show 10 more$/))
  const all = ['Change 2', 'Change 1', ...repository.pulls.open.map(({ title }) => title)]
  expect(titles()).toEqual(all)
  await press(button(/^Refresh/))
  expect(titles()).toEqual(all)
})

it('keeps the list and says how old it is when GitHub can\'t be read, and says why when there is none', async () => {
  await show()
  fail = Object.assign(new Error('error connecting to api.github.com'), { reason: 'error' })
  await press(button(/^Refresh/))
  expect(titles()).toHaveLength(4)
  expect(host.querySelector('[role=status]')?.textContent).toMatch(/Couldn’t read GitHub\. This list was read just now/)
  await press(button(/^Issues/))
  expect(host.textContent).toContain('Couldn’t read the issues')
  fail = null
  await press(button(/Try again/))
  expect(titles()).toEqual(['Issue 6', 'Issue 7'])
})

it('asks GitHub once a person stops typing, shows what it found, and clears with one press', async () => {
  await show()
  for (const text of ['C', 'Change', 'Change 4']) await type(text)
  expect(list).toHaveBeenCalledTimes(1)
  await vi.waitFor(async () => { await settle(); expect(titles()).toEqual(['Change 4']) })
  expect(list.mock.calls.slice(1).map((call) => call[1])).toEqual([{ kind: 'pulls', filter: { text: 'Change 4' } }])
  await press(button(/Clear the search/))
  expect(titles()).toHaveLength(4)
})

it('comes back with the list and the filter that were left, for this project only', async () => {
  await show()
  await press(button(/^Issues/))
  await press(host.querySelector<HTMLElement>('.repo-filter-button')!)
  await press([...document.querySelectorAll<HTMLElement>('.repo-filter-option')].find(({ textContent }) => textContent === 'Me')!)
  expect(host.querySelector('.repo-filter-chip')?.textContent).toBe('By me')
  const saved = localStorage.getItem([...Array(localStorage.length)].map((_, index) => localStorage.key(index)!).find((name) => name.includes('gitHubLists'))!)
  expect(JSON.parse(saved!)).toEqual({ p1: { kind: 'issues', state: null, mine: true, label: null } })
  await press(host.querySelector<HTMLElement>('.repo-filter-chip')!)
  expect(host.querySelector('.repo-filter-chip')).toBeNull()
  expect(titles()).toEqual(['Issue 6', 'Issue 7'])
})

it('is walked with the arrows, and / goes to the search', async () => {
  await show()
  await key('/', host.querySelector('.pr-segment')!)
  expect(document.activeElement).toBe(search())
  await key('ArrowDown')
  await key('ArrowDown')
  expect(document.activeElement?.textContent).toContain('Change 1')
  await key('End')
  expect(document.activeElement?.textContent).toContain('Merged this week')
  await key('Home')
  expect(document.activeElement?.textContent).toContain('Change 2')
  await key('ArrowUp')
  expect(document.activeElement).toBe(search())
  // Typed in the search it is a letter.
  await key('/')
  expect(document.activeElement).toBe(search())
  await type('4')
  await key('Enter')
  expect(state().viewedPullRequest).toEqual({ host: 'github.com', nameWithOwner: 'acme/app', number: 4 })
})

it('opens a pasted link at once, also one of another repository', async () => {
  await show()
  await type('https://github.com/shadcn-ui/ui/issues/9')
  expect(state().viewedPullRequest).toEqual({ host: 'github.com', nameWithOwner: 'shadcn-ui/ui', number: 9, kind: 'issue' })
  expect(list).toHaveBeenCalledTimes(1)
})

it('a thread of another computer shows what it links, and asks nothing about the repository', async () => {
  const node = 'nod_0123456789abcdefghjkmnpqrs'
  const id = qualifyId(node, 't1')
  const linked = { number: 12, title: 'Over there', url: 'https://github.com/acme/app/pull/12', host: 'github.com', nameWithOwner: 'acme/app', state: 'open', linkedAt: '' }
  useAppStore.setState({ activeThreadId: id, projects: [{ id: qualifyId(node, 'p1'), node, name: 'app', path: '/there', createdAt: '', order: 0 }] as never, threads: [{ id, node, name: 'there', projectId: qualifyId(node, 'p1'), pullRequest: linked, pullRequests: [linked] }] as never })
  await show()
  expect(titles()).toEqual(['Over there'])
  expect(host.textContent).toMatch(/The full lists are on .+\./)
  await press(button(/Over there/))
  expect(state().viewedPullRequest).toMatchObject({ number: 12, threadId: id })
  expect(list).not.toHaveBeenCalled()
})
