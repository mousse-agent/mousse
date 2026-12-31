// @vitest-environment jsdom
/**
 * A thought's streamed text lives in its own slice (liveTextStore), as a reply's does: a delta that only adds text
 * to the thought being written renders the turn's live row (and the thought's own row while the run is open), never
 * the transcript, the message list or the store. Its start, its end and any other change go to the store, and its final text takes
 * over once.
 */
import { act, createElement, useMemo, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { TurnProgressContext, type TurnProgressState } from '../../src/renderer/chat/components/agent-elements/turn-progress'
import { countRender, stopRenderCounts } from '../../src/renderer/chat/components/agent-elements/render-counts'
import { mousseToUIMessages, reuseUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { applyStreamedUpdates, clearAllLiveText, hasLiveText, landMessage } from '../../src/renderer/stores/liveTextStore'
import { setReplyPacing } from '../../src/renderer/lib/replyPacingSetting'
import { withSentFileNames } from '../../src/renderer/lib/routedSendContent'
import type { ChatMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
const realMatchMedia = window.matchMedia
const realResizeObserver = globalThis.ResizeObserver

beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setReplyPacing(false)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.matchMedia = realMatchMedia
  globalThis.ResizeObserver = realResizeObserver
  stopRenderCounts()
  clearAllLiveText()
  useAppStore.setState({ messages: [], activeThreadId: null, profileId: 'default' })
  setReplyPacing(true)
})

const at = (n: number) => new Date(Date.UTC(2026, 10, 12, 10, 0, 0) + n * 1000).toISOString()
const user = (id: string, n: number, content: string): ChatMessage => ({ id, role: 'user', content, timestamp: at(n), turnId: `t-${id}` })
const assistant = (id: string, n: number, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'assistant', content, timestamp: at(n), ...extra })
/** A thought as the service writes it: a system row, processing while it is written. */
const thinking = (id: string, n: number, content: string, status: 'processing' | 'complete' = 'processing'): ChatMessage =>
  ({ id, role: 'system', kind: 'thinking', content: '', timestamp: at(n), thinking: { content, status } })
const tool = (id: string, n: number): ChatMessage => ({
  id, role: 'system', kind: 'tool_call', content: '', timestamp: at(n),
  toolCall: { title: 'Read', summary: 'Read a.ts', details: ['Tool: Read'], status: 'complete', toolName: 'Read', input: { file_path: 'a.ts' } }
})

/** `turns` finished turns, then a prompt, `before` (anything the turn did first) and a thought being written. */
function thread(turns: number, live: string, before: ChatMessage[] = []): ChatMessage[] {
  const out: ChatMessage[] = []
  for (let i = 0; i < turns; i += 1) {
    out.push(user(`u${i}`, i * 2, `Question ${i}`))
    out.push(assistant(`a${i}`, i * 2 + 1, `Answer ${i}\n\n\`\`\`ts\nconst x${i} = ${i}\n\`\`\``))
  }
  out.push(user('live', turns * 2, 'And now?'))
  out.push(...before)
  out.push(thinking('th', turns * 2 + 5, live))
  return out
}

/** What the chat view does with the store's messages, counted. */
function Transcript({ progress, status = 'streaming' }: { progress: TurnProgressState; status?: 'streaming' | 'ready' }) {
  countRender('Transcript')
  const messages = useAppStore((s) => s.messages)
  const shown = useRef<UIMessage[]>([])
  const ui = useMemo(() => {
    const next = reuseUIMessages(shown.current, mousseToUIMessages(messages))
    shown.current = next
    return next
  }, [messages])
  return createElement(TurnProgressContext.Provider, { value: progress }, createElement(MessageList, { messages: ui, status }))
}

let writes = 0
function write(messages: ChatMessage[]) {
  writes += 1
  useAppStore.getState().updateMessages(messages)
}

const THINKING: TurnProgressState = { phase: 'thinking', step: { kind: 'reasoning' } }

function mount(messages: ChatMessage[], status: 'streaming' | 'ready' = 'streaming') {
  useAppStore.setState({ messages, activeThreadId: 'thread-1' })
  act(() => root.render(createElement(Transcript, { progress: THINKING, status })))
}

/** Applies one frame's updates as App's batcher does. */
function stream(...updates: ChatMessage[]) {
  act(() => applyStreamedUpdates(updates, useAppStore.getState().messages, write))
}

/** A new message lands through App's message handler, after `pending` (the frame's held updates) are flushed. */
function land(message: ChatMessage, ...pending: ChatMessage[]) {
  act(() => landMessage(message, () => {
    if (pending.length > 0) applyStreamedUpdates(pending, useAppStore.getState().messages, write)
  }))
}

/** How many times the store's messages change while `run` runs. */
function messageWrites(run: () => void): number {
  let count = 0
  const stop = useAppStore.subscribe((state, previous) => {
    if (state.messages !== previous.messages) count += 1
  })
  try {
    run()
  } finally {
    stop()
  }
  return count
}

const answerText = () => [...host.querySelectorAll('.turn-answer')].at(-1)?.textContent ?? ''

