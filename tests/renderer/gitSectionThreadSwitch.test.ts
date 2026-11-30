// @vitest-environment jsdom
/**
 * The side card's Git section never shows another thread's Git state. Switching from a thread whose branch shows to
 * another one, nothing of the first shows: not while the second is being opened (chosen in the sidebar, its view not
 * here yet: `openingThreadId`), and not while its folder lookup and status are on their way. A thread this window
 * never looked up says "Checking…" until its own answer comes; one it looked up before shows its branch at once,
 * while it opens and after, and the automatic look at its remote waits for its own lookup.
 *
 * Switches: to another thread with its own worktree, to a thread in the project's folder, to a thread whose worktree
 * a storage rule retired, back to the first thread while the second's lookup has not answered, and back to a thread
 * shown before while its lookup and status are on their way.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GitSection } from '../../src/renderer/components/sideCard/GitSection'
import { forgetThreadLocations } from '../../src/renderer/hooks/useActiveProjectPath'
import { useUpstreamCheckStore } from '../../src/renderer/stores/upstreamCheckStore'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useGitStatusStore } from '../../src/renderer/stores/gitStatusStore'
import type { GitHeadsRequest, GitScope, GitStatusSnapshot, GitThreadHead, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROJECT = '/work/repo'
/** How every folder's branch tracks its remote; a tracked branch's remote is looked at by the section on its own. */
let tracking: GitStatusSnapshot['tracking'] = 'none'
const status = (branch: string): GitStatusSnapshot => ({ isRepo: true, branch, upstream: tracking === 'tracked' ? `origin/${branch}` : null, tracking, ahead: 0, behind: 0, changes: [], inProgress: null, hasRemote: tracking === 'tracked' })
const checkUpstream = vi.fn(async (_scope: GitScope) => ({ state: 'none' as const }))
/** How each folder's status read answers, when not as a repository on its branch. */
let folderState: Record<string, 'fails' | 'not-a-repository'> = {}
/** Requests about a folder, other than the folder lookup (`git.heads`), in the order they were sent. */
const sent: string[] = []
const own = (id: string): GitThreadHead => ({ own: true, branch: `mousse/${id}`, folder: `/wt/${id}`, generation: 0, lifecycle: 'ready' })
const HEADS: Record<string, GitThreadHead> = {
  a: own('a'),
  b: own('b'),
  folder: { project: true },
  retired: { own: true, branch: 'mousse/retired', generation: 0, lifecycle: 'ready', missing: true }
}

const initialStore = useAppStore.getState()
let host: HTMLDivElement
let root: Root
/** Answers held back, by thread (lookup) or folder (status), until the test lets them go. */
let held: Set<string>
const waiting: Array<{ name: string; go: () => void }> = []
const hold = <T,>(name: string, answer: () => T): Promise<T> => held.has(name)
  ? new Promise((resolve) => { waiting.push({ name, go: () => resolve(answer()) }) })
  : Promise.resolve(answer())
const release = async (name: string) => {
  held.delete(name)
  for (const entry of waiting.splice(0)) entry.name === name ? entry.go() : waiting.push(entry)
  await advance(100)
}

const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const shown = () => host.textContent ?? ''
/** Chooses a thread as the sidebar does: held in `openingThreadId` until its view arrives, then shown. */
const choose = async (threadId: string) => {
  act(() => { useAppStore.setState({ openingThreadId: threadId }) })
  await advance(800)
}
const viewArrives = async () => {
  act(() => { useAppStore.setState((s) => ({ activeThreadId: s.openingThreadId, openingThreadId: null })) })
  await advance(50)
}
const select = async (threadId: string) => {
  await choose(threadId)
  await viewArrives()
}
/** The side card's Git section, for the thread the chat shows (as `ThreadSideCard` passes it). */
function Card() {
  return createElement(GitSection, { threadId: useAppStore((s) => s.activeThreadId), projectId: 'p1' })
}

beforeEach(async () => {
  vi.useFakeTimers()
  forgetThreadLocations()
  tracking = 'none'
  folderState = {}
  checkUpstream.mockClear()
  useUpstreamCheckStore.setState({ entries: {} })
  held = new Set()
  waiting.length = 0
  sent.length = 0
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getFilesRoot: async () => PROJECT, getActiveProjectPath: async () => PROJECT },
    workspace: { getStatus: async () => ({}) },
    git: {
      heads: (request: GitHeadsRequest) => {
        const id = request.threadIds![0]!
        return hold(`heads:${id}`, () => ({ projects: {}, threads: { [id]: HEADS[id]! } }))
      },
      status: (scope: GitScope) => {
        const folder = scope.workspaceThreadId ?? 'project'
        sent.push(`status:${folder}`)
        if (folderState[folder] === 'fails') return Promise.reject(new Error('git status failed'))
        if (folderState[folder] === 'not-a-repository') return hold(`status:${folder}`, () => ({ ...status(''), isRepo: false, branch: null }))
        return hold(`status:${folder}`, () => status(folder === 'project' ? 'main' : `mousse/${folder}`))
      },
      checkUpstream: (scope: GitScope) => { sent.push(`checkUpstream:${scope.workspaceThreadId ?? 'project'}`); return checkUpstream(scope) },
      log: async (_limit: number, scope: GitScope) => { sent.push(`log:${scope.workspaceThreadId ?? 'project'}`); return [] },
      branches: async () => ({ current: 'main', branches: ['main'] }),
      diffStats: async () => ({ additions: 0, deletions: 0, filesChanged: 0 })
    },
    pullRequests: { get: async (request: unknown) => { sent.push(`pullRequests.get:${JSON.stringify(request)}`); return { state: 'none' } } }
  }
  useGitStatusStore.setState({ entries: {} })
  const thread = (id: string, worktreeEnabled = true) => ({ id, name: id, projectId: 'p1', worktreeEnabled, startedAt: '2026-11-15T09:00:00.000Z', createdAt: '2026-11-15T09:00:00.000Z', updatedAt: '2026-11-15T09:00:00.000Z' }) as unknown as Thread
  useAppStore.setState({ activeThreadId: 'a', openingThreadId: null, profileId: 'prf', projects: [{ id: 'p1', name: 'repo', path: PROJECT, createdAt: '', order: 0 }], threads: [thread('a'), thread('b'), thread('folder', false), thread('retired')], messages: [], turnStates: {}, sideCardCollapsed: {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(Card)))
  await advance(100)
  expect(shown()).toContain('mousse/a')
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialStore, true)
  vi.useRealTimers()
})

