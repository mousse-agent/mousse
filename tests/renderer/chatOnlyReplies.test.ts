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
import { collectThreadImages } from '../../src/renderer/chat/components/agent-elements/image-sources'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { findQuotedMessage } from '../../src/renderer/chat/components/agent-elements/quote-jump'
import { botChatImages } from '../../src/renderer/components/bots/imageSources'
import { replyOpening } from '../../src/renderer/lib/composerReply'
import { setReplyPacing } from '../../src/renderer/lib/replyPacingSetting'
import { useReadAloudStore } from '../../src/renderer/readAloud/readAloudStore'
import { useSpeechPreferences } from '../../src/renderer/speech/speechPreferences'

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
  act(() => useSpeechPreferences.getState().setReadAloudNode('node_pc'))
  act(() => useReadAloudStore.getState().toggle('message:a', REPLY))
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

it('the full-screen viewer steps through the pictures in a block, in a thread and in a bot chat, and not those in code', () => {
  const pictures = '![file](/shots/page.png) ![web](https://pictures.example/tower.png)'
  const text = `![first](/shots/first.png)\n\n\`\`\`chat-only\n${pictures}\n\`\`\`\n\n\`\`\`md\n![code](/shots/code.png)\n\`\`\``
  const shown = ['/shots/first.png', '/shots/page.png', 'https://pictures.example/tower.png']
  const thread = [{ id: 'a', role: 'assistant', parts: [{ type: 'text', text }] }] as unknown as UIMessage[]
  expect(collectThreadImages(thread).map((image) => image.url)).toEqual(shown)
  const message = { seq: 1, id: 'm', at: '2026-12-01T00:00:00.000Z', author: 'bot' as const, kind: 'text' as const, text, chips: [] }
  const viewer = (messages: Parameters<typeof botChatImages>[0]) => botChatImages(messages, (path) => path, false, undefined, (_id, src) => ({ id: src, url: src })).map((image) => image.url)
  expect(viewer([message])).toEqual(shown)
  // The owner's own fence is drawn as code.
  expect(viewer([{ ...message, author: 'owner' }])).toEqual(['/shots/first.png'])
})

it('a quote of a reply with a block leads back to that reply', () => {
  const reply = { id: 'a', role: 'assistant', parts: [{ type: 'text', text: REPLY }] } as unknown as UIMessage
  const long = { id: 'long', role: 'assistant', parts: [{ type: 'text', text: REPLY.replace('see you at noon.', 'see you at noon. '.repeat(30)) }] } as unknown as UIMessage
  const turns = [{ userMsg: null, assistantMsgs: [reply] }, { userMsg: null, assistantMsgs: [long] }] as unknown as Parameters<typeof findQuotedMessage>[0]
  // The whole reply, one cut short, and words across the start of the block.
  expect(findQuotedMessage(turns, { text: replyOpening(TEXT) })).toMatchObject({ messageId: 'a', whole: true })
  expect(findQuotedMessage(turns, { text: replyOpening(TEXT.replace('see you at noon.', 'see you at noon. '.repeat(30))) })).toMatchObject({ messageId: 'long', whole: true })
  expect(findQuotedMessage(turns.slice(0, 1), { text: 'in chat. **Subject:** Friday' })).toMatchObject({ messageId: 'a', whole: false })
})
