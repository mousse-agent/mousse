// @vitest-environment jsdom
/**
 * The person's message always shows above the reply it starts. A queued message the service took for its turn is that
 * turn's prompt from then on: drawn above the Working ("Thinking…") row while the turn is set up and before its prompt
 * is saved, never left under it in the queue. A prompt the service has not said it took shows a small clock where its
 * time goes, with no words.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ChatMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const text = (id: string, role: 'user' | 'assistant', words: string): UIMessage =>
  ({ id, role, parts: [{ type: 'text', text: words }], createdAt: '2026-12-17T10:00:00.000Z' }) as unknown as UIMessage

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** What the transcript shows, top to bottom: each prompt (by id) and the starting turn's Working row. */
function order(): string[] {
  return [...host.querySelectorAll<HTMLElement>('[data-prompt-id], [data-turn-key="__starting__"] .turn-work-label')].map((node) =>
    node.matches('[data-prompt-id]') ? node.dataset.promptId! : 'working')
}

describe('a queued message whose turn is starting', () => {
  const earlier = [text('u1', 'user', 'First'), text('a1', 'assistant', 'Done.')]

  it('shows above the Working row while the turn is set up, with no clock: the service has it', () => {
    act(() => root.render(createElement(MessageList, {
      messages: earlier, status: 'streaming', openingTurn: { runId: 'run-2' },
      openingPrompt: text('opening:q1', 'user', 'Second')
    })))
    expect(order()).toEqual(['u1', 'opening:q1', 'working'])
    expect(host.querySelector('[aria-label="Sending"]')).toBeNull()

    // Its saved prompt arrives: the turn shows it in the same place.
    act(() => root.render(createElement(MessageList, {
      messages: [...earlier, { ...text('u2', 'user', 'Second'), turnId: 'run-2' } as UIMessage], status: 'streaming', openingTurn: { runId: 'run-2' },
      openingPrompt: null
    })))
    expect(order()).toEqual(['u1', 'u2'])
    expect(host.querySelector('[data-prompt-id="u2"] [aria-label="Sending"]')).toBeNull()
  })
})

describe('a model change', () => {
  const prompt = { ...text('u2', 'user', 'Second'), turnId: 'run-2' } as UIMessage
  const change = { ...text('m2', 'assistant', 'Alpha → Beta'), turnId: 'run-2', metadata: { contextHandoff: { from: { provider: 'local', model: 'alpha' }, to: { provider: 'local', model: 'beta' } } } } as UIMessage
  const reply = { ...text('a2', 'assistant', 'Reviewed.'), turnId: 'run-2' } as UIMessage
  const steer = { ...text('u3', 'user', 'Also this'), turnId: 'run-2', metadata: { steered: true } } as UIMessage
  /** Top to bottom: the prompts, the change and the work lines. */
  const shown = (messages: UIMessage[], status: 'ready' | 'streaming'): string[] => {
    act(() => root.render(createElement(MessageList, { messages, status })))
    const marks = [...host.querySelectorAll<HTMLElement>('[data-prompt-id], .turn-model-switch, .turn-work')]
    return marks.map((node) => node.dataset.promptId ?? (node.matches('.turn-work') ? 'work' : 'change'))
  }
  const before = [text('u1', 'user', 'First'), text('a1', 'assistant', 'Done.')]

  it('shows under its prompt and above the work line, also when it was saved a moment before the prompt', () => {
    for (const messages of [[...before, prompt, change], [...before, change, prompt]])
      expect(shown(messages, 'streaming').slice(-3)).toEqual(['u2', 'change', 'work'])
    for (const messages of [[...before, prompt, change, reply], [...before, change, prompt, reply]])
      expect(shown(messages, 'ready').filter((mark) => mark !== 'work')).toEqual(['u1', 'u2', 'change'])
  })

  it('stays when a message was steered in right after it', () => {
    expect(shown([...before, prompt, change, steer, reply], 'ready').filter((mark) => mark === 'change')).toHaveLength(1)
  })
})

describe('a running turn whose prompt is on an earlier page', () => {
  it('shows its rows as the running turn, never as a finished one with an empty Working row under it', () => {
    const run = { runId: 'run-2', startedAt: '2026-12-17T09:00:00.000Z' }
    // Every row loaded was written after the run started, so its prompt is saved and only not loaded.
    act(() => root.render(createElement(MessageList, { messages: [text('a1', 'assistant', 'Halfway.')], status: 'streaming', openingTurn: run })))
    expect(host.querySelector('[data-turn-key="__starting__"]')).toBeNull()
    expect(host.querySelectorAll('[data-live]')).toHaveLength(1)
    // Rows older than the run belong to the turn before: that one stays finished while the new one is set up.
    act(() => root.render(createElement(MessageList, { messages: [text('a1', 'assistant', 'Done.')], status: 'streaming', openingTurn: { ...run, startedAt: '2026-12-17T11:00:00.000Z' } })))
    expect(host.querySelector('[data-turn-key="__starting__"]')).not.toBeNull()
    expect(host.querySelectorAll('[data-live]')).toHaveLength(0)
  })
})

describe('what arrived while the thread was catching up', () => {
  // The view is measured far from its end: the new rows are in, and the view has not moved to them yet.
  const catchUp = (scrolledUp: boolean) => {
    const show = (messages: UIMessage[]) => act(() => root.render(createElement(MessageList, { threadId: 't', messages, status: 'ready' })))
    act(() => useAppStore.setState({ activeThreadId: 't', transcriptPending: false, messages: [{ id: 'a1' } as ChatMessage] }))
    show([text('a1', 'assistant', 'One.')])
    const view = host.querySelector<HTMLElement>('[data-following-end]')!
    Object.defineProperty(view, 'scrollHeight', { value: 5000, configurable: true })
    Object.defineProperty(view, 'clientHeight', { value: 400, configurable: true })
    if (scrolledUp) act(() => { view.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true })) })
    act(() => useAppStore.setState({ transcriptPending: true }))
    show([text('a1', 'assistant', 'One.'), text('a2', 'assistant', 'Two.'), text('a3', 'assistant', 'Three.')])
    act(() => useAppStore.setState({ transcriptPending: false }))
    return host.querySelector('.chat-jump[data-arrived]')?.textContent ?? null
  }

  it('is told to a reader scrolled up, never to one at the end of the thread', () => {
    expect(catchUp(false)).toBeNull()
    expect(catchUp(true)).toBe('2 new messages')
  })
})

describe('a prompt sent from this window', () => {
  it('shows a clock while it is on its way, and none once its saved copy takes its place', () => {
    act(() => root.render(createElement(MessageList, { messages: [text('optimistic:1', 'user', 'Hello')], status: 'streaming' })))
    expect(host.querySelector('[data-prompt-id="optimistic:1"] [aria-label="Sending"]')).not.toBeNull()
    act(() => root.render(createElement(MessageList, { messages: [text('m1', 'user', 'Hello')], status: 'streaming' })))
    expect(host.querySelector('[aria-label="Sending"]')).toBeNull()
  })
})
