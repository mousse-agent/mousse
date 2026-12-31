// @vitest-environment jsdom
/**
 * A thread's linked pull request is the one of the repository its link names. Mounted: the side card's Git section and
 * the pull request panel, over a host that has pull requests of two repositories.
 *
 * Inputs: the link's repository (the folder's, in another case too, or another one), what the folder's repository has
 * under that number (nothing, or an open pull request ready to merge), and where the thread is (here, another computer).
 * The state and checks shown are the newer of what the card read and what the thread's list, which the service keeps right, heard.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitSection } from '../../src/renderer/components/sideCard/GitSection'
import { usePrChecks } from '../../src/renderer/components/automations/inbox/RunParts'
import { GitHubPanel } from '../../src/renderer/components/GitHubPanel'
import { ToastHost } from '../../src/renderer/components/ui/Toast'
import { forgetThreadLocations } from '../../src/renderer/hooks/useActiveProjectPath'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { openThreadPullRequest, useGitPullRequestStore } from '../../src/renderer/stores/pullRequestStore'
import { useGitStatusStore } from '../../src/renderer/stores/gitStatusStore'
import type { PullRequestDetail, PullRequestIdentity, ThreadPullRequestLink, ThreadPullRequestSummary } from '../../src/shared/pullRequests'
import { plainPullRequest } from '../fixtures/pullRequestFacts'
import type { GitStatusSnapshot, Thread } from '../../src/shared/types'
import { qualifyId } from '../../src/shared/threadRef'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const FOLDER_REPO = 'acme/app'
const OTHER_REPO = 'acme/phone'
const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = qualifyId(NODE, 't1')

const pull = (nameWithOwner: string, title: string): PullRequestDetail => ({
  number: 303, title, url: `https://github.com/${nameWithOwner}/pull/303`, state: 'open', isDraft: false,
  checks: 'passing', checkCounts: { passed: 1, failed: 0, pending: 0, waiting: 0, total: 1 },
  identity: { host: 'github.com', nameWithOwner, number: 303 },
  body: '', author: 'ada', authorAssociation: 'OWNER', headRefName: 'feature', baseRefName: 'main', headSha: 'abc1234',
  headRepository: nameWithOwner, baseRepository: nameWithOwner, isCrossRepository: false, mergeState: 'clean', reviewDecision: null,
  reviews: [], comments: [], commentsTruncated: false, ...plainPullRequest, checkRuns: [], updatedAt: '2026-12-20T12:00:00Z', mergedAt: null, closedAt: null
})
const linkTo = (nameWithOwner: string, host = 'github.com'): ThreadPullRequestLink => ({
  number: 303, url: `https://github.com/${nameWithOwner}/pull/303`, host, nameWithOwner, headRefName: 'feature', baseRefName: 'main',
  headRepository: nameWithOwner, isCrossRepository: false, linkedAt: '2026-12-20T12:00:00Z'
})

/** The pull request the folder's repository has under the number; null for none. */
let inFolder: PullRequestDetail | null
let branch: string | null
const phoneChange = async (identity: PullRequestIdentity, _force?: boolean, _threadId?: string) => {
  if (identity.nameWithOwner.toLowerCase() !== OTHER_REPO) throw new Error('not found')
  return pull(OTHER_REPO, 'Phone change')
}
const view = vi.fn(phoneChange)
/** Where the folder sits in its repository, and what the suggested file holds; its text is its revision. */
let repositoryFolder: string | undefined
let file: string
const saveContained = vi.fn(async (_path: string, content: string, opened: { folder: string; revision: string }, _threadId: string) => {
  if (opened.revision !== file) throw Object.assign(new Error('changed on disk'), { code: 'file_changed' })
  file = content
  return { revision: content }
})
const merge = vi.fn()
const close = vi.fn()

