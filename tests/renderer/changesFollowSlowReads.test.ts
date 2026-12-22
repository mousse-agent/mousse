// @vitest-environment jsdom
/**
 * Views that read again on every change (`files.changed`), when the reads are slow or fail.
 *
 * While an agent keeps writing, changes come faster than Git answers: the Changes list still shows each read that lands.
 * While a drive does not answer, a branch is asked for once per wait however many changes are told.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChangesPanel } from '../../src/renderer/components/changes/ChangesPanel'
import { useThreadBranch } from '../../src/renderer/hooks/useThreadBranch'
import { forgetFollowedFolders } from '../../src/renderer/lib/filesChanged'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useChangesStore } from '../../src/renderer/stores/changesStore'
import { useGitStatusStore } from '../../src/renderer/stores/gitStatusStore'
import type { FilesChangedEvent } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const initial = useAppStore.getState()
let host: HTMLDivElement
let root: Root
let filesChanged: (event: FilesChangedEvent) => void
const heads = vi.fn()
let written: string[]
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const change = () => act(async () => filesChanged({ projectId: 'p1', changed: ['files', 'git'] }))

beforeEach(() => {
  vi.useFakeTimers()
  forgetFollowedFolders()
  heads.mockReset()
  written = ['first.txt']
  const status = () => ({ isRepo: true, branch: 'main', upstream: null, tracking: 'none', ahead: 0, behind: 0, inProgress: null, hasRemote: false,
    changes: written.map((path) => ({ path, index: '?', worktree: '?', staged: false, status: 'untracked' })) })
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getActiveProjectPath: async () => '/work/repo', getFilesRoot: async () => '/work/repo' },
    fs: { onChanged: (listener: typeof filesChanged) => { filesChanged = listener; return () => undefined } },
    git: { heads, status: async () => status(), log: async () => [], branches: async () => ({ current: 'main', branches: ['main'] }), diffStats: async () => ({ additions: 0, deletions: 0, filesChanged: written.length }), changes: async () => { throw new Error('no hunks') } },
    workspace: { getStatus: async () => ({}) },
    pullRequests: { get: async () => ({ state: 'none' }) },
    review: {
      files: async ({ scope }: { scope: { staged?: boolean } }) => {
        const files = scope.staged ? [] : written.map((path) => ({ path, status: 'added', additions: 1, deletions: 0, binary: false, countsExact: true }))
        await new Promise((done) => setTimeout(done, 400))
        return { root: '/work/repo', scope, range: { from: 'HEAD', to: null }, files, truncated: false, mergeCommits: 0 }
      }
    }
  }
  useGitStatusStore.setState({ entries: {} })
  useAppStore.setState({ activeThreadId: 't1', profileReady: true, projects: [{ id: 'p1', name: 'repo', path: '/work/repo', createdAt: '', order: 0 }], threads: [{ id: 't1', name: 'One', projectId: 'p1', worktreeEnabled: false, startedAt: '2026-11-15T09:00:00.000Z', createdAt: '2026-11-15T09:00:00.000Z', updatedAt: '2026-11-15T09:00:00.000Z' }], messages: [], turnStates: {} } as never)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  forgetFollowedFolders()
  useAppStore.setState(initial, true)
  useChangesStore.setState({ byThread: {} })
  vi.useRealTimers()
})

it('shows a new file in Changes while more keep being written', async () => {
  heads.mockResolvedValue({ projects: { p1: { repo: true, branch: 'main' } }, threads: { t1: { project: true } } })
  await act(async () => root.render(createElement(ChangesPanel)))
  await pass(2_000)
  expect(host.textContent).toContain('first.txt')
  for (let n = 0; n < 12; n++) { written.push(`made-${n}.txt`); await change(); await pass(300) }
  expect(host.textContent).toContain('made-8.txt')
})

/** The thread's own worktree, with everything the thread changed on screen and the uncommitted list only compared with. */
async function showThreadChanges() {
  heads.mockResolvedValue({ projects: {}, threads: { t1: { own: true, branch: 'mousse/t1', folder: '/wt/t1', generation: 0, lifecycle: 'ready' } } })
  window.mousse.workspace.getStatus = (async () => ({ metadata: { lifecycle: 'ready' }, execution: { lifecycle: 'ready', workspacePath: '/wt/t1', primaryPath: '/work/repo' } })) as never
  window.mousse.actions = { list: async () => ({ actions: [] }) } as never
  useAppStore.setState((state) => ({ threads: state.threads.map((thread) => ({ ...thread, worktreeEnabled: true })) }))
  useChangesStore.getState().openThread('t1')
  await act(async () => root.render(createElement(ChangesPanel)))
  // What one read leads to starts at the end of its step.
  for (let n = 0; n < 5; n++) await pass(1_000)
}

it('offers the commit for what the newest of two overlapping reads found, also when the older one answers last', async () => {
  await showThreadChanges()
  expect(host.textContent).not.toContain('Review 1 uncommitted')
  const read = window.mousse.review.files
  const listed = [...written]
  let answerOld = () => {}
  let uncommittedReads = 0
  window.mousse.review.files = ((request: { scope: { kind: string; staged?: boolean } }) => {
    if (request.scope.kind !== 'worktree' || request.scope.staged) return read(request as never)
    if (++uncommittedReads === 1) return new Promise((done) => {
      answerOld = () => done({ root: '/wt/t1', scope: request.scope, range: { from: 'HEAD', to: null }, files: listed.map((path) => ({ path, status: 'added', additions: 1, deletions: 0, binary: false, countsExact: true })), truncated: false, mergeCommits: 0 } as never)
    })
    return uncommittedReads === 2 ? read(request as never) : new Promise(() => {})
  }) as never
  const changed = () => act(async () => filesChanged({ threadId: 't1', changed: ['files', 'git'] }))
  await changed()
  // The status finds the new file while the first read is still out, which starts a second one.
  written.push('second.txt')
  await changed()
  await pass(2_000)
  expect(uncommittedReads).toBeGreaterThanOrEqual(2)
  expect(host.textContent).not.toContain('Review 2 uncommitted')
  await act(async () => answerOld())
  await pass(300)
  expect(host.textContent).not.toContain('Review 2 uncommitted')
})

it('does not read the list again because a turn ended', async () => {
  const phase = (phase: string) => act(async () => useAppStore.setState({ turnStates: { t1: { phase } } } as never))
  await showThreadChanges()
  await phase('running')
  await pass(2_000)
  const read = vi.spyOn(window.mousse.review, 'files')
  await phase('idle')
  await pass(2_000)
  expect(read).not.toHaveBeenCalled()
})

it('asks again for a branch that could not be read once per wait, however many changes are told', async () => {
  heads.mockRejectedValue(new Error('The drive does not answer'))
  const Card = () => { useThreadBranch({ projectId: 'p1', worktreeEnabled: false } as never, 't1'); return null }
  await act(async () => root.render(createElement(Card)))
  for (let n = 0; n < 6; n++) { await pass(5_000); await change() }
  heads.mockClear()
  await pass(5_000)
  await change()
  // The one waiting read, and the one for this change.
  expect(heads).toHaveBeenCalledTimes(2)
})
