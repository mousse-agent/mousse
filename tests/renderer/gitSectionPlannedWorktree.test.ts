// @vitest-environment jsdom
/**
 * A new chat with Worktree on has no folder until its first message makes the worktree: the side card's Git section
 * says where it will start at once ("New worktree · from <branch>"), never "Checking…", and reads nothing of a
 * worktree. The branch is the one picked in the new-thread menu, else the project folder's own (from what the window
 * already read, or read once). With Worktree off it shows the project folder as before.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitSection } from '../../src/renderer/components/sideCard/GitSection'
import { forgetThreadLocations } from '../../src/renderer/hooks/useActiveProjectPath'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { EMPTY_GIT_ENTRY, useGitStatusStore } from '../../src/renderer/stores/gitStatusStore'
import type { ComposerWorkspace } from '../../src/renderer/lib/newThread'
import type { GitScope, GitStatusSnapshot, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROJECT = '/work/repo'
const main: GitStatusSnapshot = { isRepo: true, branch: 'main', upstream: null, tracking: 'none', ahead: 0, behind: 0, changes: [], inProgress: null, hasRemote: false }
const initialStore = useAppStore.getState()
let host: HTMLDivElement
let root: Root
const status = vi.fn(async (_scope: GitScope) => main)

const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const shown = () => host.textContent ?? ''

function draft(workspace: ComposerWorkspace) {
  useAppStore.setState({ composerWorkspaceDrafts: { n: workspace } })
}

beforeEach(() => {
  vi.useFakeTimers()
  forgetThreadLocations()
  status.mockClear()
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getFilesRoot: async () => PROJECT, getActiveProjectPath: async () => PROJECT },
    workspace: { getStatus: async () => ({}) },
    git: {
      heads: async () => ({ projects: { p1: { repo: true, branch: 'main' } }, threads: { n: { own: true, branch: null, generation: 0, lifecycle: 'prepared' } } }),
      status,
      log: async () => [],
      branches: async () => ({ current: 'main', branches: ['main', 'release'] }),
      diffStats: async () => ({ additions: 0, deletions: 0, filesChanged: 0 })
    },
    pullRequests: { get: async () => ({ state: 'none' }) }
  }
  useGitStatusStore.setState({ entries: {} })
  // An empty thread: not started, no messages, so the composer's draft decides where it works.
  const thread = { id: 'n', name: 'New chat', projectId: 'p1', createdAt: '2026-11-30T09:00:00.000Z', updatedAt: '2026-11-30T09:00:00.000Z' } as unknown as Thread
  useAppStore.setState({ activeThreadId: 'n', openingThreadId: null, profileId: 'prf', profileReady: true, projects: [{ id: 'p1', name: 'repo', path: PROJECT, createdAt: '', order: 0 }], threads: [thread], messages: [], turnStates: {}, sideCardCollapsed: {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialStore, true)
  vi.useRealTimers()
})

const open = () => act(() => root.render(createElement(GitSection, { threadId: 'n' })))

it('names the project folder’s branch on the first paint when the window has read it, and reads no worktree', async () => {
  useGitStatusStore.setState({ entries: { 'project:p1': { ...EMPTY_GIT_ENTRY, status: main, loaded: true, fetchedAt: Date.now() } } })
  draft({ projectId: 'p1', worktreeEnabled: true })
  open()
  expect(shown()).toContain('New worktree · from main')
  await advance(10_000)
  expect(shown()).toContain('New worktree · from main')
  expect(shown()).not.toMatch(/Checking|Not answering/)
  for (const [scope] of status.mock.calls) expect(scope.workspaceThreadId).toBeNull()
})

it('reads the project folder’s branch when the window has not, without saying "Checking…" meanwhile', async () => {
  draft({ projectId: 'p1', worktreeEnabled: true })
  open()
  expect(shown()).toContain('New worktree')
  expect(shown()).not.toContain('Checking')
  await advance(100)
  expect(shown()).toContain('New worktree · from main')
})

it('names the branch picked in the new-thread menu', async () => {
  draft({ projectId: 'p1', worktreeEnabled: true, baseBranch: 'release' })
  open()
  expect(shown()).toContain('New worktree · from release')
})

it('shows the project folder with Worktree off', async () => {
  draft({ projectId: 'p1', worktreeEnabled: false })
  open()
  await advance(100)
  expect(shown()).not.toContain('New worktree')
  expect(host.querySelector('.side-card-git-branch')?.textContent).toContain('main')
  expect(status).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', workspaceThreadId: null }))
})
