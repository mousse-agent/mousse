// @vitest-environment jsdom
/**
 * The sidebar's tab (`threadsSidebarView`) only chooses the list it shows; it never changes the workspace beside it
 * (`sidebarMode`). The tab follows the workspace when that changes: something that opens a thread from the Chats
 * workspace moves the sidebar to the thread list tab used last, and opening a bot or chat moves it onto Chats. A saved
 * pair is restored as it was. (The tabs clicked in the mounted sidebar: sidebarTabKeepsWorkspace.test.ts.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { tabFollowsWorkspace, type SidebarTabPair } from '../../src/renderer/stores/sidebarTabFollow'
import { createAndSelectThread, selectAdjacentThread, selectThread } from '../../src/renderer/lib/threadActions'
import { orderedThreadIds } from '../../src/renderer/lib/threadOrder'
import { openThread } from '../../src/renderer/lib/openThread'
import { showProjectInSidebar } from '../../src/renderer/lib/sidebarReveal'
import { inboxPageClosed, inboxPageOpened, openRun } from '../../src/renderer/components/automations/inbox/inboxStore'
import type { Thread } from '../../src/shared/types'

const initial = useAppStore.getInitialState()
const select = vi.fn(async () => undefined)

function thread(id: string, startedAt?: string): Thread {
  return { id, name: 'New thread', projectId: 'p1', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', ...(startedAt ? { startedAt } : {}) } as Thread
}

/** The Chats workspace with a bot open and the sidebar on Chats, after the person last used `last`. */
function onChats(last: 'projects' | 'threads' = 'projects'): void {
  useAppStore.getState().setThreadsSidebarView(last)
  useAppStore.getState().setSidebarMode('chats')
}

function pair() {
  const { threadsSidebarView, sidebarMode, lastThreadListView } = useAppStore.getState()
  return { threadsSidebarView, sidebarMode, lastThreadListView }
}

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = { threads: { select, create: vi.fn(async () => thread('created')) } }
  useAppStore.setState({ ...initial, threads: [thread('t-old', '2026-11-01T00:00:00Z'), thread('t-draft')], activeThreadId: null })
})
afterEach(() => {
  useAppStore.setState(initial, true)
  select.mockClear()
})

describe('tabFollowsWorkspace', () => {
  const base: SidebarTabPair = { threadsSidebarView: 'chats', sidebarMode: 'chats', lastThreadListView: 'threads' }
  // before → update → the pair after it
  const rows: Array<[string, SidebarTabPair, Partial<SidebarTabPair>, Partial<SidebarTabPair>]> = [
    ['the workspace leaves Chats: the tab goes to the list used last', base, { sidebarMode: 'projects' }, { threadsSidebarView: 'threads', sidebarMode: 'projects' }],
    ['the workspace goes to Chats: the tab follows', { ...base, threadsSidebarView: 'projects', sidebarMode: 'projects' }, { sidebarMode: 'chats' }, { threadsSidebarView: 'chats', sidebarMode: 'chats' }],
    ['a tab click onto Chats from a thread: the workspace stays', { ...base, threadsSidebarView: 'projects', sidebarMode: 'projects' }, { threadsSidebarView: 'chats' }, { threadsSidebarView: 'chats', sidebarMode: 'projects' }],
    ['a tab click off Chats from a bot: the workspace stays and the list is remembered', base, { threadsSidebarView: 'projects' }, { threadsSidebarView: 'projects', sidebarMode: 'chats', lastThreadListView: 'projects' }],
    ['the workspace named but not changed (a panel opening in the thread on screen): the tab stays on Chats', { ...base, sidebarMode: 'projects' }, { sidebarMode: 'projects' }, { threadsSidebarView: 'chats', sidebarMode: 'projects' }],
    ['the workspace named but not changed (a bot chat on screen): the tab stays on Threads', { ...base, threadsSidebarView: 'threads' }, { sidebarMode: 'chats' }, { threadsSidebarView: 'threads', sidebarMode: 'chats' }],
    ['a restored pair (Chats tab, thread workspace) is kept', base, { threadsSidebarView: 'chats', sidebarMode: 'projects' }, { threadsSidebarView: 'chats', sidebarMode: 'projects' }],
    ['a restored pair (Threads tab, Chats workspace) is kept', base, { threadsSidebarView: 'threads', sidebarMode: 'chats' }, { threadsSidebarView: 'threads', sidebarMode: 'chats', lastThreadListView: 'threads' }],
    ['an update that names neither leaves the pair alone', base, {}, base]
  ]
  it.each(rows)('%s', (_name, before, update, after) => {
    expect({ ...before, ...tabFollowsWorkspace(before, update) }).toMatchObject(after)
  })
})