it.each([
  ['another thread with its own worktree', 'b', 'mousse/b'],
  ['a thread in the project’s folder', 'folder', 'main'],
  ['a thread whose worktree was retired', 'retired', 'Worktree not on disk']
])('switching to %s shows nothing of the first thread while its lookup and status are on their way', async (_name, id, answer) => {
  held = new Set([`heads:${id}`, `status:${id === 'folder' ? 'project' : id}`])
  await choose(id)
  expect(shown()).not.toContain('mousse/a')
  expect(shown()).toContain('Checking…')
  await viewArrives()
  await advance(800)
  expect(shown()).not.toContain('mousse/a')
  expect(shown()).toContain('Checking…')

  await release(`heads:${id}`)
  expect(shown()).not.toContain('mousse/a')
  await release(`status:${id === 'folder' ? 'project' : id}`)
  expect(shown()).toContain(answer)
  expect(shown()).not.toContain('mousse/a')
})

it('going back to the first thread before the second answered shows the first again, never the second', async () => {
  held = new Set(['heads:b', 'status:b'])
  await select('b')
  await select('a')
  await release('heads:b')
  await release('status:b')
  expect(shown()).toContain('mousse/a')
  expect(shown()).not.toContain('mousse/b')
})

it('going back to a thread shown before shows its branch at once, while it opens and after, never "Checking…"', async () => {
  await select('b')
  expect(shown()).toContain('mousse/b')
  held = new Set(['heads:a', 'status:a'])
  await choose('a')
  expect(shown()).toContain('mousse/a')
  expect(shown()).not.toContain('mousse/b')
  expect(shown()).not.toContain('Checking…')
  await viewArrives()
  expect(shown()).not.toContain('Checking')
  // Its lookup past the budget: what shows stays, with a quiet "Still checking…" and Retry.
  await advance(5_000)
  expect(shown()).toContain('mousse/a')
  expect(shown()).toContain('Still checking…')
  expect([...host.querySelectorAll('button')].some((button) => button.textContent === 'Retry')).toBe(true)
  await release('heads:a')
  await release('status:a')
  expect(shown()).toContain('mousse/a')
  expect(shown()).not.toContain('Still checking')
})

it('sends nothing about a revisited thread’s remembered folder: its status, log, pull request and remote wait for its lookup', async () => {
  tracking = 'tracked'
  await select('b')
  await advance(61_000)
  sent.length = 0
  held = new Set(['heads:a'])
  await select('a')
  await advance(1_000)
  expect(shown()).toContain('mousse/a')
  expect(sent).toEqual([])
  await release('heads:a')
  expect(sent).toContain('status:a')
})

it('going back to a thread before the other one answered waits for its new lookup before looking at its remote', async () => {
  tracking = 'tracked'
  held = new Set(['heads:b', 'status:b'])
  await select('b')
  held.add('heads:a')
  await select('a')
  await advance(1_000)
  expect(checkUpstream).not.toHaveBeenCalled()
  await release('heads:a')
  expect(checkUpstream).toHaveBeenCalledWith(expect.objectContaining({ workspaceThreadId: 'a' }))
})

it('looks at a tracked branch’s remote only once the thread’s own lookup answered, never from the folder remembered', async () => {
  tracking = 'tracked'
  await select('b')
  checkUpstream.mockClear()
  held = new Set(['heads:a'])
  await select('a')
  await advance(1_000)
  expect(shown()).toContain('mousse/a')
  expect(checkUpstream).not.toHaveBeenCalled()
  await release('heads:a')
  expect(checkUpstream).toHaveBeenCalledWith(expect.objectContaining({ workspaceThreadId: 'a' }))
})

const button = (text: string) => [...host.querySelectorAll('button')].find((candidate) => candidate.textContent === text) ?? null

it('offers no Retry while another thread opens: it would read the thread still open, not the one being opened', async () => {
  // The other thread's status read failed when it was last shown: its remembered state says so.
  folderState = { b: 'fails' }
  await select('b')
  expect(shown()).toContain('Unavailable')
  expect(button('Retry')).not.toBeNull()
  await select('a')
  sent.length = 0
  await choose('b')
  expect(shown()).toContain('Unavailable')
  expect(button('Retry')).toBeNull()
  expect(sent).toEqual([])
})

it('locks Initialize Git on a remembered "Not a repository" until the thread’s own lookup answers', async () => {
  folderState = { b: 'not-a-repository' }
  await select('b')
  expect(button('Initialize Git')?.disabled).toBe(false)
  await select('a')
  held = new Set(['heads:b'])
  await select('b')
  expect(shown()).toContain('Not a repository')
  expect(button('Initialize Git')?.disabled).toBe(true)
  await release('heads:b')
  expect(button('Initialize Git')?.disabled).toBe(false)
})
