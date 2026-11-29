// @vitest-environment jsdom
/**
 * The sidebar's tabs only swap its list. From a bot's chat the person can look at the Threads tab and the chat stays
 * open; from a thread they can look at the Chats tab and the thread stays open. The workspace changes when a row is
 * opened, and only what the workspace shows is marked as chosen in the list.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, Thread } from '../../src/shared/types'
import { fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/StartFromPullRequestDialog', () => ({ StartFromPullRequestDialog: () => null }))
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/OpenNetworkChatDialog', () => ({ OpenNetworkChatDialog: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

const at = '2026-11-30T10:00:00.000Z'
const projects: Project[] = [{ id: 'p1', name: 'Mousse', path: '/p/Mousse', createdAt: at, order: 0 }]
const threads: Thread[] = [{ id: 't1', name: 'Fix login', createdAt: at, updatedAt: at, order: 0, startedAt: at, projectId: 'p1' }]
const appInitial = useAppStore.getInitialState()
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

let root: Root
let host: HTMLElement
let fake: FakeBots

const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const click = async (element: Element | null) => { expect(element).toBeTruthy(); await act(async () => { (element as HTMLElement).click() }); await settle() }
const tab = (label: 'Threads' | 'Chats') => host.querySelector<HTMLButtonElement>(`[role="tab"][aria-label="${label}"]`)
const threadRow = () => host.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden]) button[data-thread-id="t1"]')
const botRow = () => host.querySelector<HTMLButtonElement>('button[aria-label="Message Alpha"]')
const workspace = () => {
  const app = useAppStore.getState()
  return { sidebarMode: app.sidebarMode, activeThreadId: app.activeThreadId, activeBotId: useChatsStore.getState().activeBotId }
}

/** The sidebar mounted on the window's state: thread `t1` selected, the bot Alpha listed, and the workspace given. */
async function mount(open: 'thread' | 'bot') {
  await act(async () => {
    useAppStore.setState({ projects, threads, threadActivity: {}, activeThreadId: 't1', threadsSidebarView: 'threads', lastThreadListView: 'threads', sidebarMode: 'projects' })
    useChatsStore.getState().activate('p1')
    useChatsStore.setState({ snapshot: { agents: [], chats: [], devices: [] } })
  })
  if (open === 'bot') await act(async () => { await useChatsStore.getState().openBot('b_alpha') })
  await act(async () => root.render(createElement(ThreadsSidebar)))
  await settle()
}

beforeEach(() => {
  localStorage.clear()
  fake = fakeBots()
  fake.bots = [summary('b_alpha', { name: 'Alpha' })]
  installPreload(fake, { threads: { select: vi.fn(async () => undefined) } })
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useAppStore.setState(appInitial, true)
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  localStorage.clear()
})

describe('switching the sidebar tab', () => {
  it('in a bot chat, the Threads tab shows the threads and the chat stays open until a thread is clicked', async () => {
    await mount('bot')
    expect(workspace()).toEqual({ sidebarMode: 'chats', activeThreadId: 't1', activeBotId: 'b_alpha' })
    expect(tab('Chats')?.getAttribute('aria-selected')).toBe('true')

    await click(tab('Threads'))
    expect(tab('Threads')?.getAttribute('aria-selected')).toBe('true')
    expect(workspace()).toEqual({ sidebarMode: 'chats', activeThreadId: 't1', activeBotId: 'b_alpha' })
    // The thread selected before the bot was opened is not on screen, so its row is not marked.
    expect(threadRow()?.getAttribute('aria-current')).toBeNull()

    await click(threadRow())
    expect(workspace()).toMatchObject({ sidebarMode: 'projects', activeThreadId: 't1' })
    expect(tab('Threads')?.getAttribute('aria-selected')).toBe('true')
    expect(threadRow()?.getAttribute('aria-current')).toBe('page')
  })

  it('in a thread, the Chats tab shows the bots and the thread stays open until a bot is clicked', async () => {
    await mount('thread')
    expect(threadRow()?.getAttribute('aria-current')).toBe('page')

    await click(tab('Chats'))
    expect(tab('Chats')?.getAttribute('aria-selected')).toBe('true')
    expect(workspace()).toEqual({ sidebarMode: 'projects', activeThreadId: 't1', activeBotId: null })
    expect(botRow()?.getAttribute('aria-current')).toBeNull()

    await click(botRow())
    expect(workspace()).toEqual({ sidebarMode: 'chats', activeThreadId: 't1', activeBotId: 'b_alpha' })
    expect(tab('Chats')?.getAttribute('aria-selected')).toBe('true')
    expect(botRow()?.getAttribute('aria-current')).toBe('true')
  })

  it('a bot left open is not marked while a thread is on screen', async () => {
    await mount('bot')
    await click(tab('Threads'))
    await click(threadRow())
    await click(tab('Chats'))
    expect(workspace()).toMatchObject({ sidebarMode: 'projects', activeBotId: 'b_alpha' })
    expect(botRow()?.getAttribute('aria-current')).toBeNull()
  })
})
