// @vitest-environment jsdom
/**
 * Long messages in a bot chat collapse behind a "Show more" toggle and expand with "Show less" (BotMessageFold.tsx).
 * Covers owner messages, bot replies, messages from other bots, short messages, late-loading images, boundary
 * hysteresis, survival across re-renders/streaming, no flicker while streaming, Find reveal, and never clamping
 * held action cards.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AT, fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { botMessageRowId, botMessageRowText } from '../../src/shared/bots/personal/botMessages'
import { bringIntoView } from '../../src/renderer/chat/components/agent-elements/find/reveal'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/voice/VoiceSession', () => ({
  VoiceSession: class {
    async start() { return true }
    end() {}
  }
}))
vi.mock('../../src/renderer/chat/components/agent-elements/markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/chat/components/agent-elements/markdown')>()
  const { createElement: h } = await import('react')
  return {
    ...actual,
    Markdown: ({ content, className }: { content: string; className?: string }) =>
      h('div', { className }, content)
  }
})

const { BotChatView } = await import('../../src/renderer/components/bots/BotChatView')
const { BOT_MESSAGE_FOLD_HEIGHT, BOT_MESSAGE_FOLD_THRESHOLD } = await import('../../src/renderer/components/bots/BotMessageFold')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { clearBotLiveReplies, noteBotReply } = await import('../../src/renderer/stores/botLiveReplies')

let host: HTMLDivElement
let root: Root
let fake: FakeBots
const botsInitial = useBotsStore.getInitialState()

/** Height returned by `scrollHeight` on `.bot-message-fold-inner`, keyed by the owning `[data-message-id]`. */
const heights = new Map<string, number>()
let committing = false
let commitReads = 0
const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')

/** jsdom has no ResizeObserver: trigger all active observers via `fireResize()`. */
let observers: Array<{ callback: () => void; targets: Set<Element> }> = []
class FakeResizeObserver {
  private readonly entry: { callback: () => void; targets: Set<Element> }
  constructor(callback: () => void) {
    this.entry = { callback, targets: new Set() }
    observers.push(this.entry)
  }
  observe(target: Element) { this.entry.targets.add(target) }
  unobserve(target: Element) { this.entry.targets.delete(target) }
  disconnect() { this.entry.targets.clear() }
}
const fireResize = () => act(() => {
  for (const entry of observers) if (entry.targets.size > 0) entry.callback()
})

const bot = summary('b1', { name: 'UIeeyyy', description: 'Keeps chat tidy.' })
const article = (id: string) => host.querySelector<HTMLElement>(`article[data-message-id="${id}"]`)!
const foldBody = (id: string) => article(id).querySelector<HTMLElement>('.bot-message-fold-body')
const foldInner = (id: string) => article(id).querySelector<HTMLElement>('.bot-message-fold-inner')
const foldToggle = (id: string) => article(id).querySelector<HTMLButtonElement>('.bot-message-fold-toggle')

async function mountChat(activeBot = bot) {
  fake.bots = [activeBot]
  await act(async () => {
    useBotsStore.getState().activate('p1')
    await useBotsStore.getState().refresh()
    await useBotsStore.getState().loadChat(activeBot.id)
  })
  committing = true
  try {
    await act(async () => { root.render(createElement(BotChatView, { bot: activeBot })) })
  } finally {
    committing = false
  }
  fireResize()
}

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  heights.clear()
  observers = []
  commitReads = 0
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.classList.contains('bot-message-fold-inner')) return 0
      if (committing) commitReads += 1
      const id = this.closest<HTMLElement>('article[data-message-id]')?.getAttribute('data-message-id')
      return id ? (heights.get(id) ?? 0) : 0
    }
  })
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  fake = fakeBots()
  installPreload(fake, { app: { setViewedBot: vi.fn(async () => undefined) } })
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setBotsClient(null)
  clearBotLiveReplies()
  useBotsStore.setState(botsInitial)
})

