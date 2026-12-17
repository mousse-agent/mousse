import { describe, expect, it } from 'vitest'
import { canAmendCommit, gitActionAvailability, pullRequestCheckRows } from '../src/renderer/components/sideCard/gitSectionLogic'
import type { PullRequestCheck } from '../src/shared/pullRequests'
import type {
  GitCommit,
  GitFileChange,
  GitPullRequestInfo,
  GitPullRequestLookup,
  GitStatusSnapshot
} from '../src/shared/types'

const status = (patch: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot => ({
  isRepo: true,
  branch: 'feature/login',
  upstream: 'origin/feature/login',
  tracking: 'tracked',
  ahead: 0,
  behind: 0,
  changes: [],
  ...patch
})

const fileChange = (path: string, patch: Partial<GitFileChange> = {}): GitFileChange => ({ path, status: 'modified', staged: false, ...patch })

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

const pullRequest = (patch: Partial<GitPullRequestInfo> = {}): GitPullRequestInfo => ({
  number: 123,
  title: 'Fix login',
  url: 'https://github.com/acme/app/pull/123',
  state: 'open',
  isDraft: false,
  checks: 'passing',
  checkCounts: { passed: 3, failed: 0, pending: 0, waiting: 0, total: 3 },
  ...patch
})

const check = (name: string, state: PullRequestCheck['state'], url: string | null = `https://github.com/acme/app/actions/runs/${name}`, workflowName?: string): PullRequestCheck => ({
  name,
  state,
  url,
  ...(workflowName ? { workflowName } : {})
})

describe('pull request checks', () => {
  it('keeps only web links, and treats a check with no state yet as running', () => {
    const rows = pullRequestCheckRows([check('a', 'passing', 'javascript:alert(1)'), check('b', 'passing', null), check('c', 'none', 'http://ci.example.com/c')])
    expect(rows.map((row) => [row.name, row.url, row.tone])).toEqual([
      ['c', 'http://ci.example.com/c', 'pending'],
      ['a', null, 'passing'],
      ['b', null, 'passing']
    ])
  })
})

describe('commit menu state', () => {
  it('allows amending only a latest commit that no remote has', () => {
    expect(canAmendCommit([commit()])).toBe(true)
    expect(canAmendCommit([commit({ pushed: false, onRemote: true })])).toBe(false)
    expect(canAmendCommit([commit({ pushed: true, onRemote: true })])).toBe(false)
    expect(canAmendCommit([])).toBe(false)
  })
})

describe('git action availability', () => {
  const none: GitPullRequestLookup = { state: 'none', isDefaultBranch: false }
  const project = { workspaceThreadId: null }
  const inThread = { workspaceThreadId: 't1' }
  const available = (patch: Partial<GitStatusSnapshot>, scope = project, lookup: GitPullRequestLookup | null = none, commitCount = 3) =>
    gitActionAvailability(status(patch), lookup, commitCount, scope)
  const dirty = [fileChange('a.ts')]
  const conflicts = [fileChange('a.ts', { status: 'conflicted' })]

  const cases: Array<{
    name: string
    patch: Partial<GitStatusSnapshot>
    scope?: { workspaceThreadId: string | null }
    lookup?: GitPullRequestLookup | null
    commitCount?: number
    push: string | null
    commitAndPush: boolean
    openPr: boolean
  }> = [
    { name: 'clean and level with upstream', patch: {}, push: 'Nothing to push', commitAndPush: true, openPr: false },
    { name: 'dirty and level', patch: { changes: dirty }, push: 'Nothing to push', commitAndPush: true, openPr: true },
    { name: 'ahead', patch: { ahead: 2 }, push: null, commitAndPush: true, openPr: false },
    { name: 'ahead and dirty', patch: { ahead: 2, changes: dirty }, push: null, commitAndPush: true, openPr: true },
    { name: 'behind', patch: { behind: 2 }, push: 'Branch is behind; pull first', commitAndPush: false, openPr: false },
    { name: 'behind and dirty', patch: { behind: 2, changes: dirty }, push: 'Branch is behind; pull first', commitAndPush: false, openPr: false },
    { name: 'diverged', patch: { ahead: 1, behind: 1 }, push: 'Branch has diverged; pull with merge or rebase first', commitAndPush: false, openPr: false },
    { name: 'no upstream with commits', patch: { tracking: 'none', upstream: null }, push: null, commitAndPush: true, openPr: false },
    { name: 'no upstream and dirty', patch: { tracking: 'none', upstream: null, changes: dirty }, push: null, commitAndPush: true, openPr: true },
    { name: 'no upstream and no commits', patch: { tracking: 'none', upstream: null }, commitCount: 0, push: 'Nothing to push', commitAndPush: true, openPr: false },
    { name: 'no upstream and no remote', patch: { tracking: 'none', upstream: null, hasRemote: false, changes: dirty }, push: 'No remote to push to', commitAndPush: false, openPr: false },
    { name: 'detached', patch: { branch: null, tracking: 'detached', upstream: null, changes: dirty }, push: 'No branch to push', commitAndPush: false, openPr: false },
    { name: 'conflicted', patch: { ahead: 1, changes: conflicts }, push: 'Resolve 1 conflicted file first', commitAndPush: true, openPr: false },
    { name: 'merge in progress', patch: { ahead: 1, inProgress: 'merge', changes: dirty }, push: 'Finish or abort the merge first', commitAndPush: true, openPr: true },
    { name: 'rebase in progress', patch: { inProgress: 'rebase' }, push: 'Finish or abort the rebase first', commitAndPush: true, openPr: false },
    { name: 'dirty with a pull request already open', patch: { changes: dirty }, lookup: { state: 'found', pullRequest: pullRequest() }, push: 'Nothing to push', commitAndPush: true, openPr: false },
    { name: 'dirty on the default branch', patch: { changes: dirty }, lookup: { state: 'none', isDefaultBranch: true }, push: 'Nothing to push', commitAndPush: true, openPr: false },
    { name: 'dirty with the default branch unknown', patch: { changes: dirty }, lookup: { state: 'none', isDefaultBranch: null }, push: 'Nothing to push', commitAndPush: true, openPr: false },
    { name: 'dirty before the lookup loaded', patch: { changes: dirty }, lookup: null, push: 'Nothing to push', commitAndPush: true, openPr: false },
    { name: 'thread worktree, dirty and ahead', patch: { ahead: 1, changes: dirty }, scope: inThread, push: null, commitAndPush: true, openPr: true },
    { name: 'thread worktree, behind', patch: { behind: 1, changes: dirty }, scope: inThread, push: 'Branch is behind; pull first', commitAndPush: false, openPr: false }
  ]

  it('never offers a push after a commit while behind, and never enables Push with conflicts or a stopped merge, whatever else is true', () => {
    for (const behind of [0, 1]) for (const ahead of [0, 1]) for (const tracking of ['tracked', 'none', 'detached'] as const)
      for (const inProgress of [null, 'merge', 'rebase'] as const) for (const conflicted of [false, true])
        for (const staged of [false, true]) for (const scope of [project, inThread]) {
          const changes = [
            ...(conflicted ? conflicts : []),
            ...(staged ? [fileChange('s.ts', { staged: true })] : [])
          ]
          const result = available({
            behind,
            ahead,
            tracking,
            branch: tracking === 'detached' ? null : 'main',
            upstream: tracking === 'tracked' ? 'origin/main' : null,
            inProgress,
            changes
          }, scope)
          if (behind > 0 && tracking === 'tracked') expect(result.offerCommitAndPush).toBe(false)
          if (conflicted || inProgress) expect(result.push.enabled).toBe(false)
          if (result.offerCommitPushAndOpenPr) expect(result.offerCommitAndPush).toBe(true)
          if (conflicted) expect(result.commit.blockedReason).not.toBeNull()
          if (scope === inThread && !conflicted) expect(result.commit.mode).toBe('thread')
        }
  })
})
