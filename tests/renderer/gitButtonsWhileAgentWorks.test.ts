// @vitest-environment jsdom
/**
 * While an agent works in the folder, the Git buttons that would change it are off with one sentence as their hint,
 * and Push, Fetch, a suggested message and the way into Changes still work.
 */
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangesFooter } from '../../src/renderer/components/changes/ChangesFooter'
import { ChangesHeader } from '../../src/renderer/components/changes/ChangesHeader'
import { GitSectionView } from '../../src/renderer/components/sideCard/GitSection'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { EMPTY_GIT_ENTRY, retainGitPath, type GitStatusView } from '../../src/renderer/stores/gitStatusStore'
import { AGENT_WORKING_MESSAGE, type GitStatusSnapshot, type TurnPhase } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.scrollIntoView ??= () => undefined

const scope = { projectId: 'p1', workspaceThreadId: null }
const status = (patch: Partial<GitStatusSnapshot> = {}): GitStatusSnapshot => ({
  isRepo: true, branch: 'feature', upstream: 'origin/feature', tracking: 'tracked', ahead: 0, behind: 0, changes: [], inProgress: null, hasRemote: true, agentWorking: true, ...patch
})
const view = (patch: Partial<GitStatusSnapshot> = {}): GitStatusView => ({
  ...EMPTY_GIT_ENTRY, loaded: true, refresh: async () => undefined, retry: async () => undefined,
  status: status(patch), branches: { current: 'feature', branches: ['feature', 'main'] }
})

