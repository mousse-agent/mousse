// @vitest-environment jsdom
/** In a bot's chat and in a Group, as in a thread, a toast sits above the message box, never over it. */
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { fakeBots, installPreload, message, summary } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }

// The composer's microphone pulls in audio worklets jsdom does not have.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { BotChatView } = await import('../../src/renderer/components/bots/BotChatView')
const { GroupConversation } = await import('../../src/renderer/components/groups/GroupConversation')
const { ToastHost, dismissToast, showToast } = await import('../../src/renderer/components/ui/Toast')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

const COMPOSER_HEIGHT = 100
let root: Root
let host: HTMLElement
const botsInitial = useBotsStore.getInitialState()

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  // jsdom lays nothing out: the message box is at the bottom of the window, as wide as the window.
  const rect = Element.prototype.getBoundingClientRect
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.classList.contains('chat-input-area')
      ? new DOMRect(0, window.innerHeight - COMPOSER_HEIGHT, window.innerWidth, COMPOSER_HEIGHT)
      : rect.call(this)
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  dismissToast()
  setBotsClient(null)
  useBotsStore.setState(botsInitial)
  vi.restoreAllMocks()
})

/** How far above the bottom of the window the toasts sit beside `view`. */
async function toastBottom(view: ReactElement): Promise<number> {
  await act(async () => root.render(createElement('div', null, view, createElement(ToastHost))))
  await act(async () => { showToast({ message: 'Path copied' }) })
  return parseFloat(document.querySelector<HTMLElement>('.ui-toaster')!.style.bottom)
}

it('sits above the message box of a bot’s chat', async () => {
  const bot = summary('b1', { name: 'Kai' })
  const fake = fakeBots()
  installPreload(fake)
  setBotsClient(fake.client)
  fake.bots = [bot]
  fake.chats.b1 = [message(1, { text: 'Hello' })]
  await act(async () => { await useBotsStore.getState().loadChat('b1') })
  expect(await toastBottom(createElement(BotChatView, { bot }))).toBeGreaterThan(COMPOSER_HEIGHT)
})

it('sits above the message box of a Group', async () => {
  const me = 'e'.repeat(32)
  const view = {
    group: { groupId: 'a'.repeat(32), name: 'Atlas', revision: '1', myMemberId: me, role: 'member', members: [{ memberId: me, name: 'Mina', role: 'member' }], bots: [], channels: [] },
    channel: { channelId: 'c'.repeat(32), name: 'general', adminsOnly: false }
  }
  const store = createStore(() => ({ drafts: new Map(), notKept: new Map(), revision: 0, live: 'off' as const }))
  const chat = {
    store, key: () => 'k', invalidate: vi.fn(), place: () => undefined, sent: () => undefined,
    keepPlace: vi.fn(), forgetDrafts: vi.fn(), edit: vi.fn(), send: vi.fn(),
    history: {
      store: createStore(() => ({ channels: new Map() })), open: vi.fn(async () => {}), restore: vi.fn(async () => {}), live: () => false, show: () => () => {},
      earlier: { store: createStore(() => ({ lists: new Map() })), state: () => undefined, more: () => false }
    },
    files: { store: createStore(() => ({ boxes: new Map(), offered: new Map() })), ask: vi.fn(async () => {}), shown: () => undefined },
    reactions: { store: createStore(() => ({ picks: new Map() })), react: vi.fn() },
    changes: { store: createStore(() => ({ waiting: new Map(), editing: new Map(), removed: new Map(), missed: new Map() })), fill: vi.fn(), left: vi.fn() },
    outbox: { store: createStore(() => ({ channels: new Map(), written: new Map() })), settle: vi.fn(), admit: vi.fn() }
  }
  expect(await toastBottom(createElement(GroupConversation, { chat: chat as never, view: view as never }))).toBeGreaterThan(COMPOSER_HEIGHT)
})
