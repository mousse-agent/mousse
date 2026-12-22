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
import { ChangesPanel } from '../../src/renderer/components/changes/ChangesPanel'
import { ComposerNoticeProvider, ComposerNoticeSlot } from '../../src/renderer/components/ComposerNotice'
import { PendingChangesNotice } from '../../src/renderer/components/PendingChangesNotice'
import { GitSectionView } from '../../src/renderer/components/sideCard/GitSection'
import { ToastHost, dismissToast } from '../../src/renderer/components/ui/Toast'
import { forgetFollowedFolders } from '../../src/renderer/lib/filesChanged'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { EMPTY_GIT_ENTRY, retainGitPath, useGitStatusStore, type GitStatusView } from '../../src/renderer/stores/gitStatusStore'
import { AGENT_WORKING_MESSAGE, type FilesChangedEvent, type GitStatusSnapshot } from '../../src/shared/types'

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
    await act(async () => { root.unmount(); dismissToast() })
    document.body.innerHTML = ''
    forgetFollowedFolders()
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

  it('closes an open branch menu when an agent starts, and leaves it closed when the agent is gone', async () => {
    const menu = () => document.querySelector('[role="dialog"][aria-label="Switch branch"]:not([hidden])')
    await section({ agentWorking: undefined })
    await act(async () => host.querySelector<HTMLButtonElement>('.side-card-git-branch')!.click())
    expect(menu()).not.toBeNull()
    await section({})
    expect(menu()).toBeNull()
    await section({ agentWorking: undefined })
    expect(menu()).toBeNull()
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

  it('reads a shown folder again, for real, when an agent enters or leaves a folder and when the window is looked at again', async () => {
    let changed!: (event: FilesChangedEvent) => void
    vi.stubGlobal('mousse', { ...window.mousse, fs: { follow: async () => undefined, onChanged: (heard: typeof changed) => { changed = heard; return () => undefined } } })
    useAppStore.setState({ profileReady: true, warmView: null })
    // A thread that works in the project's folder is followed too, so the service says it once for each.
    const agentMoved = () => act(async () => { for (const at of [{ threadId: 't1', projectId: 'p1' }, { projectId: 'p1' }]) changed({ ...at, changed: ['git'] }) })
    const release = retainGitPath('/repo', scope)
    try {
      await settle()
      git.status!.mockClear()
      await agentMoved()
      expect(git.status).toHaveBeenCalledTimes(1)
      // Read a moment ago: still read again, never answered from what was read then.
      await act(async () => window.dispatchEvent(new Event('focus')))
      await settle()
      expect(git.status).toHaveBeenCalledTimes(2)
      await agentMoved()
      expect(git.status).toHaveBeenCalledTimes(3)
    } finally { release() }
    await agentMoved()
    expect(git.status).toHaveBeenCalledTimes(3)
  })
  /** The thread `t1` in the project folder, whose status says what `agentWorking` holds when it is read. */
  function thread() {
    let agentWorking = false
    const heard = new Set<(event: FilesChangedEvent) => void>()
    Object.assign(git, {
      status: vi.fn(async () => status({ agentWorking, ahead: 0, changes: [{ path: 'a.txt', status: 'modified', staged: false }] })),
      heads: vi.fn(async () => ({ threads: { t1: {} }, projects: {} })),
      changes: vi.fn(async () => ({
        files: [{ path: 'a.txt', status: 'modified', version: 'v1', included: 'yes', additions: 1, deletions: 1, hunks: [] }],
        selection: { state: 'all', token: 't' }, truncated: false
      })),
      revert: vi.fn(async () => ({ path: 'a.txt', version: 'v2', revertId: 'r1' })),
      restoreReverted: vi.fn(async () => ({ restored: true })),
      revertedList: vi.fn(async () => [])
    })
    vi.stubGlobal('mousse', {
      git, app: { getActiveProjectPath: async () => '/repo' },
      fs: { follow: async () => undefined, onChanged: (listener: (event: FilesChangedEvent) => void) => { heard.add(listener); return () => heard.delete(listener) } },
      review: { files: async () => ({ root: '/repo', range: { from: { kind: 'commit', sha: 'a' }, to: { kind: 'worktree' } }, truncated: false, mergeCommits: 0, files: [{ path: 'a.txt', status: 'modified', additions: 1, deletions: 1 }] }) },
      pullRequests: { get: () => new Promise(() => {}), detail: () => new Promise(() => {}) },
      workspace: { getStatus: async () => ({}), discardPendingChanges: vi.fn(async () => ({})) }
    })
    useGitStatusStore.setState({ entries: {} })
    useAppStore.setState({ profileReady: true, warmView: null, activeThreadId: 't1', messages: [{ id: 'm1', role: 'user', content: 'x' }] as never, threads: [{ id: 't1', projectId: 'p1', title: 'T' }] as never, projects: [{ id: 'p1', path: '/repo', name: 'repo' }] as never })
    return { agent: (working: boolean) => act(async () => { agentWorking = working; heard.forEach((listener) => listener({ projectId: 'p1', changed: ['git'] })) }) }
  }
  const settle = () => act(async () => new Promise<void>((resolve) => { setTimeout(resolve, 50) }))
  const key = (init: KeyboardEventInit) => act(async () => {
    (host.querySelector('.changes-panel') ?? host.firstElementChild!).dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })

  it('turns off Undo in the Revert notice, and Ctrl+Z says why, until the agent is gone', async () => {
    const { agent } = thread()
    await show(createElement('div', null, createElement(ChangesPanel), createElement(ToastHost)))
    await settle()
    const row = () => host.querySelector('.changes-row')!
    const text = () => document.body.textContent
    await act(async () => { row().dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true })) })
    await settle()
    expect(git.revert).toHaveBeenCalledOnce()
    const undo = () => [...document.querySelectorAll<HTMLButtonElement>('.ui-toast-action')].find((item) => item.textContent === 'Undo')!
    expect(undo().disabled).toBe(false)

    await agent(true)
    expect(undo()).toMatchObject({ disabled: true, title: AGENT_WORKING_MESSAGE })
    expect(text()).not.toContain(AGENT_WORKING_MESSAGE)
    await key({ key: 'z', ctrlKey: true })
    expect(text()).toContain(AGENT_WORKING_MESSAGE)
    expect(git.restoreReverted).not.toHaveBeenCalled()

    await agent(false)
    expect(undo().disabled).toBe(false)
    await act(async () => undo().click())
    expect(git.restoreReverted).toHaveBeenCalledOnce()
  })

  it('turns off Discard in the pending-changes notice', async () => {
    const { agent } = thread()
    await show(createElement(ComposerNoticeProvider, null, createElement(ComposerNoticeSlot), createElement(PendingChangesNotice, {
      threadId: 't1', message: 'Conflict.', onResolved: () => undefined, details: { label: 'Thread workspace', path: '/repo', files: ['a.txt'], count: 1, conflict: true, operation: 'merge', discard: true }
    })))
    await settle()
    expect(isOff('Discard')).toBe(false)
    await agent(true)
    expectOff('Discard')
    await agent(false)
    expect(isOff('Discard')).toBe(false)
  })
})
