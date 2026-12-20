import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitSectionView, PullRequestLink } from '../src/renderer/components/sideCard/GitSection'
import { gitErrorCode, gitErrorMessage, mergeAction } from '../src/renderer/components/sideCard/gitSectionLogic'
import { EMPTY_GIT_ENTRY, refreshGitStatus, useGitStatusStore } from '../src/renderer/stores/gitStatusStore'
import type { PullRequestDetail } from '../src/shared/pullRequests'
import type { GitBranchInfo, GitCommit, GitDiffStats, GitStatusSnapshot } from '../src/shared/types'

const scope = { projectId: 'project-1', workspaceThreadId: null }

const prDetail = (patch: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  number: 7,
  title: 'Add the retry button',
  url: 'https://github.com/acme/app/pull/7',
  state: 'open',
  isDraft: false,
  checks: 'failing',
  checkCounts: { passed: 1, failed: 1, pending: 1, waiting: 1, total: 3 },
  identity: { host: 'github.com', nameWithOwner: 'acme/app', number: 7 },
  body: '',
  author: 'ada',
  headRefName: 'feature/retry',
  baseRefName: 'main',
  headSha: 'abc1234',
  headRepository: 'acme/app',
  baseRepository: 'acme/app',
  isCrossRepository: false,
  reviewDecision: null,
  reviews: [],
  comments: [],
  commentsTruncated: false,
  checkRuns: [],
  updatedAt: '2026-10-26T12:00:00Z',
  mergedAt: null,
  closedAt: null,
  ...patch
})

const repoStatus = (patch: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot => ({
  isRepo: true,
  branch: 'main',
  upstream: 'origin/main',
  tracking: 'tracked',
  ahead: 0,
  behind: 0,
  changes: [],
  ...patch
})

const commit = (patch: Partial<GitCommit> = {}): GitCommit => ({
  hash: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
  shortHash: 'a1b2c3d',
  message: 'Fix the flaky retry test',
  author: 'Ada',
  date: '2026-10-24T10:00:00Z',
  pushed: false,
  onRemote: false,
  ...patch
})

interface GitMock {
  status: ReturnType<typeof vi.fn>
  log: ReturnType<typeof vi.fn>
  branches: ReturnType<typeof vi.fn>
  diffStats: ReturnType<typeof vi.fn>
  checkout: ReturnType<typeof vi.fn>
  commit: ReturnType<typeof vi.fn>
  push: ReturnType<typeof vi.fn>
  stage: ReturnType<typeof vi.fn>
  unstage: ReturnType<typeof vi.fn>
  discard: ReturnType<typeof vi.fn>
  fetch: ReturnType<typeof vi.fn>
  pull: ReturnType<typeof vi.fn>
  abortInProgress: ReturnType<typeof vi.fn>
  createBranch: ReturnType<typeof vi.fn>
  renameBranch: ReturnType<typeof vi.fn>
  deleteBranch: ReturnType<typeof vi.fn>
}

const installGit = (patch: Partial<GitMock> = {}): GitMock => {
  const git: GitMock = {
    status: vi.fn(async () => repoStatus()),
    log: vi.fn(async () => [commit()]),
    branches: vi.fn(async (): Promise<GitBranchInfo> => ({ current: 'main', branches: ['main', 'dev'] })),
    diffStats: vi.fn(async (): Promise<GitDiffStats> => ({ additions: 4, deletions: 1, filesChanged: 2 })),
    checkout: vi.fn(async () => ({ status: repoStatus() })),
    commit: vi.fn(async () => ({ status: repoStatus() })),
    push: vi.fn(async () => ({ status: repoStatus() })),
    stage: vi.fn(async () => ({ status: repoStatus() })),
    unstage: vi.fn(async () => ({ status: repoStatus() })),
    discard: vi.fn(async () => ({ status: repoStatus() })),
    fetch: vi.fn(async () => ({ status: repoStatus(), behindBefore: 0, behindAfter: 2 })),
    pull: vi.fn(async () => ({ status: repoStatus(), result: 'fast-forwarded' })),
    abortInProgress: vi.fn(async () => ({ status: repoStatus() })),
    createBranch: vi.fn(async () => ({ status: repoStatus() })),
    renameBranch: vi.fn(async () => ({ status: repoStatus() })),
    deleteBranch: vi.fn(async () => ({ status: repoStatus() })),
    ...patch
  }
  vi.stubGlobal('window', {
    mousse: { git },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  })
  return git
}

describe('shared git status store', () => {
  beforeEach(() => {
    useGitStatusStore.setState({ entries: {} })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('queues exactly one more fetch when a forced refresh arrives mid-fetch', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const git = installGit({
      status: vi.fn()
        .mockImplementationOnce(async () => { await gate; return repoStatus({ branch: 'old' }) })
        .mockImplementation(async () => repoStatus({ branch: 'new' }))
    })
    const first = refreshGitStatus('/repo/a', { scope: scope })
    const forced = refreshGitStatus('/repo/a', { scope: scope, force: true })
    const forcedAgain = refreshGitStatus('/repo/a', { scope: scope, force: true })
    release?.()
    await Promise.all([first, forced, forcedAgain])
    expect(git.status).toHaveBeenCalledTimes(2)
    expect(useGitStatusStore.getState().entries['/repo/a'].status?.branch).toBe('new')
  })
})

describe('git section formatting', () => {
  const NOW = Date.parse('2026-10-24T12:00:00Z')

  it('reads the daemon error code and message from an error that crossed the preload bridge', () => {
    const crossed = { name: 'StorageRequestError', code: 'git_checkout_dirty', message: 'Uncommitted changes would be overwritten by the switch.' }
    expect(gitErrorCode(crossed)).toBe('git_checkout_dirty')
    expect(gitErrorMessage(crossed)).toBe('Uncommitted changes would be overwritten by the switch.')
    expect(gitErrorCode(new Error('plain'))).toBeNull()
    expect(gitErrorCode('text')).toBeNull()
    expect(gitErrorCode(null)).toBeNull()
  })

  it('reduces a git failure to one readable line', () => {
    const raw = new Error(
      "Error invoking remote method 'git:checkout': Error: error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a.ts\nPlease commit your changes"
    )
    expect(gitErrorMessage(raw)).toBe('Your local changes to the following files would be overwritten by checkout:')
    expect(gitErrorMessage('fatal: not a git repository')).toBe('not a git repository')
    expect(gitErrorMessage(new Error(''))).toBe('Git command failed')
  })
})

describe('Merge and Close on a pull request row', () => {
  const ready = prDetail({ checks: 'passing', checkCounts: { passed: 3, failed: 0, pending: 0, waiting: 0, total: 3 }, mergeState: 'clean' })

  it('lets an open pull request merge once its checks pass and GitHub would merge it, guarding the shown head', () => {
    expect(mergeAction(ready, ready)).toEqual({ enabled: true, reason: null, headSha: 'abc1234' })
    expect(mergeAction(prDetail({ checks: 'none', checkCounts: { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 }, mergeState: 'clean' }), prDetail({ mergeState: 'clean' })).enabled).toBe(true)
  })

  const sectionWith = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(GitSectionView, {
    threadId: 't1',
    ownThreadId: 't1',
    projectId: 'p1',
    path: '/repo/a',
    git: { ...EMPTY_GIT_ENTRY, loaded: true, refresh: async () => undefined, status: repoStatus({ branch: 'feature/retry' }) },
    pullRequest: { state: 'found', pullRequest: ready },
    pullRequestDetail: ready,
    collapsedLabel: null,
    ...props
  }))
})
