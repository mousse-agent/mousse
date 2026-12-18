// @vitest-environment jsdom
/**
 * What the owner sees of "use your threads": a step under a reply's "Worked for" for a thread it started ("Started
 * thread: <title>") whose Open shows that thread, and one line above a thread a bot started, "Started by <bot>", whose name opens the bot's
 * chat. How they look is checked in the real app (screenshots on the PR), not here.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setSidePanelSettings } from '../../src/renderer/lib/sidePanelSettings'
import { useSideThreadStore } from '../../src/renderer/stores/sideThreadStore'
import { ThreadStartedByBar } from '../../src/renderer/components/ThreadStartedByBar'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useBotsStore } from '../../src/renderer/stores/botsStore'
import { useChatsStore } from '../../src/renderer/stores/chatsStore'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = '2026-11-13T10:00:00.000Z'

describe('a bot\'s threads, as the owner sees them', () => {
  let root: Root
  let host: HTMLElement
  const select = vi.fn(async () => undefined)

  beforeEach(() => {
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    ;(window as unknown as { mousse: unknown }).mousse = { threads: { select } }
    select.mockClear()
    useChatsStore.setState({ activeBotId: 'b1', botThread: null })
    useAppStore.setState({ sidebarMode: 'chats', threadsSidebarOpen: false })
    setSidePanelSettings({ openBotThreadsInSidePanel: true, openSubagentsInSidePanel: true })
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useSideThreadStore.getState().clear()
    useChatsStore.setState(useChatsStore.getInitialState())
    useAppStore.setState(useAppStore.getInitialState())
    setSidePanelSettings({ openBotThreadsInSidePanel: true, openSubagentsInSidePanel: true })
  })

  it('a thread of another computer whose bot this device may not reach says "Started by a bot", never deleted, with nothing to open', () => {
    // As the other computer sends it to a device left out of the bot's Devices: no id, no launcher, no name.
    const hidden = { id: 'nod_desk:started', name: 'started', node: 'nod_desk', createdAt: NOW, updatedAt: NOW, startedByBot: { botId: '', name: 'a bot' } } as Thread
    // One it may reach: the bot is the other computer's, so it is not this one's list, and not deleted.
    const shown = { id: 'nod_desk:other', name: 'other', node: 'nod_desk', createdAt: NOW, updatedAt: NOW, startedByBot: { botId: 'b9', name: 'Keeper' } } as Thread
    useBotsStore.setState({ bots: [{ id: 'b1', name: 'Alpha', homeThreadId: 'bot-chat' } as BotSummary], loaded: true })
    useAppStore.setState({ threads: [hidden, shown], activeThreadId: hidden.id })
    act(() => root.render(createElement(ThreadStartedByBar)))
    expect(host.textContent).toBe('Started by a bot')
    expect(host.querySelector('button')).toBeNull()
    act(() => useAppStore.setState({ activeThreadId: shown.id }))
    expect(host.textContent).toBe('Started by Keeper')
  })
})
