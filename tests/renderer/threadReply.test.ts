// @vitest-environment jsdom
/**
 * Reply in a thread (#1049), through the chat a person uses (OrchestratorChat with its real transcript and composer,
 * the bridge stubbed): Reply on a message puts its opening above the composer, Escape and × cancel it, the reply stays
 * with the thread, and the message sent starts with its quote.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { createTurnActions, TurnActionsContext } from '../../src/renderer/chat/components/agent-elements/turn-actions'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { replyOpening, resetComposerRepliesForTest } from '../../src/renderer/lib/composerReply'
import { QUOTE_HIGHLIGHT_NAME, QUOTE_SHOWN_CLASS } from '../../src/renderer/chat/components/agent-elements/quote-jump'
import { useChatNavigationStore } from '../../src/renderer/stores/chatNavigationStore'
import type { ChatMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const ANSWER = 'The deploy script reads the wrong region. Change it in deploy.yml.'

let root: Root
let host: HTMLElement
let orchestrator: Record<string, unknown>
let threads: Record<string, unknown>

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        if (key.startsWith('on')) return () => () => undefined
        return () => pending()
      }
    })
  const sections: Record<string, unknown> = {
    orchestrator: section(orchestrator),
    threads: section(threads),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    queue: section({ list: async () => [] })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const composer = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!
const bar = () => host.querySelector<HTMLElement>('.composer-reply')
const barText = () => bar()?.querySelector('.composer-reply-text')?.textContent
const replyOn = (row: 'prompt' | 'answer') =>
  host.querySelector<HTMLButtonElement>(`${row === 'prompt' ? '[data-prompt-id="u-1"]' : '[class~="group/assistant-turn"]'} button[aria-label="Reply"]`)
const sent = () => (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls as Array<[string, { content: string }]>

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), text)
    composer().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function press(key: string): Promise<void> {
  await act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
}

async function openThread(): Promise<void> {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  localStorage.clear()
  resetComposerRepliesForTest()
  orchestrator = { isTurnActive: vi.fn(async () => false) }
  threads = {}
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  // A thread with one finished turn: the person's prompt and the agent's answer.
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {}, stopRequests: {},
    turnStates: { 'thread-a': { threadId: 'thread-a', phase: 'completed', turnId: 'run-1', updatedAt: now } } as never,
    activeThreadId: 'thread-a',
    composerDrafts: {},
    threads: [
      { id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0 },
      { id: 'thread-b', name: 'B', createdAt: now, updatedAt: now, startedAt: now, order: 1 }
    ] as never,
    messages: [
      { id: 'u-1', role: 'user', content: 'Fix the staging deploy', timestamp: now, turnId: 'run-1' },
      { id: 'a-1', role: 'assistant', content: ANSWER, timestamp: now, turnId: 'run-1' }
    ] as never
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('Reply in a thread', () => {
  it("puts the agent's answer above the composer, focused, and the message sent starts with its quote", async () => {
    orchestrator.sendToThread = vi.fn(async () => ({ accepted: true }))
    await openThread()
    expect(bar()).toBeNull()

    await act(async () => replyOn('answer')!.click())
    expect(barText()).toBe(ANSWER)
    expect(document.activeElement).toBe(composer())

    await type('Which region should it read?')
    await press('Enter')
    await settle()
    expect(sent()).toHaveLength(1)
    expect(sent()[0]![1].content).toBe(`> ${ANSWER}\n\nWhich region should it read?`)
    expect(bar()).toBeNull()
  })

  it("replies to the person's own message too, one message at a time; Escape and × cancel and keep the words", async () => {
    await openThread()
    await act(async () => replyOn('prompt')!.click())
    expect(barText()).toBe('Fix the staging deploy')

    await act(async () => replyOn('answer')!.click())
    expect(host.querySelectorAll('.composer-reply')).toHaveLength(1)
    expect(barText()).toBe(ANSWER)

    await type('Which region?')
    await press('Escape')
    expect(bar()).toBeNull()
    expect(composer().value).toBe('Which region?')

    await act(async () => replyOn('prompt')!.click())
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Cancel reply"]')!.click())
    expect(bar()).toBeNull()
    expect(composer().value).toBe('Which region?')
  })

  it('cancels the reply before Escape clears a prompt Up brought back', async () => {
    await openThread()
    await press('ArrowUp')
    expect(composer().value).toBe('Fix the staging deploy')
    await act(async () => replyOn('answer')!.click())

    await press('Escape')
    expect(bar()).toBeNull()
    expect(composer().value).toBe('Fix the staging deploy')
    // With no reply, Escape clears the prompt Up brought back, as before.
    await press('Escape')
    expect(composer().value).toBe('')
  })

  it('stays with its thread across a thread switch', async () => {
    await openThread()
    await act(async () => replyOn('answer')!.click())
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => useAppStore.setState({ activeThreadId: 'thread-b', messages: [] as never }))
    await settle()
    expect(bar()).toBeNull()
    await act(async () => useAppStore.setState({
      activeThreadId: 'thread-a',
      messages: [
        { id: 'u-1', role: 'user', content: 'Fix the staging deploy', timestamp: new Date().toISOString(), turnId: 'run-1' },
        { id: 'a-1', role: 'assistant', content: ANSWER, timestamp: new Date().toISOString(), turnId: 'run-1' }
      ] as never
    }))
    await settle()
    expect(barText()).toBe(ANSWER)
  })

  it('comes back with the words when the message is refused', async () => {
    orchestrator.sendToThread = vi.fn(async () => { throw new Error('The thread was deleted') })
    await openThread()
    await act(async () => replyOn('answer')!.click())
    await type('Which region?')
    await press('Enter')
    await settle()
    expect(sent()[0]![1].content.startsWith(`> ${ANSWER}\n\n`)).toBe(true)
    expect(composer().value).toBe('Which region?')
    expect(barText()).toBe(ANSWER)
  })

  it('shows the replied message when its quote is clicked: it blinks twice, as a quote in a sent message does', async () => {
    await openThread()
    await act(async () => replyOn('answer')!.click())
    await act(async () => bar()!.querySelector<HTMLButtonElement>('button.composer-reply-quote')!.click())
    // The transcript centres the message over animation frames before it highlights it, so wait for the highlight
    // rather than a count of timer ticks (which pass much faster than frames on Linux).
    await vi.waitFor(() => expect(host.querySelector('[data-message-id="a-1"]')?.classList.contains(QUOTE_SHOWN_CLASS)).toBe(true))
  })
})

describe('A quote in a sent message', () => {
  const highlights = new Map<string, { ranges: Range[] }>()
  const firstTurn = (at: string) => [
    { id: 'u-1', role: 'user', content: 'Fix the staging deploy', timestamp: at, turnId: 'run-1' },
    { id: 'a-1', role: 'assistant', content: ANSWER, timestamp: at, turnId: 'run-1' }
  ]
  /** The thread with a second turn whose message quotes `quote`; only that turn is loaded when `paged`. */
  async function quoting(quote: string, { paged = false } = {}): Promise<void> {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const now = Date.now()
    const at = (seconds: number) => new Date(now - 60_000 + seconds * 1000).toISOString()
    const second = [
      { id: 'u-2', role: 'user', content: `> ${quote}\n\nWhich one?`, timestamp: at(10), turnId: 'run-2' },
      { id: 'a-2', role: 'assistant', content: 'The one in deploy.yml.', timestamp: at(11), turnId: 'run-2' }
    ]
    useAppStore.setState({
      turnStates: { 'thread-a': { threadId: 'thread-a', phase: 'completed', turnId: 'run-2', updatedAt: at(11) } } as never,
      messages: (paged ? second : [...firstTurn(at(0)), ...second]) as never,
      earlierByThread: paged ? { 'thread-a': { before: 'u-2' } } as never : {}
    })
  }
  const pill = () => host.querySelector<HTMLButtonElement>('[data-message-id="u-2"] button.sent-quote-pill')
  const answer = () => host.querySelector('[data-message-id="a-1"]')
  const lit = () => [...host.querySelectorAll(`.${QUOTE_SHOWN_CLASS}`)].map((element) => element.getAttribute('data-message-id'))

  beforeEach(() => {
    highlights.clear()
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal('Highlight', class {
      ranges: Range[]
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
    })
  })

  it('of a whole answer: its pill takes the reader to the answer, which blinks', async () => {
    await quoting(replyOpening(ANSWER))
    await openThread()
    await act(async () => pill()!.click())
    await vi.waitFor(() => expect(answer()?.classList.contains(QUOTE_SHOWN_CLASS)).toBe(true))
    // The whole message is what was quoted: no words in it are picked out.
    expect(highlights.has(QUOTE_HIGHLIGHT_NAME)).toBe(false)
  })

  it('of selected words: the answer blinks and the quoted words in it light up', async () => {
    await quoting('reads the wrong region')
    await openThread()
    await act(async () => pill()!.click())
    await vi.waitFor(() => expect(answer()?.classList.contains(QUOTE_SHOWN_CLASS)).toBe(true))
    expect(highlights.get(QUOTE_HIGHLIGHT_NAME)?.ranges.map(String)).toEqual(['reads the wrong region'])
    expect(lit()).toEqual(['a-1'])
  })

  it('whose message is gone shows nothing and leaves nothing waiting; the next quote still works', async () => {
    await quoting('words nobody wrote')
    await openThread()
    await act(async () => pill()!.click())
    await settle()
    expect(useChatNavigationStore.getState().quote).toBeNull()
    expect(lit()).toEqual([])

    await act(async () => replyOn('answer')!.click())
    await act(async () => host.querySelector<HTMLButtonElement>('button.composer-reply-quote')!.click())
    await vi.waitFor(() => expect(lit()).toEqual(['a-1']))
  })

  it('of a message in an earlier page of a long thread: the page loads, then the message blinks', async () => {
    let loaded = 0
    threads.loadEarlier = vi.fn(async () => {
      loaded += 1
      return { messages: firstTurn(new Date(Date.now() - 60_000).toISOString()), earlier: undefined }
    })
    // The view is taller than its messages here, so the transcript does not page by itself.
    const list = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) { return this.matches('.an-message-list') ? 5000 : 0 }
    })
    try {
      await quoting('reads the wrong region', { paged: true })
      await openThread()
      expect(loaded).toBe(0)
      expect(answer()).toBeNull()
      await act(async () => pill()!.click())
      await vi.waitFor(() => expect(answer()?.classList.contains(QUOTE_SHOWN_CLASS)).toBe(true))
      expect(threads.loadEarlier).toHaveBeenCalledWith('thread-a', 'u-2')
      expect(loaded).toBe(1)
    } finally {
      if (list) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', list)
      else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight
    }
  })
})

