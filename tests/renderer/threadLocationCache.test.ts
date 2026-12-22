// @vitest-environment jsdom
/**
 * The thread location cache: a thread this window looked up before has its folder remembered on the first paint of a
 * revisit, and of its opening, for the Git section to draw until its own lookup answers again. The location every
 * other surface uses (and every request is made with) is only the current selection's own lookup: a revisit or a
 * reconnect looks the thread up again before it has one. Nothing kept is remembered once it may be wrong:
 *
 * - Mousse says the thread's worktree changed (`files.changed` with `folder`), also while nothing shows the thread;
 * - the window's link to its service changed (a reconnect may have missed such a change);
 * - a lookup that started before either answers late (its generation may be the one before);
 * - an older generation of the same worktree never replaces a newer one.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { forgetThreadLocations, useActiveProjectLocation, useCachedThreadLocation } from '../../src/renderer/hooks/useActiveProjectPath'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ActiveProject } from '../../src/renderer/lib/activeProject'
import { forgetFollowedFolders } from '../../src/renderer/lib/filesChanged'
import type { FilesChangedEvent, GitHeadsRequest, GitHeadsResult, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROJECT = '/work/repo'
const initialStore = useAppStore.getState()
let host: HTMLDivElement
let root: Root
let shown: ActiveProject | null = null
let remembered: ActiveProject | null = null
let openingB: ActiveProject | null = null
let generations: Record<string, number>
/** Threads whose lookups wait until released; each answers what was true when it was asked. */
let held: Set<string>
const waiting: Array<{ id: string; go: () => void }> = []
let filesChanged: ((event: FilesChangedEvent) => void) | undefined
let connectionChanged: ((state: string) => void) | undefined
let windowReconnected: (() => void) | undefined

function Probe() {
  shown = useActiveProjectLocation()
  remembered = useCachedThreadLocation(useAppStore((s) => s.activeThreadId))
  openingB = useCachedThreadLocation('b')
  return null
}

const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const select = async (threadId: string) => {
  act(() => { useAppStore.setState({ activeThreadId: threadId }) })
  await flush()
}
const release = async (id: string) => {
  held.delete(id)
  for (const entry of waiting.splice(0)) entry.id === id ? entry.go() : waiting.push(entry)
  await flush()
}
const reconnect = () => act(() => { connectionChanged?.('reconnecting'); connectionChanged?.('ready') })
/** Only this window's own event connection was opened again; the app's connection to the service stayed up. */
const windowReconnect = () => act(() => { windowReconnected?.() })

beforeEach(async () => {
  forgetThreadLocations()
  forgetFollowedFolders()
  generations = {}
  held = new Set()
  waiting.length = 0
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: {
      getActiveProjectPath: async () => PROJECT,
      onServiceConnectionChanged: (listener: typeof connectionChanged) => { connectionChanged = listener; return () => { connectionChanged = undefined } },
      onWindowReconnected: (listener: typeof windowReconnected) => { windowReconnected = listener; return () => { windowReconnected = undefined } }
    },
    git: {
      heads: (request: GitHeadsRequest): Promise<GitHeadsResult> => {
        const id = request.threadIds![0]!
        const answer: GitHeadsResult = { projects: {}, threads: { [id]: { own: true, branch: `mousse/${id}`, folder: `/wt/${id}`, generation: generations[id] ?? 0, lifecycle: 'ready' } } }
        return held.has(id) ? new Promise((resolve) => { waiting.push({ id, go: () => resolve(answer) }) }) : Promise.resolve(answer)
      }
    },
    fs: { onChanged: (listener: typeof filesChanged) => { filesChanged = listener; return () => { filesChanged = undefined } } }
  }
  const thread = (id: string) => ({ id, name: id, projectId: 'p1', worktreeEnabled: true, startedAt: '2026-11-15T09:00:00.000Z', createdAt: '2026-11-15T09:00:00.000Z', updatedAt: '2026-11-15T09:00:00.000Z' }) as unknown as Thread
  useAppStore.setState({ activeThreadId: 'a', profileId: 'prf', profileReady: true, projects: [{ id: 'p1', name: 'repo', path: PROJECT, createdAt: '', order: 0 }], threads: [thread('a'), thread('b')], messages: [], turnStates: {} })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(createElement(Probe)))
  await flush()
  expect(shown).toMatchObject({ key: 'thread:a', loading: false })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialStore, true)
})

it('a revisit remembers the folder found before at once, while the location in use waits for the lookup', async () => {
  expect(openingB).toBeNull()
  await select('b')
  held.add('a')
  await select('a')
  expect(openingB).toMatchObject({ key: 'thread:b', workspaceThreadId: 'b' })
  expect(remembered).toMatchObject({ key: 'thread:a', path: '/wt/a' })
  // Not the answer of the earlier selection: the lookup runs again before anything uses a folder.
  expect(shown).toMatchObject({ key: null, loading: true })
  await release('a')
  expect(shown).toMatchObject({ key: 'thread:a', loading: false })
})

it.each([
  ['Mousse says its worktree changed while another thread shows', () => act(() => filesChanged?.({ threadId: 'a', changed: ['folder', 'files', 'git'] }))],
  ['the window reconnects to its service', reconnect],
  ['the window’s own event connection reopens', windowReconnect]
])('nothing kept is remembered once %s', async (_case, change) => {
  await select('b')
  change()
  held.add('a')
  await select('a')
  expect(remembered).toBeNull()
  await release('a')
  expect(remembered).toMatchObject({ key: 'thread:a' })
})

it.each([
  ['the app', reconnect],
  ['the window’s own event connection', windowReconnect]
])('a reconnect of %s looks the selected thread up again, so a rebuild missed meanwhile shows its new generation', async (_case, change) => {
  generations.a = 1
  held.add('a')
  change()
  await flush()
  expect(shown).toMatchObject({ key: null, loading: true })
  await release('a')
  expect(shown).toMatchObject({ key: 'thread:a@1' })
})

it('a lookup that started before a worktree change keeps nothing, even when it answers last', async () => {
  // A lookup is still out (it saw generation 0) when the worktree is rebuilt as generation 1.
  await select('b')
  held = new Set(['a'])
  await select('a')
  await select('b')
  generations.a = 1
  act(() => filesChanged?.({ threadId: 'a', changed: ['folder', 'files', 'git'] }))
  // Its answer comes after the change: it is not kept, and the thread is never remembered at generation 0 again.
  for (const entry of waiting.splice(0)) entry.go()
  await flush()
  held.add('a')
  await select('a')
  expect(remembered).toBeNull()
})

it('never keeps an older generation of a worktree over a newer one', async () => {
  // Two lookups of the same thread are out: Retry asked for a fresh one after the worktree was rebuilt.
  held = new Set(['a'])
  shown?.retry?.()
  await flush()
  const older = waiting.splice(0)
  generations.a = 2
  shown?.retry?.()
  await flush()
  await release('a')
  expect(shown).toMatchObject({ key: 'thread:a@2' })
  for (const entry of older) entry.go()
  await flush()
  await select('b')
  held.add('a')
  await select('a')
  expect(remembered).toMatchObject({ key: 'thread:a@2' })
})
