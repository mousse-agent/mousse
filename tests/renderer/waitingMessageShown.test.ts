// @vitest-environment jsdom
/**
 * A chat with no messages yet still shows a message that waits in it, with what can be done about it, instead of the
 * new-chat greeting. The chat, its transcript, its queue and the app's stylesheet are the real ones; the service is a
 * stand-in.
 *
 * What can wait there: a message a Stop held, one queued behind other work, one from another agent, one from a schedule,
 * one whose delivery is uncertain, and one just taken for its turn. The notices Mousse writes itself show in no chat.
 */
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueuedMessage, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const now = '2026-12-01T10:00:00.000Z'
const WORDS = 'Then update the page title'
const waiting = (patch: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({ id: 'q1', threadId: 'chat', content: WORDS, enqueuedAt: now, order: 1, intent: 'normal', state: 'pending', source: 'gui', ...patch }) as QueuedMessage
const held = waiting({ heldAfterStop: true })

let root: Root
let host: HTMLElement
let sheet: HTMLStyleElement
let push: Array<(event: { threadId: string; items: QueuedMessage[] }) => void>
let list: () => Promise<QueuedMessage[]>
let remove: ReturnType<typeof vi.fn>
/** Whether the greeting was on screen in any state the page went through. */
let greeted: boolean
let observer: MutationObserver

const app = async () => (await import('../../src/renderer/stores/appStore')).useAppStore
const settle = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const visible = (element: Element | null | undefined): boolean => {
  if (!element) return false
  for (let at: Element | null = element; at; at = at.parentElement) if (getComputedStyle(at).display === 'none') return false
  return true
}
const greeting = () => visible(host.querySelector('.chat-empty-logo'))
/** The words of the message, where the person can see them. */
const words = () => [...host.querySelectorAll('.an-message-list-wrap *')].some((element) => element.children.length === 0 && element.textContent?.includes(WORDS) && visible(element))
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('.an-message-list-wrap button')].find((entry) => entry.getAttribute('aria-label') === label && visible(entry))

function stubBridge(): void {
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : () => new Promise(() => undefined)
      }
    })
  const sections: Record<string, unknown> = {
    skills: section({ list: async () => ({ skills: [] }) }),
    queue: section({
      list: () => list(), remove,
      onUpdated: (listener: (typeof push)[number]) => { push.push(listener); return () => { push.splice(push.indexOf(listener), 1) } }
    })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

/** Opens a chat without messages: a started one, or a new one. */
async function open(thread: Partial<Thread>, state: Record<string, unknown> = {}): Promise<void> {
  const store = await app()
  store.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, transcriptPending: false, transcriptFailed: null, projects: [],
    pendingPromptSends: {}, turnStates: {}, threadActivity: {}, composerDrafts: {}, composerWorkspaceDrafts: {}, queueEditDrafts: {}, queueDraftNotices: {},
    activeThreadId: 'chat', messages: [], threads: [{ id: 'chat', name: 'New Thread', createdAt: now, updatedAt: now, order: 0, ...thread }] as never, ...state
  })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  greeted ||= greeting()
}
const update = (items: QueuedMessage[]) => act(async () => { for (const listener of [...push]) listener({ threadId: 'chat', items }) })

beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  sheet = document.createElement('style')
  sheet.textContent = readFileSync('src/renderer/styles/app.css', 'utf8').replace(/^@import.*$/gm, '')
  document.head.append(sheet)
  push = []
  list = async () => []
  remove = vi.fn(async () => null)
  stubBridge()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  greeted = false
  observer = new MutationObserver(() => { greeted ||= greeting() })
  observer.observe(host, { subtree: true, childList: true, attributes: true })
})

afterEach(() => {
  observer.disconnect()
  act(() => root.unmount())
  host.remove()
  sheet.remove()
  vi.unstubAllGlobals()
})

