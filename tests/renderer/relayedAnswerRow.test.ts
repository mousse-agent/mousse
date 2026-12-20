// @vitest-environment jsdom
/**
 * An owner's answer a bot relayed (docs/plans/owner-answer-relay.md), as the thread's chat and the bot's chat show it: the
 * thread's answered-question row with the exact words, who gave them and where, an Open in chat link to that message,
 * and "Forgotten" once the owner forgot it; and the bot's bubble naming the thread its question is from.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openBotMessage, takeBotMessage } from '../../src/renderer/lib/botMessageLink'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useChatsStore } from '../../src/renderer/stores/chatsStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('a relayed owner answer in the thread', () => {
  // The message waits only for the open that asked for it, once that chat is shown.
  it('leaves no message waiting when the person keeps the chat they are on, or a later open overtakes it', async () => {
    useChatsStore.setState({ activeBotId: 'b9', openBot: vi.fn(async () => undefined) })
    await act(async () => { await openBotMessage('b1', 'bm_3') })
    expect(takeBotMessage('b1')).toBeUndefined()
    const prevSidebarMode = useAppStore.getState().sidebarMode
    let accept!: () => void
    useChatsStore.setState({
      openBot: vi.fn((botId: string) => new Promise<void>((done) => {
        accept = () => {
          useAppStore.setState({ sidebarMode: 'chats' })
          useChatsStore.setState({ activeBotId: botId })
          done()
        }
      }))
    })
    try {
      const first = openBotMessage('b1', 'bm_4')
      const earlier = accept
      const second = openBotMessage('b2', 'bm_5')
      await act(async () => { earlier(); await first })
      expect(takeBotMessage('b1')).toBeUndefined()
      await act(async () => { accept(); await second })
      expect(takeBotMessage('b2')).toBe('bm_5')
    } finally {
      useAppStore.setState({ sidebarMode: prevSidebarMode })
    }
  })
})
