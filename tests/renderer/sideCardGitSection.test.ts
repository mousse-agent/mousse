// @vitest-environment jsdom
/**
 * The side card's Git section, mounted: the branch name always opens something (the branch list, or why the
 * branch stays fixed), the section collapses from its heading and keeps that choice across threads, and the
 * thread's pull requests list the newest first with the rest behind "Show N more", each says how far its checks are, and
 * an open one merges or closes after a confirmation. With nothing to commit, the commit popover opens with amend off and nothing turns it on but
 * the user.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitSectionView } from '../../src/renderer/components/sideCard/GitSection'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { EMPTY_GIT_ENTRY, type GitStatusView } from '../../src/renderer/stores/gitStatusStore'
import type { GitPullRequestInfo, PullRequestDetail } from '../../src/shared/pullRequests'
import type { GitStatusSnapshot } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom lays nothing out; the branch list scrolls its active option into view.
Element.prototype.scrollIntoView ??= () => undefined

const status = (patch: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot => ({
  isRepo: true,
  branch: 'feature/login',
  upstream: 'origin/feature/login',
  tracking: 'tracked',
  ahead: 0,
  behind: 0,
  changes: [],
  inProgress: null,
  hasRemote: true,
  ...patch
} as GitStatusSnapshot)

const view = (patch: Partial<GitStatusView> = {}): GitStatusView => ({
  ...EMPTY_GIT_ENTRY,
  loaded: true,
  refresh: async () => undefined,
  status: status(),
  branches: { current: 'feature/login', branches: ['feature/login', 'main'] },
  ...patch
})

describe('merging and closing from a pull request row', () => {
  let host: HTMLDivElement
  let root: Root
  const info = (patch: Partial<GitPullRequestInfo> = {}): GitPullRequestInfo => ({
    number: 12,
    title: 'Change 12',
    url: 'https://github.com/acme/app/pull/12',
    state: 'open',
    isDraft: false,
    headRefName: 'feature/login',
    baseRefName: 'main',
    checks: 'passing',
    checkCounts: { passed: 1, failed: 0, pending: 0, waiting: 0, total: 1 },
    ...patch
  })
  const detail = (patch: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
    ...info(),
    identity: { host: 'github.com', nameWithOwner: 'acme/app', number: 12 },
    body: '',
    author: 'ada',
    authorAssociation: 'OWNER',
    headRefName: 'feature/login',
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
    updatedAt: '2026-10-29T08:00:00Z',
    mergedAt: null,
    closedAt: null,
    mergeState: 'clean',
    ...patch
  })
  let merge: ReturnType<typeof vi.fn>
  let close: ReturnType<typeof vi.fn>
  let mergeMethod: ReturnType<typeof vi.fn>

  const mount = async (props: Partial<Parameters<typeof GitSectionView>[0]> = {}) => {
    await act(async () => {
      root.render(createElement(GitSectionView, {
        threadId: 't1',
        ownThreadId: 't1',
        workspaceThreadId: 't1',
        projectId: 'p1',
        path: '/wt/t1',
        git: view(),
        pullRequest: { state: 'found', pullRequest: info(), others: [info({ number: 9, title: 'Change 9', state: 'merged' })] },
        pullRequestDetail: detail(),
        collapsedLabel: null,
        ...props
      }))
    })
  }
  const click = async (element: Element | null | undefined) => {
    if (!element) throw new Error('element not found')
    await act(async () => { (element as HTMLElement).click() })
  }
  const dialog = (label: string) => host.querySelector(`.side-card-git-pr-confirm[aria-label="${label}"]`)
  const confirmIn = (shown: Element | null) => [...(shown?.querySelectorAll('button') ?? [])].at(-1)

  beforeEach(() => {
    useAppStore.setState({ sideCardCollapsed: {}, mainView: 'git', openedSurfaceKinds: [] })
    merge = vi.fn(async () => ({ pullRequest: info({ state: 'merged' }), method: 'merge' }))
    close = vi.fn(async () => ({ pullRequest: info({ state: 'closed' }) }))
    mergeMethod = vi.fn(async () => 'merge')
    vi.stubGlobal('mousse', { pullRequests: { merge, close, mergeMethod, get: vi.fn(() => new Promise(() => {})), detail: vi.fn(() => new Promise(() => {})) } })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('asks before merging, merges as the thread with the shown head, and says how it merged', async () => {
    await mount()
    const button = host.querySelector('.side-card-git-pr-merge')
    expect(button?.hasAttribute('data-ready')).toBe(true)
    await click(button)
    const shown = dialog('Merge #12')
    // The prompt names the method the merge will use, read as the same thread.
    expect(mergeMethod).toHaveBeenCalledWith({ threadId: 't1' })
    expect(shown?.textContent).toContain('Merge #12 into main with a merge commit?')
    expect(confirmIn(shown)?.textContent).toBe('Create a merge commit')
    expect(merge).not.toHaveBeenCalled()
    expect(document.activeElement?.textContent).toBe('Cancel')
    // The prompt's own Merge stands in for the row's while it asks: one primary action at a time.
    expect(host.querySelectorAll('.side-card-git-pr-merge')).toHaveLength(1)
    await click(confirmIn(shown))
    // The merge is sent with the method the prompt named, so it cannot do something else.
    expect(merge).toHaveBeenCalledWith({ threadId: 't1' }, 12, 'abc1234', 'merge')
    expect(dialog('Merge #12')).toBeNull()
    expect(host.querySelector('.side-card-git-notice')?.textContent).toBe('Merged #12 with a merge commit.')
  })

  it('merges with the method a confirmation named, not one read again after a refusal', async () => {
    mergeMethod.mockResolvedValueOnce('rebase')
    merge.mockRejectedValueOnce(new Error('Pull request acme/app#12 is not mergeable: the base branch was modified.'))
    await mount()
    await click(host.querySelector('.side-card-git-pr-merge'))
    await click(confirmIn(dialog('Merge #12')))
    // Asked again from the same prompt: the same method, even though a new read would now say merge.
    await click(confirmIn(dialog('Merge #12')))
    expect(merge.mock.calls.map((call) => call[3])).toEqual(['rebase', 'rebase'])
    expect(mergeMethod).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['how many finished while they run', { state: 'open', checks: 'pending', checkCounts: { passed: 5, failed: 0, pending: 3, waiting: 0, total: 8 } }, 'pending', '5 of 8', '5 of 8 checks finished', '63 100'],
    ['how many failed, also while others run', { state: 'open', checks: 'failing', checkCounts: { passed: 4, failed: 1, pending: 3, waiting: 0, total: 8 } }, 'failing', '1 failed', '1 check failed', undefined],
    ['only a check mark once all passed', { state: 'open', checks: 'passing', checkCounts: { passed: 8, failed: 0, pending: 0, waiting: 0, total: 8 } }, 'passing', '', 'Checks passed', undefined],
    ['those that still run after the merge', { state: 'merged', checks: 'pending', checkCounts: { passed: 5, failed: 0, pending: 3, waiting: 0, total: 8 } }, 'pending', '5 of 8', '5 of 8 checks finished', '63 100'],
    ['nothing once they ended after the merge', { state: 'merged', checks: 'passing', checkCounts: { passed: 8, failed: 0, pending: 0, waiting: 0, total: 8 } }, undefined, undefined, undefined, undefined],
    ['nothing when there are none', { state: 'open', checks: 'none', checkCounts: { passed: 0, failed: 0, pending: 0, waiting: 0, total: 0 } }, undefined, undefined, undefined, undefined]
  ] as const)('shows of the checks %s', async (_name, standing, tone, text, tooltip, ring) => {
    await mount({ pullRequest: { state: 'found', pullRequest: info(standing) }, pullRequestDetail: detail(standing) })
    const checks = host.querySelector<HTMLElement>('.side-card-git-pr-checks')
    expect(checks?.dataset.checks).toBe(tone)
    expect(checks?.textContent).toBe(text)
    expect(checks?.querySelector('[stroke-dasharray]')?.getAttribute('stroke-dasharray')).toBe(ring)
    if (tooltip) expect(host.innerHTML).toContain(tooltip)
    if (standing.state === 'merged') expect(host.querySelector('.side-card-git-pr-meta')?.textContent).toMatch(/^#12Merged/)
  })

  it('puts the row\'s buttons back on Cancel, merging nothing', async () => {
    await mount()
    await click(host.querySelector('.side-card-git-pr-merge'))
    await click(dialog('Merge #12')?.querySelector('button'))
    expect(dialog('Merge #12')).toBeNull()
    expect(host.querySelector('.side-card-git-pr-close')).not.toBeNull()
    expect(merge).not.toHaveBeenCalled()
  })
})
