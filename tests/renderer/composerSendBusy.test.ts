// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SERVICE_LOST_RECONNECT, SERVICE_LOST_TITLE } from '../../src/renderer/components/ServiceLostNotice'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer, its notices and what the queue lists.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return {
    MousseAgentChatShell: ({ composer, queue, busy }: { composer: never; queue?: { items: Array<{ id: string; content: string }> }; busy?: boolean }) =>
      create(ComposerNoticeProvider, null, create('section', { 'aria-busy': busy }, composer, create('ol', { className: 'test-queue' }, (queue?.items ?? []).map((item) => create('li', { key: item.id }, item.content)))))
  }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

let root: Root
let host: HTMLElement
let listeners: Record<string, Array<(payload?: unknown) => void>>
let orchestrator: Record<string, unknown>

/** `window.mousse` for the composer: `orchestrator` overrides answer, `on…` subscriptions are captured; any other call stays pending. */
function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (name: string, overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        if (key.startsWith('on')) {
          return (listener: (payload?: unknown) => void) => {
            const list = (listeners[`${name}.${key}`] ??= [])
            list.push(listener)
            return () => { list.splice(list.indexOf(listener), 1) }
          }
        }
        return (..._args: unknown[]) => pending()
      }
    })
  const sections: Record<string, unknown> = {
    orchestrator: section('orchestrator', orchestrator),
    skills: section('skills', { list: () => Promise.resolve({ skills: [] }) })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section(key, {})
      return target[key]
    }
  })
}

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function mount(): Promise<void> {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

async function send(text: string): Promise<void> {
  const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await settle()
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  listeners = {}
  orchestrator = {}
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, pendingPromptSends: {}, turnStates: {}, threadActivity: {},
    activeThreadId: 'thread-a',
    threads: [{ id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never,
    messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }] as never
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

describe('the composer follows what a send did', () => {
  it('shows a message the service queued in the queue only, not also in the transcript', async () => {
    // The composer was idle when the message was sent, but a turn started meanwhile, so the service queued it.
    const now = new Date().toISOString()
    orchestrator.sendToThread = vi.fn(async () => {
      return {
        message: '', actions: [], queued: true,
        queueItem: { id: 'queue-1', threadId: 'thread-a', content: 'Second message', mode: 'build', enqueuedAt: now, order: 1, intent: 'normal', state: 'pending', source: 'gui' }
      }
    })
    await mount()
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const shown: string[][] = []
    const off = useAppStore.subscribe((state) => { shown.push(state.messages.map((message) => message.id)) })
    await send('Second message')
    off()

    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(1)
    // The message was painted in the transcript while the send was on its way, then moved to the queue.
    expect(shown.some((ids) => ids.some((id) => id.startsWith('optimistic:')))).toBe(true)
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['m-1'])
  })

  it('shows a message in the queue only as soon as the service lists it there, before its send answers', async () => {
    // The reply shows complete, but its turn still ends there: the service queues the message and says so first.
    const sendToThread = vi.fn((_threadId: string, _request: { requestId: string }) => new Promise(() => undefined))
    orchestrator.sendToThread = sendToThread
    await mount()
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await send('Second message')
    expect(useAppStore.getState().messages.map((message) => message.content)).toEqual(['First message', 'Second message'])
    await act(async () => {
      for (const listener of listeners['queue.onUpdated'] ?? []) {
        listener({ threadId: 'thread-a', items: [{ id: 'queue-1', threadId: 'thread-a', content: 'Second message', clientRequestId: sendToThread.mock.calls[0]![1].requestId, enqueuedAt: new Date().toISOString(), order: 1, intent: 'normal', state: 'pending', source: 'gui' }] })
      }
    })
    expect([...host.querySelectorAll('.test-queue li')].map((item) => item.textContent)).toEqual(['Second message'])
    expect(useAppStore.getState().messages.map((message) => message.content)).toEqual(['First message'])
  })

  it('queues a message sent while the earlier prompt is on its way, before the thread reports its turn', async () => {
    const now = new Date().toISOString()
    // The first prompt's send answers when its turn ends; the second is queued behind it.
    orchestrator.sendToThread = vi.fn()
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockImplementationOnce(async (_thread: string, request: { requestId: string }) => ({
        message: '', actions: [], queued: true,
        queueItem: { id: 'queue-1', threadId: 'thread-a', content: 'Second message', mode: 'build', enqueuedAt: now, order: 1, intent: 'normal', state: 'pending', source: 'gui', clientRequestId: request.requestId }
      }))
    await mount()
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await send('First prompt')
    const shown: string[][] = []
    const off = useAppStore.subscribe((state) => { shown.push(state.messages.map((message) => message.content)) })
    await send('Second message')
    off()

    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(2)
    // Never painted as a prompt of its own in the transcript: it went to the queue.
    expect(shown.some((contents) => contents.includes('Second message'))).toBe(false)
  })

  it('stops showing the admitted prompt as busy as soon as its turn completes', async () => {
    orchestrator.sendToThread = vi.fn(() => new Promise(() => undefined))
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await mount()
    const busy = () => host.querySelector('section[aria-busy]')?.getAttribute('aria-busy')
    await send('First prompt')
    expect(busy()).toBe('true')

    const threadId = 'thread-a'
    const turnId = 'run-1'
    const now = new Date().toISOString()
    await act(async () => {
      useAppStore.getState().setTurnState({ threadId, turnId, phase: 'streaming', updatedAt: now })
      useAppStore.getState().applyThreadMessages({ threadId, partial: true, messages: [{ id: 'saved', role: 'user', content: 'First prompt', timestamp: now, turnId }] }, 'prf_test')
    })
    expect(busy()).toBe('true')

    await act(async () => useAppStore.getState().setTurnState({ threadId, turnId, phase: 'completed', updatedAt: now }))
    expect(busy()).toBe('false')
  })

  it('keeps an identical follow-up in the queue when the first prompt gets its saved id', async () => {
    const content = 'Check the queue'
    const sendToThread = vi.fn((_thread: string, _request: { requestId: string }) => new Promise(() => undefined))
    orchestrator.sendToThread = sendToThread
    await mount()
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const listed = () => [...host.querySelectorAll('.test-queue li')].map((item) => item.textContent)

    await send(content)
    await send(content)
    expect(listed()).toEqual([content])

    const now = new Date().toISOString()
    await act(async () => {
      useAppStore.getState().applyThreadMessages({ threadId: 'thread-a', partial: true, messages: [{ id: 'saved-first', role: 'user', content, timestamp: now }] }, 'prf_test')
    })
    expect(useAppStore.getState().messages.map((message) => message.id)).toEqual(['m-1', 'saved-first'])
    expect(listed()).toEqual([content])

    await act(async () => {
      useAppStore.getState().addMessage({ id: 'first-output', role: 'assistant', content: 'Checking.', timestamp: now })
    })
    expect(listed()).toEqual([content])

    const requestId = sendToThread.mock.calls[1]![1].requestId
    const queueItem = { id: 'queue-1', threadId: 'thread-a', content, enqueuedAt: now, order: 1, intent: 'normal', state: 'pending', source: 'gui', clientRequestId: requestId }
    await act(async () => {
      for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [queueItem] })
    })
    expect(listed()).toEqual([content])
  })

  it('starts a turn for a message sent after a Stop held the queue, and shows it once', async () => {
    const now = new Date().toISOString()
    // The service starts the turn at once; its send answers when that turn ends.
    orchestrator.sendToThread = vi.fn(() => new Promise(() => undefined))
    await mount()
    // A Stop ended the last turn: the message queued before it waits for the person.
    await act(async () => {
      for (const listener of listeners['queue.onUpdated'] ?? []) {
        listener({ threadId: 'thread-a', items: [{ id: 'queue-1', threadId: 'thread-a', content: 'Held message', enqueuedAt: now, order: 1, intent: 'normal', state: 'pending', source: 'gui', heldAfterStop: true }] })
      }
    })
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await send('After the Stop')

    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().messages.map((message) => message.content)).toContain('After the Stop')
    expect([...host.querySelectorAll('.test-queue li')].map((item) => item.textContent)).toEqual(['Held message'])
  })

  it('takes a message painted in the queue out of it when the service started its turn instead', async () => {
    const now = new Date().toISOString()
    orchestrator.sendToThread = vi.fn(() => new Promise(() => undefined))
    await mount()
    // The window still lists a message waiting in the queue, so the send is painted there.
    await act(async () => {
      for (const listener of listeners['queue.onUpdated'] ?? []) {
        listener({ threadId: 'thread-a', items: [{ id: 'queue-1', threadId: 'thread-a', content: 'Waiting message', enqueuedAt: now, order: 1, intent: 'normal', state: 'pending', source: 'gui' }] })
      }
    })
    await send('Sent now')
    const listed = () => [...host.querySelectorAll('.test-queue li')].map((item) => item.textContent)
    expect(listed()).toEqual(['Waiting message', 'Sent now'])

    // The service started it as a turn: the transcript shows it while the send is still on its way.
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => {
      useAppStore.setState({ messages: [...useAppStore.getState().messages, { id: 'm-2', role: 'user', content: 'Sent now', timestamp: now }] as never })
    })
    await settle()
    expect(listed()).toEqual(['Waiting message'])
  })

  it('stops showing busy and shows the service notice again when reconnecting fails', async () => {
    orchestrator.retryConnection = vi.fn(async () => { throw new Error('ipc closed') })
    await mount()
    await act(async () => { for (const listener of listeners['orchestrator.onConnectionFailed'] ?? []) listener({}) })
    await settle()
    expect(host.textContent).toContain(SERVICE_LOST_TITLE)

    const reconnect = host.querySelector<HTMLButtonElement>(`button[aria-label="${SERVICE_LOST_RECONNECT}"]`)!
    await act(async () => { reconnect.click() })
    await settle()

    expect(orchestrator.retryConnection).toHaveBeenCalledWith('thread-a')
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    expect(useAppStore.getState().pendingPromptSends).toEqual({})
    expect(host.textContent).toContain(SERVICE_LOST_TITLE)
  })
})
