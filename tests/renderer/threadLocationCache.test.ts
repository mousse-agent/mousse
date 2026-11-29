// @vitest-environment jsdom
/**
 * The thread location cache: a thread this window looked up before knows its folder on the first paint of a revisit,
 * and of its opening, until its own lookup answers again. Nothing kept is shown once it may be wrong:
 *
 * - Mousse says the thread's worktree changed (`git.headsChanged`), also while nothing shows the thread;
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
import type { GitHeadsChangedEvent, GitHeadsRequest, GitHeadsResult, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROJECT = '/work/repo'
const initialStore = useAppStore.getState()
let host: HTMLDivElement
let root: Root
let shown: ActiveProject | null = null
let openingB: ActiveProject | null = null
let generations: Record<string, number>
/** Threads whose lookups wait until released; each answers what was true when it was asked. */
let held: Set<string>
const waiting: Array<{ id: string; go: () => void }> = []
let headsChanged: ((event: GitHeadsChangedEvent) => void) | undefined
let connectionChanged: ((state: string) => void) | undefined

function Probe() {
  shown = useActiveProjectLocation()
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

beforeEach(async () => {
  forgetThreadLocations()
  generations = {}
  held = new Set()
  waiting.length = 0
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: {
      getActiveProjectPath: async () => PROJECT,
      onServiceConnectionChanged: (listener: typeof connectionChanged) => { connectionChanged = listener; return () => { connectionChanged = undefined } }
    },
    git: {
      heads: (request: GitHeadsRequest): Promise<GitHeadsResult> => {
        const id = request.threadIds![0]!
        const answer: GitHeadsResult = { projects: {}, threads: { [id]: { own: true, branch: `mousse/${id}`, folder: `/wt/${id}`, generation: generations[id] ?? 0, lifecycle: 'ready' } } }
        return held.has(id) ? new Promise((resolve) => { waiting.push({ id, go: () => resolve(answer) }) }) : Promise.resolve(answer)
      },
      onHeadsChanged: (listener: typeof headsChanged) => { headsChanged = listener; return () => { headsChanged = undefined } }
    }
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

it('a revisit shows the folder found before at once, and the lookup confirms it', async () => {
  expect(openingB).toBeNull()
  await select('b')
  held.add('a')
  // The thread being opened, and the thread once shown, have their folder before their lookup answers.
  await select('a')
  expect(openingB).toMatchObject({ key: 'thread:b', workspaceThreadId: 'b', cached: true })
  expect(shown).toMatchObject({ key: 'thread:a', path: '/wt/a', loading: false, cached: true })
  await release('a')
  expect(shown).toMatchObject({ key: 'thread:a', loading: false })
  expect(shown?.cached).toBeUndefined()
})

it.each([
  ['Mousse says its worktree changed while another thread shows', () => headsChanged?.({ threadIds: ['a'] })],
  ['the window reconnects to its service', () => { connectionChanged?.('reconnecting'); connectionChanged?.('ready') }]
])('nothing kept shows once %s', async (_case, change) => {
  await select('b')
  act(change)
  held.add('a')
  await select('a')
  expect(shown).toMatchObject({ key: null, loading: true })
  await release('a')
  expect(shown).toMatchObject({ key: 'thread:a', loading: false })
})

it('a lookup that started before a worktree change keeps nothing, even when it answers last', async () => {
  // A lookup is still out (it saw generation 0) when the worktree is rebuilt as generation 1.
  await select('b')
  held = new Set(['a'])
  await select('a')
  await select('b')
  generations.a = 1
  act(() => headsChanged?.({ threadIds: ['a'] }))
  // Its answer comes after the change: it is not kept, and the thread is never shown at generation 0 again.
  for (const entry of waiting.splice(0)) entry.go()
  await flush()
  held.add('a')
  await select('a')
  expect(shown).toMatchObject({ key: null, loading: true })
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
  expect(shown).toMatchObject({ key: 'thread:a@2', cached: true })
})
