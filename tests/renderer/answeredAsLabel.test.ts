// @vitest-environment jsdom
/**
 * A thread answered as a bot (`Thread.answeredAs`: a Quick chat, Meeting notes), as the owner sees it: the line above the
 * thread names the bot ("Quick chat with Mousse"), its row in the sidebar carries a small tag, and the sidebar's filter
 * finds it by the bot. A device outside the bot's Reach gets the thread without the field, and sees an ordinary thread.
 * The filter's rules are in threadFilter.test.ts; the palette's in commandPaletteRanking.test.ts.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Thread } from '../../src/shared/types'
import type { BotSummary } from '../../src/shared/bots/personal/chat'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/StartFromPullRequestDialog', () => ({ StartFromPullRequestDialog: () => null }))
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { ThreadStartedByBar } = await import('../../src/renderer/components/ThreadStartedByBar')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useThreadFilterStore } = await import('../../src/renderer/stores/threadFilterStore')

const at = '2026-11-30T10:00:00.000Z'
const thread = (id: string, name: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name, createdAt: at, updatedAt: at, order: 0, startedAt: at, ...over })
const mousse = { id: 'b1', name: 'Mousse', homeThreadId: 'mousse-chat', look: { colour: 'blue', accessory: 'none' } } as BotSummary
const quickChat = thread('q1', 'Weather for Saturday', { answeredAs: { botId: 'b1', name: 'Mousse', kind: 'quick_chat' } })
const notes = thread('n1', 'Standup', { answeredAs: { botId: 'b2', name: 'Meeting notes', kind: 'meeting_notes' } })
const plain = thread('p1', 'Fix steer after the answer')

function preload(): unknown {
  const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => undefined)
  const group = () => new Proxy({}, { get: (_target, key: string) => call(key) })
  return new Proxy({ git: {} } as Record<string, unknown>, { get: (target, key: string) => target[key] ?? group() })
}

const appKeys = ['projects', 'threads', 'threadActivity', 'activeThreadId', 'threadsSidebarView', 'sidebarMode'] as const
const appOriginal = Object.fromEntries(appKeys.map((key) => [key, useAppStore.getInitialState()[key]]))
const botsOriginal = useBotsStore.getInitialState()
const filterOriginal = useThreadFilterStore.getInitialState()

let root: Root
let host: HTMLElement

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = preload()
  useBotsStore.setState({ bots: [mousse], loaded: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(appOriginal)
  useBotsStore.setState(botsOriginal)
  useThreadFilterStore.setState(filterOriginal, true)
  vi.restoreAllMocks()
})

describe('the line above a thread answered as a bot', () => {
  const open = (active: Thread, threads: Thread[] = [quickChat, notes, plain, active]) => {
    useAppStore.setState({ threads, activeThreadId: active.id })
    act(() => root.render(createElement(ThreadStartedByBar)))
  }

  it('says "Quick chat with" the bot, whose name opens its chat', () => {
    const openBot = vi.spyOn(useChatsStore.getState(), 'openBot').mockResolvedValue(undefined)
    open(quickChat)
    expect(host.textContent).toBe('Quick chat with Mousse')
    act(() => host.querySelector('button')!.click())
    expect(openBot).toHaveBeenCalledWith('b1')
  })

  it('names the bot as it is now, and as it was once the bot is deleted', () => {
    useBotsStore.setState({ bots: [{ ...mousse, name: 'Moose' }], loaded: true })
    open(quickChat)
    expect(host.textContent).toBe('Quick chat with Moose')
    act(() => useBotsStore.setState({ bots: [], loaded: true }))
    expect(host.textContent).toBe('Quick chat with Mousse (deleted)')
    expect(host.querySelector('button')).toBeNull()
  })

  it('says "Meeting notes by" the bot that wrote them', () => {
    useBotsStore.setState({ bots: [mousse, { ...mousse, id: 'b2', name: 'Meeting notes', homeThreadId: 'notes-chat' }], loaded: true })
    open(notes)
    expect(host.textContent).toBe('Meeting notes by Meeting notes')
  })

  it("names another computer's bot as this device lists it, which opens its chat; as it was, never deleted, when it is not listed", () => {
    const openBot = vi.spyOn(useChatsStore.getState(), 'openBot').mockResolvedValue(undefined)
    // That computer's bot b1, as this computer's Bots list names it (`bots.remote.list`), renamed since.
    useBotsStore.setState({ bots: [mousse, { ...mousse, id: 'mac:b1', name: 'Mac Mousse', homeThreadId: 'mac:mousse-chat' }], loaded: true })
    open({ ...quickChat, id: 'mac:q1', node: 'mac' })
    expect(host.textContent).toBe('Quick chat with Mac Mousse')
    act(() => host.querySelector('button')!.click())
    expect(openBot).toHaveBeenCalledWith('mac:b1')
    act(() => useBotsStore.setState({ bots: [mousse], loaded: true }))
    expect(host.textContent).toBe('Quick chat with Mousse')
    expect(host.querySelector('button')).toBeNull()
  })

  it('shows nothing for a thread without the label, as a device outside the bot\'s Reach gets it', () => {
    const { answeredAs: _hidden, ...unlabelled } = quickChat
    open(unlabelled as Thread, [unlabelled as Thread])
    expect(host.textContent).toBe('')
  })
})

describe('a thread answered as a bot in the sidebar', () => {
  const show = (view: 'projects' | 'threads', threads: Thread[] = [quickChat, notes, plain]) => {
    useAppStore.setState({ projects: [], threads, threadActivity: {}, activeThreadId: null, threadsSidebarView: view, sidebarMode: view })
    act(() => root.render(createElement(ThreadsSidebar)))
  }
  const panel = () => host.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!
  const row = (id: string) => panel().querySelector<HTMLElement>(`button[data-thread-id="${id}"]`)
  // The tag: its words on the row, and the bot named in its tooltip.
  const tagOf = (id: string, line: string) => row(id)?.querySelector(`[title="${line}"]`)
  const labelled = (id: string) => /Quick chat|Meeting notes/.test(row(id)?.textContent ?? '')
  // The text of an element without the parts that match `skip`.
  const textWithout = (element: Element | null | undefined, skip: string) => {
    const copy = element?.cloneNode(true) as Element | undefined
    copy?.querySelectorAll(skip).forEach((part) => part.remove())
    return copy?.textContent
  }
  // What shows on screen (no screen-reader-only text), and what a screen reader reads (nothing it is told to skip).
  const shown = (element: Element | null | undefined) => textWithout(element, '.sr-only')
  const spoken = (element: Element | null | undefined) => textWithout(element, '[aria-hidden="true"]')
  const listed = () => [...panel().querySelectorAll<HTMLElement>('button[data-thread-id]')].map((entry) => entry.dataset.threadId)

  it.each(['threads', 'projects'] as const)('carries a "Quick chat" or "Meeting notes" tag naming the bot in its tooltip, in the %s tab; an ordinary thread none', (view) => {
    show(view)
    // The Projects tab lists them under "No project", which opens on a click.
    if (view === 'projects') act(() => host.querySelector<HTMLElement>('.threads-sidebar-other-threads .threads-sidebar-project-toggle')!.click())
    expect(shown(tagOf('q1', 'Quick chat with Mousse'))).toBe('Quick chat')
    expect(shown(tagOf('n1', 'Meeting notes by Meeting notes'))).toBe('Meeting notes')
    // A screen reader hears the bot's name as part of the row.
    expect(spoken(row('q1'))).toContain('Quick chat with Mousse')
    expect(spoken(row('n1'))).toContain('Meeting notes by Meeting notes')
    expect(row('p1')).not.toBeNull()
    expect(labelled('p1')).toBe(false)
  })

  it('has no tag when the label was not sent to this device', () => {
    const { answeredAs: _hidden, ...unlabelled } = quickChat
    show('threads', [unlabelled as Thread])
    expect(row('q1')).not.toBeNull()
    expect(labelled('q1')).toBe(false)
  })

  it("is listed when the filter is set to its bot, and when the bot's name is typed", () => {
    show('threads')
    act(() => useThreadFilterStore.getState().setBot('b1'))
    expect(listed()).toEqual(['q1'])
    act(() => {
      useThreadFilterStore.getState().setBot(null)
      useThreadFilterStore.getState().setQuery('mousse')
    })
    expect(listed()).toEqual(['q1'])
  })
})
