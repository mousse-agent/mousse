// @vitest-environment jsdom
/**
 * Clicking a GitHub pull request link in a chat response opens Mousse's Pull Request viewer side panel
 * instead of a Browser tab, for both the active project's repo and external `owner/repo` links, with a
 * back button to return to the thread's own pull request. An issue link opens there too.
 */
import { createHash } from 'node:crypto'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PullRequestDetail, PullRequestIdentity } from '../../src/shared/pullRequests'
import { Markdown } from '../../src/renderer/chat/components/agent-elements/markdown'
import { PullRequestPanel } from '../../src/renderer/components/PullRequestPanel'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useGitPullRequestStore } from '../../src/renderer/stores/pullRequestStore'
import { plainPullRequest } from '../fixtures/pullRequestFacts'

// Diffs take their colours from a worker, which there is none of here.
vi.mock('@pierre/diffs/worker/worker.js?worker', () => ({ default: class { addEventListener() {} postMessage() {} terminate() {} } }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const initialApp = useAppStore.getInitialState()
const initialPr = useGitPullRequestStore.getInitialState()
let root: Root
let host: HTMLElement
let viewMock: ReturnType<typeof vi.fn>
let openMock: ReturnType<typeof vi.fn>

function sampleDetail(identity: PullRequestIdentity, title: string): PullRequestDetail {
  return {
    identity,
    number: identity.number,
    title,
    url: `https://${identity.host}/${identity.nameWithOwner}/pull/${identity.number}`,
    state: 'open',
    isDraft: false,
    headRefName: 'feat-branch',
    baseRefName: 'main',
    headSha: 'abcdef1234567890',
    headRepository: identity.nameWithOwner,
    baseRepository: identity.nameWithOwner,
    isCrossRepository: false,
    body: 'Pull request description.',
    author: 'alice',
    authorAssociation: 'MEMBER',
    checks: 'passing',
    checkCounts: { passed: 1, failed: 0, pending: 0, waiting: 0, total: 1 },
    reviewDecision: 'approved',
    reviews: [],
    comments: [{
      id: 'c1', author: 'bob', authorAssociation: 'MEMBER', bodyTruncated: false, edited: false,
      body: 'Looks good ![after](https://github.com/user-attachments/assets/abc)',
      createdAt: '2026-11-24T00:00:00Z', url: `https://${identity.host}/${identity.nameWithOwner}/pull/${identity.number}#c1`,
      path: null, line: null, startLine: null, side: null, inReplyTo: null
    }],
    commentsTruncated: false,
    ...plainPullRequest,
    checkRuns: [{ name: 'CI', state: 'passing', url: null }],
    updatedAt: '2026-11-24T00:00:00Z',
    mergedAt: null,
    closedAt: null,
    mergeState: 'clean'
  }
}

beforeEach(() => {
  viewMock = vi.fn(async (identity: PullRequestIdentity) => sampleDetail(identity, `PR ${identity.number} in ${identity.nameWithOwner}`))
  openMock = vi.fn(() => null)
  vi.stubGlobal('open', openMock)
  ;(window as unknown as { mousse: unknown }).mousse = {
    pullRequests: {
      view: viewMock,
      get: vi.fn(async () => ({ state: 'none', isDefaultBranch: true })),
      detail: vi.fn(async () => { throw new Error('unused') })
    }
  }
  useAppStore.setState({
    ...initialApp,
    sidebarMode: 'projects',
    mainView: 'files',
    mainAreaOpen: false,
    activeThreadId: 'thread-1'
  })
  useGitPullRequestStore.setState(initialPr)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  delete (window as unknown as { mousse?: unknown }).mousse
  useAppStore.setState(initialApp)
  useGitPullRequestStore.setState(initialPr)
})

describe('a pull request link in a thread of another computer', () => {
  const node = `nod_${'a'.repeat(26)}`
  const remoteThread = `${node}:thread-r`
  const identity = { host: 'github.com', nameWithOwner: 'acme/private', number: 7 }
  const clickLink = async () => {
    useAppStore.setState({ activeThreadId: remoteThread, threads: [{ id: remoteThread, node, name: 'Remote thread' }] as never })
    await act(async () => {
      root.render(createElement('div', null,
        createElement(Markdown, { content: '[The PR](https://github.com/acme/private/pull/7)' }),
        createElement(PullRequestPanel)
      ))
    })
    await act(async () => { host.querySelector('a')!.click() })
  }
  const askedThere = () => viewMock.mock.calls.filter((call) => call[2] === remoteThread)
  const askedHere = () => viewMock.mock.calls.filter((call) => call[2] === undefined)

  it("is read on that computer, with its GitHub login", async () => {
    await clickLink()
    await vi.waitFor(() => expect(host.textContent).toContain('PR 7 in acme/private'))
    expect(askedThere().map((call) => call[0])).toEqual([identity])
    expect(askedHere()).toEqual([])
  })
})

it('an issue link whose number is a pull request opens as that pull request, and is read as one from then on', async () => {
  const identity = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
  const issueView = vi.fn(async () => ({ pullRequest: sampleDetail(identity, 'Not an issue') }))
  ;(window as unknown as { mousse: Record<string, unknown> }).mousse.issues = { view: issueView }
  await act(async () => {
    root.render(createElement('div', null, createElement(Markdown, { content: '[It](https://github.com/acme/app/issues/7)' }), createElement(PullRequestPanel)))
  })
  await act(async () => { host.querySelector('a')!.click() })
  await vi.waitFor(() => expect(host.textContent).toContain('Not an issue'))
  expect(useAppStore.getState().viewedPullRequest).toEqual(identity)
  await act(async () => { host.querySelector<HTMLElement>('[aria-label="Refresh"]')!.click() })
  expect(issueView).toHaveBeenCalledTimes(1)
  expect(viewMock.mock.calls.at(-1)?.[0]).toEqual(identity)
})

it('a link to a file of a pull request opens that file, and nothing of its files is read for a link to its page', async () => {
  const identity = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
  const headSha = 'a'.repeat(40)
  for (const observer of ['ResizeObserver', 'IntersectionObserver']) vi.stubGlobal(observer, class { observe() {} unobserve() {} disconnect() {} })
  const changed = (path: string) => ({ path, status: 'modified', additions: 1, deletions: 1, binary: false, countsExact: true, version: 'v1' })
  viewMock.mockImplementation(async () => ({ ...sampleDetail(identity, 'Two files'), headSha, changedFiles: 2 }))
  const files = vi.fn(async () => ({ headSha, truncated: false, files: [changed('src/first.ts'), changed('src/second.ts')] }))
  const file = vi.fn(async () => ({ original: { content: 'old\n', size: 4 }, modified: { content: 'new\n', size: 4 } }))
  Object.assign((window as unknown as { mousse: { pullRequests: object } }).mousse.pullRequests, { files, file, commits: vi.fn(async () => ({ commits: [], total: 0, before: null })) })
  const hash = createHash('sha256').update('src/second.ts').digest('hex')
  const page = 'https://github.com/acme/app/pull/7'
  await act(async () => {
    root.render(createElement('div', null, createElement(Markdown, { content: `[Page](${page}) [Line](${page}/files#diff-${hash}R1)` }), createElement(PullRequestPanel)))
  })
  const [toPage, toLine] = host.querySelectorAll('a')
  await act(async () => { toPage.click() })
  await vi.waitFor(() => expect(host.textContent).toContain('Two files'))
  expect(files).not.toHaveBeenCalled()
  await act(async () => { toLine.click() })
  await vi.waitFor(() => expect(host.querySelector('[data-path="src/second.ts"]')?.getAttribute('aria-current')).toBe('true'))
  expect(file.mock.calls.at(-1)).toEqual([expect.objectContaining(identity), { path: 'src/second.ts', headSha }])
})