describe('opening a thread or the new-thread screen from the Chats workspace', () => {
  // Each is a path that set only the workspace and used to leave the sidebar on Chats.
  const paths: Array<[string, () => unknown]> = [
    ['new thread (shortcut, title bar, palette)', () => createAndSelectThread()],
    ['a search result or notification (selectThread)', () => selectThread('t-old')],
    ['a link to another thread (openThread)', () => openThread('t-old')],
    ['the store switching threads', () => useAppStore.getState().switchToThread('t-old')],
    ['a panel surface opening', () => useAppStore.getState().openSurfaceKind('files')]
  ]
  it.each(paths)('%s moves the sidebar to the list tab used last', async (_name, open) => {
    for (const last of ['projects', 'threads'] as const) {
      onChats(last)
      await open()
      expect(pair()).toEqual({ threadsSidebarView: last, sidebarMode: 'projects', lastThreadListView: last })
    }
  })

  it('the action itself still happens', async () => {
    onChats()
    await createAndSelectThread()
    const opened = useAppStore.getState().activeThreadId
    expect(opened).toBeTruthy()
    expect(select).toHaveBeenCalledWith(opened)
  })
})

describe('the panel view changing', () => {
  it('stays in Chats: a bot\'s chat there keeps the panel, and the thread\'s view is only remembered', () => {
    onChats('threads')
    useAppStore.getState().setMainView('git')
    expect(useAppStore.getState()).toMatchObject({ mainView: 'git', sidebarMode: 'chats' })
  })
})

describe('looking at the other list from a thread', () => {
  it('a panel opening in the thread on screen leaves the sidebar on Chats', () => {
    useAppStore.getState().setThreadsSidebarView('chats')
    useAppStore.getState().openSurfaceKind('files')
    expect(pair()).toMatchObject({ threadsSidebarView: 'chats', sidebarMode: 'projects' })
  })

  it('the title bar path to a project shows its threads and keeps the workspace', () => {
    onChats()
    showProjectInSidebar('p1')
    expect(pair()).toMatchObject({ threadsSidebarView: 'projects', sidebarMode: 'chats' })
  })

  it('next thread, with the sidebar on Chats, goes in the order of the thread list used last', async () => {
    const threads = ['a', 'b', 'c'].map((id, order) => ({ ...thread(id, `2026-11-0${order + 1}T00:00:00Z`), projectId: id === 'b' ? 'p2' : 'p1' }))
    const projects = [{ id: 'p1', name: 'One', path: '/p1', createdAt: '2026-11-01T00:00:00Z', order: 0 }, { id: 'p2', name: 'Two', path: '/p2', createdAt: '2026-11-01T00:00:00Z', order: 1 }]
    useAppStore.setState({ projects, threads, threadFeedOrder: ['a', 'b', 'c'], activeThreadId: 'a' })
    const after = (view: 'projects' | 'threads') => { const ids = orderedThreadIds({ projects, threads, view, arranged: ['a', 'b', 'c'] }); return ids[(ids.indexOf('a') + 1) % ids.length] }
    // The two lists disagree on what comes after `a`.
    expect(after('projects')).not.toBe(after('threads'))
    for (const last of ['projects', 'threads'] as const) {
      useAppStore.setState({ activeThreadId: 'a' })
      useAppStore.getState().setThreadsSidebarView(last)
      useAppStore.getState().setThreadsSidebarView('chats')
      await selectAdjacentThread(1)
      expect(select).toHaveBeenLastCalledWith(after(last))
    }
  })
})

describe('a saved workspace is restored when its profile is activated', () => {
  const profile = 'tab-follow'
  afterEach(() => window.localStorage.removeItem(`mousse-profile-${profile}-workspace`))
  const saved: Array<[string, Record<string, unknown>, ReturnType<typeof pair>]> = [
    ['Chats tab with the thread workspace', { threadsSidebarView: 'chats', sidebarMode: 'projects' }, { threadsSidebarView: 'chats', sidebarMode: 'projects', lastThreadListView: 'projects' }],
    ['Threads tab with the Chats workspace', { threadsSidebarView: 'threads', sidebarMode: 'chats' }, { threadsSidebarView: 'threads', sidebarMode: 'chats', lastThreadListView: 'threads' }],
    ['an agreeing pair from before the list tab was remembered', { threadsSidebarView: 'chats', sidebarMode: 'chats' }, { threadsSidebarView: 'chats', sidebarMode: 'chats', lastThreadListView: 'projects' }],
    ['an agreeing pair with the list tab remembered', { threadsSidebarView: 'chats', sidebarMode: 'chats', lastThreadListView: 'threads' }, { threadsSidebarView: 'chats', sidebarMode: 'chats', lastThreadListView: 'threads' }]
  ]
  it.each(saved)('%s', (_name, workspace, expected) => {
    window.localStorage.setItem(`mousse-profile-${profile}-workspace`, JSON.stringify(workspace))
    useAppStore.getState().activateProfile(profile)
    expect(pair()).toEqual(expected)
  })
})

describe('the Automations exception', () => {
  it('a run opened from Chats shows its thread, and closing the page gives the Chats workspace and tab back', () => {
    onChats('threads')
    inboxPageOpened()
    openRun({ id: 'run-1', threadId: 't-old' })
    expect(useAppStore.getState()).toMatchObject({ activeThreadId: 't-old', sidebarMode: 'projects', threadsSidebarView: 'threads' })
    inboxPageClosed()
    expect(pair()).toMatchObject({ threadsSidebarView: 'chats', sidebarMode: 'chats' })
  })
})