describe('a reply steered into a running turn', () => {
  it('comes back to its thread when the steer is refused after another thread was opened', async () => {
    let answer!: (result: unknown) => void
    orchestrator.isTurnActive = vi.fn(async () => true)
    orchestrator.steer = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    // A turn running in thread A: Ctrl+Enter steers into it.
    useAppStore.setState({ loading: true, turnStates: {} })
    await openThread()
    await act(async () => replyOn('prompt')!.click())
    await type('Use eu-west-1')
    await act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })) })
    await settle()
    const steers = (orchestrator.steer as ReturnType<typeof vi.fn>).mock.calls as Array<[string, string]>
    expect(steers).toHaveLength(1)
    expect(steers[0]![0]).toBe('> Fix the staging deploy\n\nUse eu-west-1')
    expect(bar()).toBeNull()

    await act(async () => useAppStore.setState({ activeThreadId: 'thread-b', messages: [] as never }))
    await settle()
    await act(async () => answer({ refused: true, code: 'computer_offline', message: 'Mac mini is offline.' }))
    await settle()
    await act(async () => useAppStore.setState({
      activeThreadId: 'thread-a',
      messages: [{ id: 'u-1', role: 'user', content: 'Fix the staging deploy', timestamp: new Date().toISOString(), turnId: 'run-1' }] as never
    }))
    await settle()
    expect(barText()).toBe('Fix the staging deploy')
  })
})