describe('long messages in bot chat', () => {
  it('folds tall owner and bot messages behind "Show more" / "Show less" and leaves short ones unchanged', async () => {
    fake.chats.b1 = [
      message(1, { id: 'owner-long', author: 'owner', text: 'Long owner prompt' }),
      message(2, { id: 'bot-long', author: 'bot', text: 'Long bot reply' }),
      message(3, { id: 'owner-short', author: 'owner', text: 'Short owner note' }),
      message(4, { id: 'bot-borderline', author: 'bot', text: 'Just below threshold' })
    ]
    heights.set('owner-long', BOT_MESSAGE_FOLD_THRESHOLD + 80)
    heights.set('bot-long', BOT_MESSAGE_FOLD_THRESHOLD)
    heights.set('owner-short', 48)
    heights.set('bot-borderline', BOT_MESSAGE_FOLD_THRESHOLD - 1)

    await mountChat()

    // Never reads height synchronously during React commit.
    expect(commitReads).toBe(0)

    for (const id of ['owner-long', 'bot-long']) {
      const body = foldBody(id)!
      const toggle = foldToggle(id)!
      expect(body.classList.contains('is-folded')).toBe(true)
      expect(toggle.textContent).toBe('Show more')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(toggle.getAttribute('aria-controls')).toBe(body.id)

      act(() => toggle.click())
      expect(body.classList.contains('is-folded')).toBe(false)
      expect(toggle.textContent).toBe('Show less')
      expect(toggle.getAttribute('aria-expanded')).toBe('true')

      act(() => toggle.click())
      expect(body.classList.contains('is-folded')).toBe(true)
      expect(toggle.textContent).toBe('Show more')
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
    }

    // Short and just-below-threshold messages stay whole with no toggle button.
    for (const id of ['owner-short', 'bot-borderline']) {
      expect(foldBody(id)?.classList.contains('is-folded')).toBe(false)
      expect(foldToggle(id)).toBeNull()
    }
  })

  it('folds long messages from other bots while keeping the sender header outside the fold', async () => {
    const sender = summary('other-bot', { name: 'Coxy' })
    const rowId = botMessageRowId('other-bot', '11111111-1111-1111-1111-111111111111')
    fake.bots = [bot, sender]
    fake.chats.b1 = [
      message(1, { id: rowId, author: 'bot', text: botMessageRowText('Coxy', 'Very long relayed report from Coxy') }),
      message(2, { id: 'o1', author: 'owner', text: 'Got it' })
    ]
    heights.set(rowId, BOT_MESSAGE_FOLD_THRESHOLD + 120)
    heights.set('o1', 40)

    await act(async () => {
      await useBotsStore.getState().refresh()
      await useBotsStore.getState().loadChat(bot.id)
      root.render(createElement(BotChatView, { bot }))
    })
    fireResize()

    // Open the folded exchange row first.
    const exchangeBtn = host.querySelector<HTMLButtonElement>('.bot-exchange-line button')!
    act(() => exchangeBtn.click())
    fireResize()

    const senderHeader = article(rowId).querySelector('.bot-from-name')!
    expect(senderHeader.textContent).toBe('Coxy')
    expect(foldBody(rowId)!.contains(senderHeader)).toBe(false)
    expect(foldBody(rowId)!.classList.contains('is-folded')).toBe(true)
    expect(foldToggle(rowId)!.textContent).toBe('Show more')
  })

  it('refolds when a late-loading image grows the message and unfolds when widening makes it fit', async () => {
    fake.chats.b1 = [message(1, { id: 'img-msg', author: 'bot', text: 'Caption with late image' })]
    heights.set('img-msg', 220)
    await mountChat()

    expect(foldBody('img-msg')!.classList.contains('is-folded')).toBe(false)
    expect(foldToggle('img-msg')).toBeNull()

    // An image finishes loading inside the body and grows its rendered height past the threshold.
    const img = document.createElement('img')
    foldInner('img-msg')!.append(img)
    heights.set('img-msg', BOT_MESSAGE_FOLD_THRESHOLD + 140)
    act(() => { img.dispatchEvent(new Event('load')) })

    expect(foldBody('img-msg')!.classList.contains('is-folded')).toBe(true)
    expect(foldToggle('img-msg')!.textContent).toBe('Show more')

    // Hysteresis: a small height nudge between foldHeight and threshold does not flicker it back open.
    heights.set('img-msg', BOT_MESSAGE_FOLD_HEIGHT + 24)
    fireResize()
    expect(foldBody('img-msg')!.classList.contains('is-folded')).toBe(true)

    // Widening the window so content fits within BOT_MESSAGE_FOLD_HEIGHT removes the fold cleanly.
    heights.set('img-msg', BOT_MESSAGE_FOLD_HEIGHT)
    fireResize()
    expect(foldBody('img-msg')!.classList.contains('is-folded')).toBe(false)
    expect(foldToggle('img-msg')).toBeNull()
  })

  it('keeps expanded state across re-renders and live streaming, and never folds a message while it is streaming', async () => {
    fake.chats.b1 = [
      message(1, { id: 'earlier', author: 'bot', text: 'Earlier tall reply' })
    ]
    heights.set('earlier', BOT_MESSAGE_FOLD_THRESHOLD + 200)
    await mountChat()

    // Expand the earlier reply.
    act(() => foldToggle('earlier')!.click())
    expect(foldToggle('earlier')!.textContent).toBe('Show less')
    expect(foldToggle('earlier')!.getAttribute('aria-expanded')).toBe('true')

    // Now the bot starts streaming a long live reply.
    const workingBot = summary('b1', {
      name: 'UIeeyyy',
      state: 'working',
      chat: { activationId: 'act-1' }
    })
    await act(async () => {
      noteBotReply({ botId: 'b1', activationId: 'act-1', messageId: 'live-1', text: 'Streaming line '.repeat(80), done: false })
      root.render(createElement(BotChatView, { bot: workingBot }))
    })
    fireResize()

    // The live streaming bubble never shows a fold toggle or flickers while streaming.
    const liveArticle = host.querySelector('article.bot-turn')!
    expect(liveArticle).toBeTruthy()
    expect(liveArticle.querySelector('.bot-message-fold-toggle')).toBeNull()
    expect(liveArticle.querySelector('.bot-message-fold-body.is-folded')).toBeNull()

    // The earlier message's expanded state survived the streaming re-renders.
    expect(foldBody('earlier')!.classList.contains('is-folded')).toBe(false)
    expect(foldToggle('earlier')!.textContent).toBe('Show less')
    expect(foldToggle('earlier')!.getAttribute('aria-expanded')).toBe('true')

    // Once streaming ends and the message posts, it settles and folds cleanly once.
    heights.set('posted-1', BOT_MESSAGE_FOLD_THRESHOLD + 200)
    await act(async () => {
      clearBotLiveReplies()
      fake.emit.message('b1', message(2, { id: 'posted-1', author: 'bot', activationId: 'act-1', text: 'Final long reply' }))
      root.render(createElement(BotChatView, { bot }))
    })
    fireResize()

    expect(foldBody('posted-1')!.classList.contains('is-folded')).toBe(true)
    expect(foldToggle('posted-1')!.textContent).toBe('Show more')
    // Earlier expanded message is STILL expanded.
    expect(foldBody('earlier')!.classList.contains('is-folded')).toBe(false)
    expect(foldToggle('earlier')!.textContent).toBe('Show less')
  })

  it('opens a folded message when Find lands on a match inside it', async () => {
    fake.chats.b1 = [message(1, { id: 'find-me', author: 'bot', text: 'needle in a long reply' })]
    heights.set('find-me', BOT_MESSAGE_FOLD_THRESHOLD + 100)
    await mountChat()

    expect(foldBody('find-me')!.classList.contains('is-folded')).toBe(true)
    const markdown = article('find-me').querySelector('.bot-markdown')!
    const textNode = markdown.firstChild as Text
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 'needle'.length)
    range.getBoundingClientRect = () => ({ top: 450, bottom: 468, left: 0, right: 40, width: 40, height: 18, x: 0, y: 450, toJSON: () => ({}) }) as DOMRect

    act(() => bringIntoView(range, { container: host, onProgrammaticScroll: () => {} }))

    expect(foldBody('find-me')!.classList.contains('is-folded')).toBe(false)
    expect(foldToggle('find-me')!.textContent).toBe('Show less')
  })

  it('never folds held action cards', async () => {
    fake.chats.b1 = [
      message(1, {
        id: 'act-card',
        author: 'bot',
        text: '',
        action: {
          actionId: 'c1',
          digest: 'd1',
          serverName: 'Gmail',
          title: 'Send email',
          args: { to: 'alex@example.com', body: 'Hello' },
          hasHiddenValues: false,
          status: 'open',
          askedAt: AT
        }
      })
    ]
    heights.set('act-card', BOT_MESSAGE_FOLD_THRESHOLD + 200)
    await mountChat()

    expect(foldBody('act-card')).toBeNull()
    expect(foldToggle('act-card')).toBeNull()
  })
})
