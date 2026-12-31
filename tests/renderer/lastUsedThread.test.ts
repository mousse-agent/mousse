// @vitest-environment jsdom
/**
 * The thread list marks the thread the person used last: the real sidebar over the real stores, driven by the store
 * calls that open a thread, a new chat and a bot. Steps: to another thread, to another page, back, an unsent new
 * chat, archived, deleted, a restart. A person sees the mark as a fill, which only the app shows (see the PR).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const at = '2026-11-05T10:00:00.000Z'
const thread = (id: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name: `Thread ${id}`, createdAt: at, updatedAt: at, order: 0, startedAt: at, projectId: 'p1', ...over })
const FOUR = [thread('a'), thread('b'), thread('c'), thread('d')]

/** Every preload call: subscriptions return an unsubscribe, the rest resolve empty. */
const group = () => new Proxy({}, { get: (_target, key: string) => (key.startsWith('on') ? () => () => {} : async () => undefined) })

let host: HTMLElement
let root: Root
let app: typeof import('../../src/renderer/stores/appStore').useAppStore
let chats: typeof import('../../src/renderer/stores/chatsStore').useChatsStore
let counts: typeof import('../../src/renderer/chat/components/agent-elements/render-counts')

/** Starts the window: every module anew, with what the last one left in its storage. */
async function start(threads: Thread[], view: 'projects' | 'threads' = 'threads'): Promise<void> {
  vi.resetModules()
  ;({ useAppStore: app } = await import('../../src/renderer/stores/appStore'))
  ;({ useChatsStore: chats } = await import('../../src/renderer/stores/chatsStore'))
  counts = await import('../../src/renderer/chat/components/agent-elements/render-counts')
  const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
  app.getState().activateProfile('p')
  app.setState({ projects: [{ id: 'p1', name: 'Mousse', path: '/p/mousse', createdAt: at, order: 0 }], threads, threadsSidebarView: view })
  root = createRoot(host)
  act(() => root.render(createElement(ThreadsSidebar)))
}

function quit(): void {
  window.dispatchEvent(new Event('beforeunload'))
  act(() => root.unmount())
}

const state = () => app.getState()
const open = (id: string) => act(() => state().switchToThread(id))
const openNewChat = () => act(() => state().showComposerDraft('new', { projectId: 'p1' } as never))
const openBot = () => act(() => state().setSidebarMode('chats'))
const showThreads = () => act(() => state().setThreadsSidebarView('threads'))
const list = (threads: Thread[]) => act(() => app.setState({ threads }))
/** The rows on screen that match: the list views not shown stay mounted, hidden. */
const rows = (match: string) => [...host.querySelectorAll<HTMLElement>(match)].filter((row) => !row.closest('[hidden]')).map((row) => row.dataset.threadId)
const marked = () => rows('.last-used [data-thread-id]')
const current = () => rows('[data-thread-id][aria-current]')

beforeEach(() => {
  localStorage.clear()
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({ platform: 'linux' } as Record<string, unknown>, { get: (target, key: string) => target[key] ?? group() })
  host = document.createElement('div')
  document.body.append(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

it('marks the thread left for another one, a new chat or a bot, and never the open one', async () => {
  await start(FOUR)
  expect(marked()).toEqual([])
  open('a')
  expect([current(), marked()]).toEqual([['a'], []])
  open('b')
  expect([current(), marked()]).toEqual([['b'], ['a']])
  // Back to the marked one: the one they came from takes the mark.
  open('a')
  expect([current(), marked()]).toEqual([['a'], ['b']])
  openNewChat()
  expect([current(), marked()]).toEqual([[], ['a']])
  open('c')
  openBot()
  showThreads()
  expect([current(), marked()]).toEqual([[], ['c']])
  // Back from the bot to the thread left for it: the one before it is marked again.
  open('c')
  expect([current(), marked()]).toEqual([['c'], ['a']])
})

it('moves the mark at the click, while the thread clicked is still opening', async () => {
  await start(FOUR)
  open('a')
  open('b')
  act(() => { state().openThreadWhenReady('c') })
  expect(state().activeThreadId).toBe('b')
  expect([current(), marked()]).toEqual([['c'], ['b']])
})

it('marks the row in a project, and the parent’s row for a subagent’s thread', async () => {
  const subagent = thread('a-sub', { lineage: { parentThreadId: 'a', rootThreadId: 'a', relationship: 'subagent', depth: 1 } })
  await start([...FOUR, subagent], 'projects')
  act(() => host.querySelector<HTMLElement>('.threads-sidebar-project-toggle')!.click())
  open('b')
  open('a')
  open('a-sub')
  // The parent's row stands for the open subagent.
  expect(marked()).toEqual(['b'])
  open('c')
  expect(marked()).toEqual(['a'])
})

it('counts a new chat from its first message, not before', async () => {
  const empty = thread('new', { startedAt: undefined, name: 'New chat' })
  await start([...FOUR, empty])
  open('a')
  open('new')
  act(() => state().setComposerDraft('new', 'Not sent yet'))
  openBot()
  showThreads()
  expect(marked()).toEqual(['a'])
  open('new')
  list([...FOUR, thread('new')])
  openBot()
  showThreads()
  expect(marked()).toEqual(['new'])
})

it('counts a bot’s thread open in the bot’s chat, and no thread that only changed behind it', async () => {
  await start(FOUR)
  open('a')
  openBot()
  act(() => state().switchToThread('b', { keepWorkspace: true }))
  showThreads()
  expect(marked()).toEqual(['a'])
  act(() => chats.setState({ activeBotId: 'bot', botThread: { botId: 'bot', threadId: 'b' } }))
  expect([current(), marked()]).toEqual([['b'], ['a']])
  act(() => chats.setState({ botThread: null }))
  expect([current(), marked()]).toEqual([[], ['b']])
})

it('gives the mark of a deleted or archived thread to no other', async () => {
  await start(FOUR)
  open('a')
  open('b')
  openNewChat()
  const [a, b, c, d] = FOUR as [Thread, Thread, Thread, Thread]
  list([a, { ...b, archivedAt: at }, c, d])
  act(() => host.querySelector<HTMLElement>('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!.click())
  expect(host.querySelector('[data-thread-id="b"]')).not.toBeNull()
  expect(marked()).toEqual([])
  list([a, c, d])
  expect(marked()).toEqual([])
  // Archive undone: it is the thread used last again.
  list(FOUR)
  expect(marked()).toEqual(['b'])
})

it('marks a thread opened from Archived there', async () => {
  await start([...FOUR, thread('old', { archivedAt: at })])
  act(() => host.querySelector<HTMLElement>('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!.click())
  open('old')
  openNewChat()
  expect(marked()).toEqual(['old'])
})

it('holds over a restart', async () => {
  await start(FOUR)
  open('a')
  open('b')
  quit()
  await start(FOUR)
  // No thread open yet: the one used last.
  expect(marked()).toEqual(['b'])
  // The app opens it again: the one before it.
  open('b')
  expect(marked()).toEqual(['a'])
})

it('draws only the rows it changes again', async () => {
  const many = Array.from({ length: 40 }, (_, index) => thread(`t${index}`))
  await start(many)
  open('t1')
  open('t2')
  const renders = counts.startRenderCounts()
  open('t3')
  counts.stopRenderCounts()
  expect(Object.keys(renders).filter((name) => name.startsWith('SidebarRow:')).sort()).toEqual(['SidebarRow:t1', 'SidebarRow:t2', 'SidebarRow:t3'])
})