describe('Reply on a message in the transcript', () => {
  const at = (seconds: number) => new Date(Date.parse('2026-11-09T10:00:00.000Z') + seconds * 1000).toISOString()
  const messages: ChatMessage[] = [
    { id: 'u1', role: 'user', content: 'First', timestamp: at(0), turnId: 'run-1' },
    { id: 'a1', role: 'assistant', content: 'First answer', timestamp: at(1), turnId: 'run-1' },
    { id: 'u2', role: 'user', content: 'Second', timestamp: at(10), turnId: 'run-2' },
    { id: 'a2', role: 'assistant', content: 'Still writing', timestamp: at(11), turnId: 'run-2' }
  ]
  const replies = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Reply"]')]

  it('is offered on every message except the answer still being written, and names the message', () => {
    const reply = vi.fn()
    act(() => root.render(createElement(
      TurnActionsContext.Provider,
      { value: { ...createTurnActions({ prompt: () => undefined, send: vi.fn() }), reply } },
      createElement(MessageList, { messages: mousseToUIMessages(messages), status: 'streaming' })
    )))
    // Both prompts and the finished answer; not the answer of the running turn.
    expect(replies()).toHaveLength(3)
    act(() => replies()[1]!.click())
    expect(reply).toHaveBeenCalledExactlyOnceWith({ messageId: 'a1', text: 'First answer' })
  })

  it("quotes the agent's answer, not a warning Mousse added after it", () => {
    const reply = vi.fn()
    act(() => root.render(createElement(
      TurnActionsContext.Provider,
      { value: { ...createTurnActions({ prompt: () => undefined, send: vi.fn() }), reply } },
      createElement(MessageList, {
        messages: mousseToUIMessages([
          messages[0]!,
          messages[1]!,
          { id: 'w1', role: 'system', kind: 'warning', content: 'Uncommitted changes could not be put back.', timestamp: at(2) } as ChatMessage
        ]),
        status: 'ready'
      })
    )))
    act(() => replies()[1]!.click())
    expect(reply).toHaveBeenCalledExactlyOnceWith({ messageId: 'a1', text: 'First answer' })
  })

  it('is not offered where nothing can be sent (no reply action)', () => {
    act(() => root.render(createElement(MessageList, { messages: mousseToUIMessages(messages), status: 'ready' })))
    expect(replies()).toHaveLength(0)
  })
})
