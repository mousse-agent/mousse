// @vitest-environment jsdom
/**
 * The person's message always shows above the reply it starts. A queued message the service took for its turn is that
 * turn's prompt from then on: drawn above the Working ("Thinking…") row while the turn is set up and before its prompt
 * is saved, never left under it in the queue. A prompt on its way shows a small clock where its time goes, with no words.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'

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

  it('shows above the Working row while the turn is set up, with a clock and no words', () => {
    act(() => root.render(createElement(MessageList, {
      messages: earlier, status: 'streaming', openingTurn: { runId: 'run-2' },
      openingPrompt: text('opening:q1', 'user', 'Second')
    })))
    expect(order()).toEqual(['u1', 'opening:q1', 'working'])
    const opening = host.querySelector('[data-prompt-id="opening:q1"]')!
    expect(opening.querySelector('[aria-label="Sending"]')).not.toBeNull()
    expect(host.textContent).not.toContain('Sending')

    // Its saved prompt arrives: the turn shows it in the same place, with no clock.
    act(() => root.render(createElement(MessageList, {
      messages: [...earlier, { ...text('u2', 'user', 'Second'), turnId: 'run-2' } as UIMessage], status: 'streaming', openingTurn: { runId: 'run-2' },
      openingPrompt: null
    })))
    expect(order()).toEqual(['u1', 'u2'])
    expect(host.querySelector('[data-prompt-id="u2"] [aria-label="Sending"]')).toBeNull()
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