describe('the end of a thought', () => {
  it('a message that lands after the thought takes its live text into the store first', () => {
    mount(thread(3, 'Weighing'))
    stream(thinking('th', 11, 'Weighing the two options'))
    expect(useAppStore.getState().messages.find((m) => m.id === 'th')!.thinking!.content).toBe('Weighing')
    const changes = messageWrites(() => land(assistant('reply', 12, 'Option two.', { streaming: true })))
    // The thought's text, then the reply.
    expect(changes).toBe(2)
    expect(hasLiveText('th')).toBe(false)
    expect(useAppStore.getState().messages.find((m) => m.id === 'th')!.thinking!.content).toBe('Weighing the two options')
    expect(answerText()).toContain('Option two.')
  })

  it('a message that lands takes the thought\'s held deltas first, then its live text, then itself', () => {
    mount(thread(3, 'Weighing'))
    stream(thinking('th', 11, 'Weighing the two'))
    // The frame still holds a delta when the message lands: App flushes it, then hands the thought over.
    land(assistant('reply', 12, 'Option two.', { streaming: true }), thinking('th', 11, 'Weighing the two options, carefully'))
    expect(hasLiveText('th')).toBe(false)
    const messages = useAppStore.getState().messages
    expect(messages.find((m) => m.id === 'th')!.thinking!.content).toBe('Weighing the two options, carefully')
    expect(messages.at(-1)!.id).toBe('reply')
  })

  it('a user message replaces its optimistic copy', () => {
    mount([...thread(1, 'Done', []), user('optimistic:1', 10, 'Next')])
    land(user('u-real', 10, 'Next'))
    const ids = useAppStore.getState().messages.map((m) => m.id)
    expect(ids).not.toContain('optimistic:1')
    expect(ids.at(-1)).toBe('u-real')
  })

  // A message to another computer's thread is shown as sent (`withSentFileNames`) and saved as that computer names it.
  const VIDEO = '20261215-0520-41.9849638.mp4'
  const SAVED_VIDEO = `[Attached files: ${VIDEO} (/tmp/mousse-attachments/thread-1/b66bd465-${VIDEO})]`
  it.each([
    { input: 'files: the saved copy names each file by its path there', shown: withSentFileNames('see for yourself', [VIDEO]), saved: `see for yourself\n\n${SAVED_VIDEO}`, replaced: true },
    { input: 'a thread link: the saved copy names the link\'s computer', shown: 'see mousse://thread/abc', saved: 'see mousse://thread/nod_3sgqzw1bm3zhskkjv5bza33apt:abc', replaced: true },
    { input: 'another message with the same file', shown: withSentFileNames('see for yourself', [VIDEO]), saved: `and this\n\n${SAVED_VIDEO}`, replaced: false },
    { input: 'the same words with another file', shown: withSentFileNames('see for yourself', [VIDEO]), saved: 'see for yourself\n\n[Attached files: other.mp4 (/tmp/mousse-attachments/thread-1/0a1b2c3d-other.mp4)]', replaced: false }
  ])('a message to another computer\'s thread lands in place of its copy only when it is that message ($input)', ({ shown, saved, replaced }) => {
    mount([...thread(1, 'Done', []), user('optimistic:1', 10, shown)])
    land(user('u-real', 10, saved))
    const users = useAppStore.getState().messages.filter((m) => m.role === 'user' && m.timestamp === at(10)).map((m) => m.id)
    expect(users).toEqual(replaced ? ['u-real'] : ['optimistic:1', 'u-real'])
  })

  it('a video sent to another computer\'s thread shows once in the transcript when its saved copy lands', () => {
    mount([...thread(1, 'Done', []), user('optimistic:1', 10, withSentFileNames('see for yourself', [VIDEO]))])
    land(user('u-real', 10, `see for yourself\n\n${SAVED_VIDEO}`))
    expect(host.textContent!.split('see for yourself').length - 1).toBe(1)
  })

  it('a thought delta after a row landed in the same frame goes to the store', () => {
    mount(thread(2, 'Alpha'))
    stream(thinking('th', 9, 'Alpha beta'))
    writes = 0
    stream(tool('tool-2', 10), thinking('th', 9, 'Alpha beta gamma'))
    expect(writes).toBe(1)
    expect(hasLiveText('th')).toBe(false)
    expect(useAppStore.getState().messages.find((m) => m.id === 'th')!.thinking!.content).toBe('Alpha beta gamma')
  })

  it('a thread switch while the thought streams clears its live text, and the view brings the full text', () => {
    mount(thread(3, 'Weighing'))
    stream(thinking('th', 11, 'Weighing the two options'))
    expect(hasLiveText('th')).toBe(true)
    act(() => useAppStore.getState().switchToThread('thread-2'))
    expect(hasLiveText('th')).toBe(false)
    act(() => useAppStore.getState().switchToThread('thread-1'))
    expect(hasLiveText('th')).toBe(false)
    const view = { threadId: 'thread-1', messages: thread(3, 'Weighing the two options, and a third') }
    act(() => useAppStore.getState().applyThreadView(view as unknown as Parameters<ReturnType<typeof useAppStore.getState>['applyThreadView']>[0]))
    expect(useAppStore.getState().messages.find((m) => m.id === 'th')!.thinking!.content).toBe('Weighing the two options, and a third')
    // Its headline still reads as it did (held-step.ts); its tooltip has the text at once.
    expect(host.querySelector<HTMLElement>('.turn-live-thought')?.title).toContain('and a third')
  })
})