let host: HTMLDivElement
let root: Root
const settle = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const show = async (link: ThreadPullRequestLink, id = 't1', seen = () => expect(host.querySelector('#card')?.textContent).toMatch(/change/)) => {
  const thread = { id, name: id, projectId: 'p1', worktreeEnabled: false, ...(id === REMOTE ? { node: NODE } : {}), pullRequest: link } as unknown as Thread
  useAppStore.setState({ activeThreadId: id, openingThreadId: null, viewedPullRequest: null, openPullRequests: [], profileId: 'prf', projects: [{ id: 'p1', name: 'app', path: '/work/app', createdAt: '', order: 0 }], threads: [thread], messages: [], turnStates: {}, sideCardCollapsed: {} })
  await act(async () => root.render(createElement('div', null,
    createElement('div', { id: 'card' }, createElement(GitSection, { threadId: id, projectId: 'p1' })),
    createElement('div', { id: 'panel' }, createElement(GitHubPanel)),
    createElement('div', { id: 'toasts' }, createElement(ToastHost)))))
  await settle()
  await act(async () => openThreadPullRequest(link.url))
  await vi.waitFor(async () => { await settle(); seen() })
}
const card = () => host.querySelector('#card')!
const panel = () => host.querySelector('#panel')!
const mergeHere = () => [...host.querySelectorAll('.side-card-git-pr-merge, .side-card-git-pr-close, .pr-panel-merge')]

beforeEach(() => {
  inFolder = null
  branch = null
  repositoryFolder = ''
  view.mockImplementation(phoneChange)
  forgetThreadLocations()
  useGitStatusStore.setState({ entries: {} })
  useGitPullRequestStore.setState({ entries: {}, details: {}, viewedDetails: {} })
  const status = (): GitStatusSnapshot => ({ isRepo: true, branch, upstream: null, tracking: 'none', ahead: 0, behind: 0, changes: [], inProgress: null, hasRemote: true, folder: repositoryFolder } as unknown as GitStatusSnapshot)
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getFilesRoot: async () => '/work/app', getActiveProjectPath: async () => '/work/app' },
    workspace: { getStatus: async () => ({ execution: { placement: 'project-folder', projectPath: '/work/app' } }) },
    fs: { readContained: async () => ({ content: file, folder: '/work/app', revision: file }), saveContained },
    git: {
      heads: async () => ({ projects: {}, threads: { t1: { project: true } } }),
      status: async () => status(),
      log: async () => [], branches: async () => ({ current: branch, branches: [] }), diffStats: async () => ({ additions: 0, deletions: 0, filesChanged: 0 }),
      checkUpstream: async () => ({ state: 'none' })
    },
    pullRequests: {
      get: async () => ({ state: 'none', isDefaultBranch: false }),
      detail: async () => { if (!inFolder) throw new Error("Couldn't find pull request #303"); return inFolder },
      view, merge, close, mergeMethod: async () => 'squash',
      onUpdated: () => () => undefined, watchStatus: async () => null
    }
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.clearAllMocks()
})

it.each([
  ['has none of that number', false, null, 't1'],
  ['has another pull request of that number, ready to merge', true, null, 't1'],
  ['has another one of that number, and the folder is on a branch', true, 'work', 't1'],
  ['has another one of that number, on another computer', true, null, REMOTE]
] as const)('a link to another repository shows that one, without Merge, when the folder\'s %s', async (_name, sameNumber, onBranch, threadId) => {
  inFolder = sameNumber ? pull(FOLDER_REPO, 'App change') : null
  branch = onBranch
  await show(linkTo(OTHER_REPO), threadId)
  for (const surface of [card(), panel()]) {
    expect(surface.textContent).toContain('Phone change')
    expect(surface.textContent).toContain(OTHER_REPO)
    expect(surface.textContent).not.toContain('App change')
  }
  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(mergeHere()).toEqual([])
  // A thread of another computer is read with that computer's GitHub login.
  expect(view.mock.calls[0]![2]).toBe(threadId === REMOTE ? REMOTE : undefined)
  // Coming back to the window reads the same one again, never the folder's.
  useGitPullRequestStore.setState((state) => ({ viewedDetails: Object.fromEntries(Object.entries(state.viewedDetails).map(([key, entry]) => [key, { ...entry, fetchedAt: 0 }])) }))
  const reads = view.mock.calls.length
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(view.mock.calls.length).toBe(reads + 1)
})

