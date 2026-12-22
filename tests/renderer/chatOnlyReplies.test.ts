// @vitest-environment jsdom
/**
 * A thread's reply that holds a `chat-only` block (text shown and not spoken in voice mode): the block is drawn as the
 * reply's own Markdown, whole and while it is written; Copy takes the text without its fence; Read aloud reads it.
 */
import type { UIMessage } from 'ai'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const speak = vi.hoisted(() => vi.fn(async (_node: string, _markdown: string) => undefined))
vi.mock('../../src/renderer/speech/remoteSpeechClient', () => ({ speakOnRemoteComputer: speak }))

import { Markdown } from '../../src/renderer/chat/components/agent-elements/markdown'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { setReplyPacing } from '../../src/renderer/lib/replyPacingSetting'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const REPLY = "I've put the email in chat.\n\n```chat-only\n**Subject:** Friday\n\nHi Sam, see you at noon.\n```\n\nWant changes?"
const TEXT = "I've put the email in chat.\n\n**Subject:** Friday\n\nHi Sam, see you at noon.\n\nWant changes?"

let host: HTMLDivElement
let root: Root
const copied = vi.fn(async (_text: string) => undefined)

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('prefers-reduced-motion'), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copied } })
  copied.mockClear()
  speak.mockClear()
  setReplyPacing(false)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setReplyPacing(true)
  vi.unstubAllGlobals()
})

it('draws the block as normal text, copies it without its fence and reads it aloud', async () => {
  const messages = [
    { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Write Sam an email' }] },
    { id: 'a', role: 'assistant', parts: [{ type: 'text', text: REPLY }] }
  ] as unknown as UIMessage[]
  await act(async () => root.render(createElement(MessageList, { messages, status: 'ready' })))
  expect(host.querySelector('pre, code')).toBeNull()
  expect(host.textContent).not.toContain('chat-only')
  expect([...host.querySelectorAll('strong, [data-streamdown="strong"]')].map((element) => element.textContent)).toContain('Subject:')

  const buttons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy"]')]
  await act(async () => buttons.at(-1)!.click())
  expect(copied).toHaveBeenCalledWith(TEXT)
})

it('Read aloud reads the block, on another computer too', async () => {
  // The other computer leaves a fenced block out as voice mode does, so it is sent the text itself.
  act(() => useReadAloudStore.getState().toggle('message:a', REPLY, { node: 'node_pc' }))
  await vi.waitFor(() => expect(speak).toHaveBeenCalled())
  expect(speak.mock.calls[0]![1]).toBe(TEXT)
})

it('never draws the block as code, or its label, at any point of the stream', async () => {
  for (let cut = 1; cut <= REPLY.length; cut++) {
    await act(async () => root.render(createElement(Markdown, { content: REPLY.slice(0, cut), streaming: true })))
    expect(host.querySelector('pre, code, [data-streamdown="code-block"]'), `after ${cut}`).toBeNull()
    expect(host.textContent, `after ${cut}`).not.toMatch(/`|chat-/)
  }
  expect(host.textContent).toContain('Hi Sam, see you at noon.')
})