describe('Git buttons while an agent works in the folder', () => {
  let host: HTMLDivElement
  let root: Root
  let git: Record<string, ReturnType<typeof vi.fn>>

  beforeEach(() => {
    git = {
      status: vi.fn(async () => status()), log: vi.fn(async () => []), branches: vi.fn(async () => ({ current: 'feature', branches: [] })), diffStats: vi.fn(async () => null),
      push: vi.fn(async () => ({ status: status() })), commit: vi.fn(async () => ({ status: status() })), suggestCommitMessage: vi.fn(async () => ({ message: 'Suggested', truncated: false }))
    }
    vi.stubGlobal('mousse', { git, pullRequests: { get: vi.fn(() => new Promise(() => {})), detail: vi.fn(() => new Promise(() => {})) } })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  const show = (element: ReactElement) => act(async () => root.render(element))
  const button = (label: string) => {
    const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label)
    if (!found) throw new Error(`no button "${label}"`)
    return found
  }
  const isOff = (label: string) => button(label).disabled || button(label).getAttribute('aria-disabled') === 'true'
  const click = (label: string) => act(async () => button(label).click())
  const expectOff = (label: string) => {
    expect(isOff(label), label).toBe(true)
    expect(button(label).title, label).toBe(AGENT_WORKING_MESSAGE)
  }

  const section = (patch: Partial<GitStatusSnapshot>, props: Partial<Parameters<typeof GitSectionView>[0]> = {}) => show(createElement(GitSectionView, {
    threadId: 't1', ownThreadId: null, workspaceThreadId: null, projectId: 'p1', path: '/repo', git: view(patch), pullRequest: null, collapsedLabel: null, ...props
  }))

  it('turns off the side card\'s branch button and Pull, and keeps Push working', async () => {
    await section({ behind: 2 })
    expectOff('Pull 2 commits')
    expect(host.querySelector<HTMLButtonElement>('.side-card-git-branch')).toMatchObject({ disabled: true, title: AGENT_WORKING_MESSAGE })
    await section({ ahead: 1 })
    expect(isOff('Push 1 commit')).toBe(false)
    await click('Push 1 commit')
    expect(git.push).toHaveBeenCalledOnce()
  })

  it('keeps Resolve opening Changes with its Abort off, and Continue off with Changes still in its menu', async () => {
    await section({ inProgress: 'merge', changes: [{ path: 'a.txt', status: 'conflicted', staged: false }] })
    expect(isOff('Resolve 1 conflict')).toBe(false)
    expectOff('More ways to resolve 1 conflict')
    await section({ inProgress: 'merge' })
    expectOff('Continue merge')
    await click('More ways to continue merge')
    expectOff('Abort merge')
    expect(isOff('Open Changes')).toBe(false)
  })

  it('turns off Initialize Git', async () => {
    await section({ isRepo: false, branch: null }, { collapsedLabel: 'Not a repository', canInitialize: true })
    expectOff('Initialize Git')
  })

  const footer = (state: Parameters<typeof ChangesFooter>[0]['state']) => show(createElement(ChangesFooter, {
    state, path: '/repo', scope, commits: [{ hash: 'a', shortHash: 'a', message: 'last', author: 'A', date: '', pushed: false, onRemote: false }],
    model: { branch: 'feature', createScope: null, createRow: null, pushButton: null, availability: { offerCommitAndPush: true, offerCommitPushAndOpenPr: false } as never, fileCount: 1 },
    running: null, agentWorking: true, begin: () => true, end: () => undefined,
    onReviewUncommitted: () => undefined, onResolveConflicts: () => undefined, onRetry: () => undefined
  }))

  it('turns off Commit, its menu and Ctrl+Enter, and still suggests a message', async () => {
    await footer({ kind: 'commit', placeholder: 'Commit to feature', tinted: false, label: 'Commit', disabled: false })
    await click('Suggest a message')
    const field = host.querySelector('textarea')!
    expect(field.value).toBe('Suggested')
    expectOff('Commit')
    expectOff('More ways to commit')
    await act(async () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })))
    expect(git.commit).not.toHaveBeenCalled()
  })

  it('pushes from the Changes tab', async () => {
    await footer({ kind: 'push', label: 'Push 1', enabled: true })
    await click('Push 1')
    expect(git.push).toHaveBeenCalledOnce()
  })

  it('opens the Changes tab\'s branch menu on the reason, with Fetch on and Pull and Abort off', async () => {
    const onSync = vi.fn()
    const header = (patch: Partial<GitStatusSnapshot>) => show(createElement(ChangesHeader, {
      width: 600, scopeValue: 'uncommitted', scopeTitle: '', scopeOptions: [], scopeDisabled: true, onScope: () => undefined, live: false,
      content: { scopeTitle: '', count: null, left: null, totals: null, chipText: null, chipCore: '↓1' } as never,
      chip: { core: '↓1', text: null, computer: false, tone: 'neutral', title: 'Sync' }, onCounts: () => undefined, menu: [],
      git: { path: '/repo', scope, view: view(patch), fileCount: 0 }, running: null, begin: () => true, end: () => undefined,
      activity: { phase: 'idle' }, onSync, onError: () => undefined, onNotice: () => undefined
    }))
    await header({ behind: 1 })
    await click('Sync')
    expect(document.body.textContent).toContain(AGENT_WORKING_MESSAGE)
    expectOff('Pull')
    await click('Fetch')
    expect(onSync).toHaveBeenCalledWith({ action: 'fetch' })
    await header({ inProgress: 'merge' })
    expectOff('Abort merge')
  })

  it('reads a shown folder again when an agent starts and when it ends', async () => {
    const release = retainGitPath('/repo', scope)
    const phase = (value: TurnPhase) => act(async () => useAppStore.setState({ turnStates: { t2: { threadId: 't2', phase: value } as never } }))
    try {
      await phase('queued')
      expect(git.status).not.toHaveBeenCalled()
      await phase('thinking')
      expect(git.status).toHaveBeenCalledTimes(1)
      await phase('streaming')
      expect(git.status).toHaveBeenCalledTimes(1)
      await phase('failed')
      expect(git.status).toHaveBeenCalledTimes(2)
      await phase('awaiting_input')
      expect(git.status).toHaveBeenCalledTimes(3)
      // Stopped at its question, without working again first.
      await phase('stopped')
      expect(git.status).toHaveBeenCalledTimes(4)
    } finally { release() }
  })
})