it.each([
  ['the same case', linkTo(FOLDER_REPO)],
  ['another case', linkTo('Acme/App', 'GitHub.com')]
])('a link to the folder\'s own repository, in %s, keeps Merge and Close', async (_name, link) => {
  inFolder = pull(FOLDER_REPO, 'App change')
  await show(link)
  expect(card().textContent).toContain('App change')
  expect(card().textContent).not.toContain(FOLDER_REPO)
  expect(card().querySelector('.side-card-git-pr-merge')?.hasAttribute('data-ready')).toBe(true)
  expect(card().querySelector('.side-card-git-pr-close')).not.toBeNull()
  // On no branch the panel shows it all the same.
  expect(panel().textContent).toContain('App change')
  expect(panel().querySelector('.pr-panel-merge')).not.toBeNull()
  expect(view).not.toHaveBeenCalled()
  // Its tab is named by it, also after the app starts again.
  expect(useAppStore.getState().openPullRequests).toMatchObject([{ number: 303, title: 'App change' }])
})

it('the card follows the thread\'s list: running checks over an older read, then the merge, and reads the pull request again', async () => {
  const listed = (standing: Partial<ThreadPullRequestSummary>) => act(async () => {
    const entry = { number: 303, url: `https://github.com/${FOLDER_REPO}/pull/303`, nameWithOwner: FOLDER_REPO, ...standing }
    useAppStore.setState((state) => ({ threads: state.threads.map((thread) => ({ ...thread, pullRequests: [entry] })) }))
  })
  inFolder = { ...pull(FOLDER_REPO, 'App change'), askedAt: 1_000 }
  branch = 'feature'
  await show(linkTo(FOLDER_REPO))
  expect(card().querySelector('.side-card-git-pr-checks')?.getAttribute('data-checks')).toBe('passing')
  // Heard before that read: a list that was not written since.
  await listed({ state: 'closed', askedAt: 999 })
  await settle()
  expect(card().querySelector('.side-card-git-pr-checks')?.getAttribute('data-checks')).toBe('passing')
  expect(card().querySelector('.side-card-git-pr-merge')).not.toBeNull()
  const detail = vi.spyOn(window.mousse.pullRequests, 'detail')
  await listed({ state: 'open', checkCounts: { passed: 5, failed: 0, pending: 3, waiting: 0, total: 8 }, askedAt: 1_001 })
  expect(card().querySelector('.side-card-git-pr-checks')?.textContent).toBe('5 of 8')
  await settle()
  expect(detail).toHaveBeenCalledTimes(1)
  // One more check done is the list's to say; nothing else about it changed.
  await listed({ state: 'open', checkCounts: { passed: 6, failed: 0, pending: 2, waiting: 0, total: 8 }, askedAt: 1_002 })
  await settle()
  expect(card().querySelector('.side-card-git-pr-checks')?.textContent).toBe('6 of 8')
  expect(detail).toHaveBeenCalledTimes(1)
  await listed({ state: 'merged', askedAt: 1_003 })
  expect(card().querySelector('.side-card-git-pr-meta')?.textContent).toMatch(/^#303Merged/)
  expect(card().querySelector('.side-card-git-pr-merge')).toBeNull()
  await settle()
  expect(detail).toHaveBeenCalledTimes(2)
})

it('a subagent\'s card follows the pull request linked to it, and those listed on the thread it works for', async () => {
  const running = (nameWithOwner: string, passed: number): ThreadPullRequestSummary => ({
    number: 303, url: `https://github.com/${nameWithOwner}/pull/303`, nameWithOwner, state: 'open', checkCounts: { passed, failed: 0, pending: 8 - passed, waiting: 0, total: 8 }, askedAt: 1_001
  })
  const lists = (own: ThreadPullRequestSummary[], top: ThreadPullRequestSummary[]) => act(async () => useAppStore.setState(({ threads: [thread] }) => ({
    threads: [{ ...thread, lineage: { parentThreadId: 'top', rootThreadId: 'top', relationship: 'subagent' }, pullRequests: own }, { ...thread, id: 'top', pullRequest: undefined, pullRequests: top }]
  })))
  inFolder = { ...pull(FOLDER_REPO, 'App change'), askedAt: 1_000 }
  await show(linkTo(FOLDER_REPO))
  await lists([running(FOLDER_REPO, 5)], [running(OTHER_REPO, 1)])
  expect(card().querySelector('.side-card-git-pr-checks')?.textContent).toBe('5 of 8')
  await lists([], [running(FOLDER_REPO, 6)])
  expect(card().querySelector('.side-card-git-pr-checks')?.textContent).toBe('6 of 8')
})

it('a link that can\'t be read says so in the panel on no branch, and Try again reads it', async () => {
  await show(linkTo(FOLDER_REPO), 't1', () => expect(panel().textContent).toContain('not found'))
  expect(panel().textContent).not.toContain('No branch')
  inFolder = pull(FOLDER_REPO, 'App change')
  view.mockImplementation(async () => inFolder!)
  await act(async () => [...panel().querySelectorAll('button')].find((button) => /try again/i.test(button.textContent ?? ''))!.click())
  await settle()
  expect(panel().textContent).toContain('App change')
})

const SUGGESTION: Partial<PullRequestDetail> = {
  comments: [{
    id: '1', author: 'mira', authorAssociation: 'MEMBER', body: '```suggestion\nB\n```', bodyTruncated: false, createdAt: '2026-12-20T12:00:00Z', edited: false,
    url: 'https://github.com/acme/app/pull/303#discussion_r1', path: 'web/a.ts', line: 2, startLine: null, side: 'RIGHT', inReplyTo: null, code: { lines: [' a', '+b'], oldStart: 1, newStart: 1 }
  }]
}
const applyButton = () => [...panel().querySelectorAll('button')].find(({ textContent }) => textContent === 'Apply locally')

it.each<[string, ThreadPullRequestLink, string | undefined, boolean]>([
  ['the thread\'s own pull request', linkTo(FOLDER_REPO), '', true],
  ['one of another repository', linkTo(OTHER_REPO), '', false],
  ['a file under the thread\'s folder', linkTo(FOLDER_REPO), 'web', true],
  ['a file outside the thread\'s folder', linkTo(FOLDER_REPO), 'server', false]
])('Apply locally is there for %s: %#', async (_name, link, at, offered) => {
  repositoryFolder = at
  inFolder = { ...pull(FOLDER_REPO, 'App change'), ...SUGGESTION }
  view.mockImplementation(async () => ({ ...pull(OTHER_REPO, 'Phone change'), ...SUGGESTION }))
  await show(link)
  expect(panel().textContent).toContain('Suggested change')
  expect(Boolean(applyButton())).toBe(offered)
})

it('Apply locally writes the read file with the change, Undo puts it back, and a refusal is said', async () => {
  inFolder = { ...pull(FOLDER_REPO, 'App change'), ...SUGGESTION }
  await show(linkTo(FOLDER_REPO))
  const press = async (button: HTMLButtonElement) => { await act(async () => button.click()); await settle() }
  file = 'a\r\nother\r\n'
  await press(applyButton()!)
  expect(panel().querySelector('.pr-suggestion [role="alert"]')?.textContent).toMatch(/different.*Nothing was changed/)
  expect(saveContained).not.toHaveBeenCalled()
  file = 'a\r\nb\r\n'
  await press(applyButton()!)
  expect(saveContained.mock.calls).toEqual([['web/a.ts', 'a\r\nB\r\n', { folder: '/work/app', revision: 'a\r\nb\r\n' }, 't1']])
  expect(panel().querySelector('.pr-suggestion')?.textContent).toContain('Applied')
  expect(panel().querySelector('.pr-suggestion [role="alert"]')).toBeNull()
  await press([...document.querySelectorAll<HTMLButtonElement>('.ui-toast button')].find(({ textContent }) => textContent === 'Undo')!)
  expect(file).toBe('a\r\nb\r\n')
  expect(applyButton()).toBeDefined()
})

it.each([
  [OTHER_REPO, 'unknown'],
  [FOLDER_REPO, 'pass']
])('a run\'s pull request of %s has the checks of that one, not of the folder\'s with its number: %s', async (repository, checks) => {
  inFolder = pull(FOLDER_REPO, 'App change')
  const Checks = () => createElement('p', null, usePrChecks(`run-${repository}`, { number: 303, url: `https://github.com/${repository}/pull/303` }))
  await act(async () => root.render(createElement(Checks)))
  await settle()
  expect(host.textContent).toBe(checks)
})