describe('a chat with no messages yet', () => {
  it.each<[string, QueuedMessage, Record<string, unknown>?]>([
    ['held by a Stop', held],
    ['queued behind other work', waiting({ waitsFor: 'lease' })],
    ['queued behind a run a usage limit paused', waiting(), { turnStates: { chat: { threadId: 'chat', phase: 'paused', updatedAt: now, pause: { reason: 'usage_limit', autoResume: false } } } }],
    ['sent by another agent', waiting({ heldAfterStop: true, source: 'mcp', origin: { kind: 'agent', threadId: 'other', runId: 'run-1' } as never })],
    ['sent by a schedule', waiting({ origin: { kind: 'schedule', jobId: 'job', occurrenceKey: 'k', jobName: 'Nightly check' } })],
    ['of uncertain delivery', waiting({ state: 'uncertain' })]
  ])('shows a message %s, and no greeting', async (_name, item, state) => {
    await open({ startedAt: now }, state)
    await update([item])
    await settle()
    expect(words()).toBe(true)
    expect(greeting()).toBe(false)
  })

  it('lets the person send, edit or remove a held message, and greets again once it is gone', async () => {
    await open({ startedAt: now })
    await update([held])
    expect(button('Send the queued message now')).toBeDefined()
    expect(button('Edit queued message')).toBeDefined()
    await act(async () => { button('Remove queued message')!.click() })
    expect(remove).toHaveBeenCalledWith('chat', 'q1')
    await update([])
    await settle()
    expect(greeting()).toBe(true)
  })

  it('says why a held message is not sent, and when it goes', async () => {
    const state = () => { const label = host.querySelector<HTMLElement>('.an-message-list-wrap .queued-message-state'); return [label?.textContent, label?.title] }
    await open({ startedAt: now })
    await update([held])
    expect(state()).toEqual(['Not sent: the reply was stopped', 'Sends after the reply to your next message, or send it now'])
    // The conversation it was written for has changed: no reply sends it any more, and its buttons stay.
    await update([waiting({ heldAfterStop: true, heldForChangedHistory: true })])
    expect(state()).toEqual(['Not sent: the conversation changed', 'Sends only when you send it. You can also edit or remove it'])
    for (const label of ['Send the queued message now', 'Edit queued message', 'Remove queued message']) expect(button(label)).toBeDefined()
  })

  it('says it on every message held since the conversation changed, also with others below, and on those of agents', async () => {
    const old = { heldAfterStop: true, heldForChangedHistory: true } as const
    const agent = { source: 'mcp', origin: { kind: 'agent', threadId: 'other', runId: 'run-1' } as never }
    const states = () => [...host.querySelectorAll('.an-message-list-wrap .queued-message-state')].map((label) => label.textContent)
    await open({ startedAt: now })
    await update([waiting({ id: 'a', order: 1, ...old }), waiting({ id: 'b', order: 2, ...old }), waiting({ id: 'c', order: 3 })])
    expect(states()).toEqual(['Not sent: the conversation changed', 'Not sent: the conversation changed', 'Queued'])
    await update([waiting({ id: 'a', order: 1, ...old, ...agent }), waiting({ id: 'c', order: 3 })])
    expect(states()).toEqual(['Not sent: the conversation changed', 'Queued'])
    await update([waiting({ id: 'a', order: 1, ...old, ...agent }), waiting({ id: 'b', order: 2, ...agent }), waiting({ id: 'c', order: 3 })])
    expect(states()).toEqual(['1 not sent: the conversation changed', 'Queued'])
  })

  it('never shows the greeting while a waiting message is read, or as it is taken for its turn', async () => {
    let answer!: (items: QueuedMessage[]) => void
    list = () => new Promise((resolve) => { answer = resolve })
    await open({ startedAt: now })
    await vi.waitFor(() => expect(answer).toBeDefined())
    await act(async () => { answer([held]) })
    expect(words()).toBe(true)
    await update([])
    await settle()
    expect(words()).toBe(true)
    expect(greeted).toBe(false)
  })

  it('greets a new chat at once, before its queue is read, and a started one with nothing waiting', async () => {
    list = () => new Promise(() => undefined)
    await open({})
    expect(greeting()).toBe(true)
    await open({ startedAt: now })
    await update([])
    expect(greeting()).toBe(true)
  })
})
