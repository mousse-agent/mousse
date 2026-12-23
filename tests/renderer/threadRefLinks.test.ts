// @vitest-environment jsdom
/**
 * Copy link and a click on a reference link in the window (`docs/plans/computer-ids.md`, slice 6): the copied link is
 * the service's `cmp_` reference, and a click opens what `resolve` says, or shows its sentence, never "not connected".
 * Old plain and `nod_` links open as before. A thread opened from a link or a bot's step keeps the list the person picked
 * (Projects or Threads); from Chats, the sidebar goes back to the list used last (`lastThreadListView`).
 */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/ui/Toast', () => ({ showToast: vi.fn() }))

import { BotSteps } from '../../src/renderer/components/bots/BotSteps'
import { showToast } from '../../src/renderer/components/ui/Toast'
import { confirmNavigation } from '../../src/renderer/services/navigationGuards'
import { openLinkedThread } from '../../src/renderer/utils/chatLinks'
import { openChatReference } from '../../src/renderer/components/ReferencePill'
import { copyThreadReference } from '../../src/renderer/lib/threadReference'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread } from '../../src/shared/types'

const at = '2026-12-15T10:00:00.000Z'
const thread = (id: string): Thread => ({ id, name: `Thread ${id}`, createdAt: at, updatedAt: at, order: 0, startedAt: at })
const PAIRING = `nod_${'p'.repeat(26)}`

let request: ReturnType<typeof vi.fn>
let get: ReturnType<typeof vi.fn>
let written: string[]
const { threads, activeThreadId, sidebarMode, threadsSidebarView, lastThreadListView } = useAppStore.getState()
const initial = { threads, activeThreadId, sidebarMode, threadsSidebarView, lastThreadListView }

beforeEach(() => {
  written = []
  request = vi.fn()
  get = vi.fn(async () => null)
  const select = vi.fn(async (threadId: string) => useAppStore.getState().applyThreadView({ threadId, messages: [], agents: [], tasks: [] }))
  ;(window as unknown as { mousse: unknown }).mousse = { threads: { select, get }, platformRequest: { request }, platform: 'linux' }
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { written.push(text) } }, configurable: true })
  useAppStore.setState({ threads: [thread('t1'), thread('t2')], activeThreadId: 't1', sidebarMode: 'projects' })
  vi.mocked(showToast).mockClear()
})
afterEach(() => useAppStore.setState(initial))

describe('Copy link', () => {
  it('names a thread of another computer by the window’s id for it, and keeps the old link when the service can’t say', async () => {
    request.mockRejectedValue(new Error('older service'))
    await copyThreadReference('t9', PAIRING)
    expect(request).toHaveBeenCalledWith('refs.threadLink', { thread: `${PAIRING}:t9` })
    expect(written).toEqual([`mousse://thread/${PAIRING}:t9`])
  })
})

describe('a reference pill in a message another computer sent', () => {
  it('opens the thread its reference resolves to here', async () => {
    const ref = `cmp_${'a'.repeat(26)}:t2`
    request.mockResolvedValue({ threadId: 't2' })
    openChatReference({ id: 'r', kind: 'thread', title: 'T', threadId: ref })
    await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() })
    expect(request).toHaveBeenCalledWith('refs.openThread', { ref })
    expect(useAppStore.getState().activeThreadId).toBe('t2')
  })
})

/** Clicks a bot step's Open for a thread the bot messaged (not one it started, which may open beside its chat). */
function openFromBotStep(threadId: string): void {
  const host = document.createElement('div')
  const root = createRoot(host)
  act(() => root.render(createElement(BotSteps, { botId: 'bot-1', chips: [{ icon: 'edit', text: 'messaged thread', thread: threadId }] })))
  act(() => host.querySelector<HTMLButtonElement>('.bot-step-open')!.click())
  act(() => root.unmount())
}

const sidebar = () => {
  const { sidebarMode, threadsSidebarView, lastThreadListView } = useAppStore.getState()
  return { sidebarMode, threadsSidebarView, lastThreadListView }
}
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() })

describe.each([
  ['a thread link', (threadId: string) => openLinkedThread(threadId)],
  ["a bot step's Open", openFromBotStep]
])('Opening a thread from %s', (_, open) => {
  it.each([
    // Where the person is: the workspace, the sidebar's tab and the list they picked last; the list it shows after.
    ['from a thread, on the Threads list', 'projects', 'threads', 'threads', 't2', 'threads'],
    ['from a thread, on the Projects list', 'projects', 'projects', 'projects', 't2', 'projects'],
    ['from a bot chat, Threads picked last', 'chats', 'chats', 'threads', 't2', 'threads'],
    ['from a bot chat, Projects picked last', 'chats', 'chats', 'projects', 't2', 'projects'],
    ['the thread already open, on the Threads list', 'projects', 'threads', 'threads', 't1', 'threads']
  ] as const)('keeps the list the person picked (%s)', async (_, sidebarMode, threadsSidebarView, lastThreadListView, threadId, shown) => {
    useAppStore.setState({ sidebarMode, threadsSidebarView, lastThreadListView })
    open(threadId)
    await settle()
    expect(useAppStore.getState().activeThreadId).toBe(threadId)
    expect(sidebar()).toEqual({ sidebarMode: 'projects', threadsSidebarView: shown, lastThreadListView })
    useAppStore.setState({ threadActivity: {} })
    expect(sidebar()).toEqual({ sidebarMode: 'projects', threadsSidebarView: shown, lastThreadListView })
  })

  it('changes nothing when the navigation guard says no', async () => {
    useAppStore.setState({ sidebarMode: 'chats', threadsSidebarView: 'chats', lastThreadListView: 'threads' })
    vi.mocked(confirmNavigation).mockResolvedValueOnce(false)
    open('t2')
    await settle()
    expect(sidebar()).toEqual({ sidebarMode: 'chats', threadsSidebarView: 'chats', lastThreadListView: 'threads' })
  })
})
