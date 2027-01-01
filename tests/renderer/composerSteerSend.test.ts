// @vitest-environment jsdom
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubImageWorker, wholePng } from './imageWorkerStub'
import type { OrchestratorResponse, OrchestratorSendRequest, QueuedMessage } from '../../src/shared/types'
import { SERVICE_LOST_RECONNECT, SERVICE_LOST_TITLE } from '../../src/renderer/components/ServiceLostNotice'
import { idOfCreate } from './requestedThread'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The shell shows the composer and queue. The transcript it receives is kept for the checks.
const transcript = vi.hoisted(() => ({ messages: [] as Array<{ id: string; role: string; parts?: Array<{ type: string; text?: string }>; metadata?: { steered?: boolean } }> }))
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create, Fragment } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  const { QueuedMessages } = await import('../../src/renderer/components/QueuedMessages')
  return {
    MousseAgentChatShell: ({ composer, messages, queue }: { composer: never; messages: typeof transcript.messages; queue: never }) => {
      transcript.messages = messages
      return create(ComposerNoticeProvider, null, create(Fragment, null, queue ? create(QueuedMessages, { queue }) : null, composer))
    }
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
    skills: section('skills', { list: () => Promise.resolve({ skills: [] }) }),
    // Each inline image also goes as its file: a pasted one is written to a temporary file.
    threads: section('threads', { attachmentPath: async (file: File) => `/tmp/mousse-pasted/1/${file.name}`, keepAttachment: async (_threadId: string, path: string) => path }),
    fileDrag: section('fileDrag', { pathOf: () => '' })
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

async function mount(configure?: () => void, withTitleBar = false): Promise<void> {
  stubBridge()
  configure?.()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  const title = withTitleBar ? await import('../../src/renderer/components/TitleBar') : null
  const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
  await act(async () => root.render(createElement(Fragment, null,
    title ? createElement(title.TitleBar) : null,
    createElement(OrchestratorChat),
    withTitleBar ? createElement(ToastHost) : null)))
  await settle()
}

const composerInput = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!

async function typeDraft(text: string): Promise<void> {
  const input = composerInput()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function send(text: string, init: KeyboardEventInit = {}): Promise<void> {
  await typeDraft(text)
  await act(async () => { composerInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init })) })
  await settle()
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat'); await import('../../src/renderer/components/TitleBar') }, 120_000)

beforeEach(async () => {
  stubImageWorker()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  listeners = {}
  orchestrator = {}
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, pendingPromptSends: {}, turnStates: {}, threadActivity: { 'thread-a': 'processing' },
    activeThreadId: 'thread-a', openingComposerDraft: null, composerDraftMoves: [],
    composerDrafts: {}, composerWorkspaceDrafts: {}, projects: [], lastNewThreadProjectId: null, sidebarMode: 'projects',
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

describe('a steer from the composer', () => {
  // The turn could not take the steer yet (it is still being set up): the message goes with Steer, and the service sends
  // it into the turn. Another thread opened before the send answers changes nothing about it.
  it('goes with its Steer, so the service keeps it for the turn even if another thread opens before the send answers', async () => {
    let answer!: (result: unknown) => void
    const accepted = new Promise((resolve) => { answer = resolve })
    orchestrator.steer = vi.fn(async () => false)
    orchestrator.sendToThread = vi.fn(() => accepted)
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    const promote = vi.fn(async () => ({ ok: true }))
    bridge.queue.promoteToSteer = promote
    await send('Use the id', { ctrlKey: true })
    expect(orchestrator.sendToThread).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ content: 'Use the id', steer: true }))

    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => { useAppStore.getState().switchToThread('thread-b') })
    const queueItem = { id: 'q-first', threadId: 'thread-a', content: 'Use the id', state: 'steering', intent: 'steer', steerRunId: 'run-1', enqueuedAt: new Date().toISOString(), order: 0 }
    await act(async () => { answer({ message: '', actions: [], queued: true, queueItem, steerApplied: true }) })
    // Nothing more to do here: the service took it, once.
    expect(promote).not.toHaveBeenCalled()
  })

  it('does not send a queue item into a later turn when its intended turn ended', async () => {
    let answer!: (result: unknown) => void
    const accepted = new Promise((resolve) => { answer = resolve })
    orchestrator.steer = vi.fn(async () => false)
    orchestrator.sendToThread = vi.fn(() => accepted)
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    const promote = vi.fn(async () => ({ ok: true }))
    bridge.queue.promoteToSteer = promote
    await send('Use the id', { ctrlKey: true })

    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await act(async () => { useAppStore.getState().switchToThread('thread-b') })
    const queueItem = { id: 'q-first', threadId: 'thread-a', content: 'Use the id', state: 'pending', intent: 'normal', enqueuedAt: new Date().toISOString(), order: 0 }
    await act(async () => { answer({ message: '', actions: [], queued: true, queueItem }) })
    expect(promote).not.toHaveBeenCalled()
  })

  it('is not sent again when its request gets no answer: the thread is read again, and the text comes back only if it did not arrive', async () => {
    orchestrator.steer = vi.fn(async () => { throw new Error('reply lost') })
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [], queued: true }))
    orchestrator.send = vi.fn(async () => ({ message: '', actions: [], queued: true }))
    const select = vi.fn(async () => undefined)
    const list = vi.fn(async () => [])
    ;(window as unknown as { mousse: Record<string, unknown> }).mousse = (window as unknown as { mousse: Record<string, unknown> }).mousse
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    bridge.threads.select = select
    bridge.queue.list = list
    await send('Use the id', { ctrlKey: true })
    await settle(20)
    expect(orchestrator.steer).toHaveBeenCalledTimes(1)
    // Never sent a second time as a queued message.
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(orchestrator.send).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledWith('thread-a')
    // It did not arrive: the text is back in the composer.
    expect(host.querySelector<HTMLTextAreaElement>('.composer-input')!.value).toBe('Use the id')
  })

  it('does not come back as a draft when it replied to a message and the queue has it, though its request got no answer', async () => {
    const { setComposerReply } = await import('../../src/renderer/lib/composerReply')
    const { withoutQuoteSourcesNote } = await import('../../src/shared/quoteSources')
    const steer = vi.fn(async (_text: string, _threadId?: string) => { throw new Error('reply lost') })
    orchestrator.steer = steer
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    bridge.threads.select = vi.fn(async () => undefined)
    bridge.queue.list = vi.fn(async () => [{ id: 'q-l', threadId: 'thread-a', content: withoutQuoteSourcesNote(steer.mock.calls[0]![0]), intent: 'steer', state: 'steering' }])
    await act(async () => { setComposerReply('thread-a', { messageId: 'm-1', text: 'First message' }) })
    await send('Use the id', { ctrlKey: true })
    await settle(20)
    expect(steer).toHaveBeenCalledTimes(1)
    expect(composerInput().value).toBe('')
  })

  it('restores the text immediately with the refusal reason on a definite refusal, without refreshing or resending', async () => {
    orchestrator.steer = vi.fn(async () => ({ refused: true, code: 'computer_offline', message: 'Mac mini is offline.' }))
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [], queued: true }))
    orchestrator.send = vi.fn(async () => ({ message: '', actions: [], queued: true }))
    const select = vi.fn(async () => undefined)
    const list = vi.fn(async () => [])
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    bridge.threads.select = select
    bridge.queue.list = list
    await act(async () => {
      for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [] })
    })
    await send('Use the id', { ctrlKey: true })
    await settle(20)
    expect(orchestrator.steer).toHaveBeenCalledTimes(1)
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(orchestrator.send).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Mac mini is offline.')
    expect(host.querySelector<HTMLTextAreaElement>('.composer-input')!.value).toBe('Use the id')
  })

  it('checks the thread without resending when main reports an uncertain steer outcome', async () => {
    orchestrator.steer = vi.fn(async () => 'uncertain')
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [], queued: true }))
    orchestrator.send = vi.fn(async () => ({ message: '', actions: [], queued: true }))
    const select = vi.fn(async () => undefined)
    const list = vi.fn(async () => [])
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    bridge.threads.select = select
    bridge.queue.list = list
    await send('Use the id', { ctrlKey: true })
    await settle(20)
    expect(orchestrator.steer).toHaveBeenCalledTimes(1)
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(orchestrator.send).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledWith('thread-a')
    expect(list).toHaveBeenCalledWith('thread-a')
    const { STEER_NOT_ARRIVED } = await import('../../src/renderer/components/OrchestratorChat')
    expect(host.textContent).toContain(STEER_NOT_ARRIVED)
    expect(host.querySelector<HTMLTextAreaElement>('.composer-input')!.value).toBe('Use the id')
  })
})

describe('the composer while the thread works with no turn of its own running here', () => {
  /** The thread as the sidebar shows it, while this window has no running turn for it; `monitor`: its agent left one running. */
  const showThread = async (activity: 'processing' | 'waiting' | 'completed', monitor = false) => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const work = { threadId: 'thread-a', items: [{ id: 'm1', kind: 'command', description: 'Watch the build' }], providerWork: false }
    await act(async () => useAppStore.setState({
      turnStates: { 'thread-a': { phase: 'completed', turnId: 'run-1' } } as never, threadActivity: { 'thread-a': activity },
      backgroundWorkByThread: (monitor ? { 'thread-a': work } : {}) as never
    }))
  }

  // The service reports Waiting for 8 seconds after every turn, before Done (`THREAD_DONE_DELAY_MS`).
  it('is ready for the next message as soon as its reply ends, while the thread still shows Waiting with nothing running', async () => {
    orchestrator.steer = vi.fn(async () => true)
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [] }))
    await showThread('waiting', true)
    await mount()
    expect(composerInput().placeholder).toContain('Sends after this reply')
    expect(host.querySelector('button[aria-label="Stop run"]')).not.toBeNull()

    await showThread('waiting')
    expect(composerInput().placeholder).toContain('Ask anything')
    expect(host.querySelector('button[aria-label="Stop run"]')).toBeNull()
    await send('Next task', { ctrlKey: true })
    expect(orchestrator.steer).not.toHaveBeenCalled()
    expect(orchestrator.sendToThread).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ content: 'Next task' }))
  })

  it('steers while the thread shows working, or waiting for its background work, and sends as usual once it is done', async () => {
    orchestrator.steer = vi.fn(async () => true)
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [] }))
    orchestrator.send = vi.fn(async () => ({ message: '', actions: [] }))
    await showThread('waiting', true)
    await mount()
    await send('Use the id', { ctrlKey: true })
    expect(orchestrator.steer).toHaveBeenCalledWith('Use the id', 'thread-a')
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()

    await showThread('processing')
    await settle()
    await send('And the name', { ctrlKey: true })
    expect(orchestrator.steer).toHaveBeenLastCalledWith('And the name', 'thread-a')

    // Done: the same keys send a message that starts a turn.
    await showThread('completed')
    await settle()
    await send('Next task', { ctrlKey: true })
    expect(orchestrator.steer).toHaveBeenCalledTimes(2)
    expect((orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls.length + (orchestrator.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1)
  })
})

describe('a steer the running turn could not take', () => {
  it('is said to be queued, not shown as steered, and is not sent again', async () => {
    orchestrator.steer = vi.fn(async () => 'queued')
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [], queued: true }))
    await mount()
    await send('Use the id', { ctrlKey: true })
    await settle()
    expect(orchestrator.steer).toHaveBeenCalledTimes(1)
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    const { STEER_QUEUED } = await import('../../src/renderer/components/OrchestratorChat')
    expect(host.textContent).toContain(STEER_QUEUED)
    expect(host.querySelector<HTMLTextAreaElement>('.composer-input')!.value).toBe('')
  })
})

describe('a steer with an image', () => {
  it('sends Steer and the image together to the service', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:shot', revokeObjectURL: () => undefined }))
    orchestrator.steer = vi.fn(async () => true)
    const queueItem = { id: 'q-shot', threadId: 'thread-a', content: 'Look at this', state: 'steering', intent: 'steer', enqueuedAt: new Date().toISOString(), order: 0 }
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [], queued: true, queueItem, steerApplied: true }))
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    const promoteToSteer = vi.fn(async () => ({ ok: true }))
    bridge.queue.promoteToSteer = promoteToSteer
    bridge.queue.list = vi.fn(async () => [])

    // A screenshot pasted into the composer.
    const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
    const shot = new File([wholePng()], 'shot.png', { type: 'image/png' })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => shot }], files: [], getData: () => '' } })
    await act(async () => { input.dispatchEvent(paste) })
    await settle()
    await send('Look at this', { ctrlKey: true })
    await settle(20)

    // The text-only steer would drop the image: not used.
    expect(orchestrator.steer).not.toHaveBeenCalled()
    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(1)
    const [threadId, request] = (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { content: string; steer?: boolean; images?: Array<{ mimeType: string; data: string }> }]
    expect(threadId).toBe('thread-a')
    expect(request.content).toMatch(/^Look at this\n\n\[Attached files: /)
    expect(request.images).toEqual([expect.objectContaining({ mimeType: 'image/png', data: Buffer.from(wholePng()).toString('base64') })])
    expect(request.steer).toBe(true)
    expect(promoteToSteer).not.toHaveBeenCalled()
  })

  it('sends Steer and the image together to a thread on another computer', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:shot', revokeObjectURL: () => undefined }))
    const remote = 'nod_0123456789abcdefghjkmnpqrs:thread-r'
    const now = new Date().toISOString()
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      activeThreadId: remote,
      threadActivity: { [remote]: 'processing' },
      threads: [{ id: remote, node: 'nod_0123456789abcdefghjkmnpqrs', name: 'R', createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never
    })
    orchestrator.steer = vi.fn(async () => true)
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [], accepted: true, steerApplied: true }))
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    const promoteToSteer = vi.fn(async () => ({ ok: true }))
    bridge.queue.promoteToSteer = promoteToSteer
    bridge.queue.list = vi.fn(async () => [])

    const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
    const shot = new File([wholePng()], 'shot.png', { type: 'image/png' })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => shot }], files: [], getData: () => '' } })
    await act(async () => { input.dispatchEvent(paste) })
    await settle()
    await send('Look at this', { ctrlKey: true })
    await settle(20)

    // One send, with Steer: that computer puts it into the running turn, as a send here does. No second Send now.
    expect(orchestrator.steer).not.toHaveBeenCalled()
    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(1)
    const [threadId, request] = (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0] as [string, OrchestratorSendRequest & { steer?: boolean }]
    expect(threadId).toBe(remote)
    expect(request.images).toEqual([expect.objectContaining({ mimeType: 'image/png' })])
    expect(request.steer).toBe(true)
    expect(promoteToSteer).not.toHaveBeenCalled()
  })
})

/** The words of the steered messages the conversation shows. */
const steeredShown = () =>
  transcript.messages
    .filter((message) => message.role === 'user' && message.metadata?.steered)
    .map((message) => (message.parts ?? []).filter((part) => part.type === 'text').map((part) => part.text).join(''))

describe('a steer on its way into the reply', () => {
  it('shows once from the click through the service listing it and the turn reading it', async () => {
    // The thread's turn runs: the transcript's last turn is the one the steer joins.
    const { useAppStore: store } = await import('../../src/renderer/stores/appStore')
    store.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-1' } } as never })
    let answer!: (value: boolean) => void
    orchestrator.steer = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve }))
    await mount()
    await send('Use the id', { ctrlKey: true })
    expect(host.querySelector<HTMLTextAreaElement>('.composer-input')!.value).toBe('')
    expect(steeredShown()).toEqual(['Use the id'])
    expect(store.getState().messages.some((message) => message.steered && message.id.startsWith('optimistic:'))).toBe(true)

    // The service lists it as the turn's steer: it shows in the reply, not in the queue.
    const steer = { id: 'q-s', threadId: 'thread-a', content: 'Use the id', state: 'steering', intent: 'steer', steerRunId: 'run-1', enqueuedAt: new Date().toISOString(), order: 0 }
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [steer] }) })
    await settle()
    expect(steeredShown()).toEqual(['Use the id'])
    expect(host.querySelector('[data-queued-id]')).toBeNull()

    // The turn reads it: the row the service writes has its id, and replaces it in place. Shown once.
    const { landMessage } = await import('../../src/renderer/stores/liveTextStore')
    await act(async () => {
      landMessage({ id: 'q-s', role: 'user', content: 'Use the id', timestamp: new Date(Date.now() + 1000).toISOString(), steered: true }, () => {})
    })
    expect(steeredShown()).toEqual(['Use the id'])
    await act(async () => { answer(true) })
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [] }) })
    await settle()
    expect(steeredShown()).toEqual(['Use the id'])
  })

  it('shows once when it replies to a message: the service lists it without the note of where its quote is from', async () => {
    const { useAppStore: store } = await import('../../src/renderer/stores/appStore')
    const { setComposerReply } = await import('../../src/renderer/lib/composerReply')
    const { withoutQuoteSourcesNote } = await import('../../src/shared/quoteSources')
    store.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-1' } } as never })
    const steer = vi.fn((_text: string, _threadId?: string) => new Promise<boolean>(() => undefined))
    orchestrator.steer = steer
    await mount()
    await act(async () => { setComposerReply('thread-a', { messageId: 'm-1', text: 'First message' }) })
    await send('Use the id', { ctrlKey: true })
    const sent = steer.mock.calls[0]![0]
    expect(sent).not.toBe(withoutQuoteSourcesNote(sent))
    expect(steeredShown()).toHaveLength(1)

    const item = { id: 'q-r', threadId: 'thread-a', content: withoutQuoteSourcesNote(sent), state: 'steering', intent: 'steer', steerRunId: 'run-1', enqueuedAt: new Date().toISOString(), order: 0 }
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [item] }) })
    expect(steeredShown()).toHaveLength(1)
  })

  it('shows after the steers sent before it, whether the service lists those yet or the turn has read them', async () => {
    const { useAppStore: store } = await import('../../src/renderer/stores/appStore')
    store.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-1' } } as never })
    orchestrator.steer = vi.fn(() => new Promise<boolean>(() => undefined))
    await mount()
    await send('sent first', { ctrlKey: true })
    await send('sent second', { ctrlKey: true })
    expect(steeredShown()).toEqual(['sent first', 'sent second'])

    // The service has the first; the second is still on its way.
    const first = { id: 'q-1', threadId: 'thread-a', content: 'sent first', state: 'steering', intent: 'steer', steerRunId: 'run-1', enqueuedAt: new Date().toISOString(), order: 0 }
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [first] }) })
    expect(steeredShown()).toEqual(['sent first', 'sent second'])

    // The turn reads the first, by a clock ahead of this window's (or simply after the second was typed).
    const { landMessage } = await import('../../src/renderer/stores/liveTextStore')
    await act(async () => {
      landMessage({ id: 'q-1', role: 'user', content: 'sent first', timestamp: new Date(Date.now() + 5000).toISOString(), steered: true }, () => {})
      for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [] })
    })
    expect(steeredShown()).toEqual(['sent first', 'sent second'])
  })

  it('leaves the reply when the turn could not take it: it is in the queue instead', async () => {
    orchestrator.steer = vi.fn(async () => 'queued')
    await mount()
    await send('Use the id', { ctrlKey: true })
    await settle()
    expect(steeredShown()).toEqual([])
  })

  it('keeps one row when Stop sends an unread steer back to the queue', async () => {
    const { useAppStore: store } = await import('../../src/renderer/stores/appStore')
    store.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-1' } } as never })
    orchestrator.steer = vi.fn(async () => true)
    await mount()
    await send('Use the id', { ctrlKey: true })
    expect(steeredShown()).toEqual(['Use the id'])

    // Stop lands before this window sees the queued steer. The first list already holds it for the next turn.
    const item = { id: 'q-stop', threadId: 'thread-a', content: 'Use the id', intent: 'normal', state: 'pending', heldAfterStop: true, enqueuedAt: new Date().toISOString(), order: 0 }
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [item] }) })
    expect(host.querySelector('[data-queued-id="q-stop"]')?.textContent).toContain('Use the id')
    expect(steeredShown()).toEqual([])
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [] }) })
    expect(steeredShown()).toEqual([])
  })
})

describe('a steer made while a prompt is on its way', () => {
  it('is a steer even before the thread reports the turn running: it joins that turn once it can, not the end of the queue', async () => {
    // The thread had a turn before; the new one is not reported running yet (no turn state, no activity).
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({ turnStates: { 'thread-a': { phase: 'completed', turnId: 'run-1' } } as never })
    // The turn is still being set up: it takes no steer yet.
    orchestrator.steer = vi.fn(async () => false)
    const queueItem = { id: 'q-steer', threadId: 'thread-a', content: 'Use the id', state: 'steering', intent: 'steer', steerRunId: 'run-2', enqueuedAt: new Date().toISOString(), order: 0 }
    orchestrator.sendToThread = vi.fn((_thread: string, request: { content: string }) =>
      request.content === 'Use the id' ? Promise.resolve({ message: '', actions: [], queued: true, queueItem, steerApplied: true }) : new Promise(() => undefined))
    await mount()
    const bridge = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    const promoteToSteer = vi.fn(async () => ({ ok: true }))
    bridge.queue.promoteToSteer = promoteToSteer
    bridge.queue.list = vi.fn(async () => [])

    await send('Fix the login bug')
    await send('Use the id', { ctrlKey: true })
    await settle()

    expect(orchestrator.steer).not.toHaveBeenCalled()
    expect(orchestrator.sendToThread).toHaveBeenCalledWith('thread-a', expect.objectContaining({ content: 'Use the id', steer: true }))
    expect(promoteToSteer).not.toHaveBeenCalled()
    // It waits first in the queue for the turn being set up, never in the finished reply; it cannot be sent again.
    const row = host.querySelector<HTMLElement>('[data-queued-id="q-steer"]')!
    expect(row.textContent).toContain('Use the id')
    expect(row.querySelector<HTMLButtonElement>('.queued-message-send')!.disabled).toBe(true)
    expect(steeredShown()).toEqual([])
  })
})

async function clickNewThread(project?: string): Promise<void> {
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="New thread"]')!.click() })
  if (project) {
    // The picker opens over the whole window, outside the title bar.
    const picker = document.querySelector('[role="dialog"][aria-label="New thread"]')!
    const choice = picker.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]')!
    expect(choice.textContent).toContain(project)
    await act(async () => { choice.click() })
  }
}
const newDraft = { id: 'draft', name: 'New Chat', createdAt: '', updatedAt: '', order: 0, worktreeEnabled: false, settingsRevision: 1 }

// The chat holding unsent text is a draft of its own: New thread opens a fresh chat beside it, and the text is there
// again when the person goes back to that chat.
async function expectDraftKeptBesideFreshChat(text: string, project?: string) {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { selectThread } = await import('../../src/renderer/lib/threadActions')
  const fresh = { ...newDraft, id: 'fresh' }
  window.mousse.threads.create = vi.fn(async () => fresh)
  await clickNewThread(project)
  await act(async () => { await vi.waitFor(() => expect(useAppStore.getState().activeThreadId).toBe(fresh.id)) })
  expect(window.mousse.threads.create).toHaveBeenCalledOnce()
  expect(composerInput().value).toBe('')
  expect(useAppStore.getState().composerDrafts[newDraft.id]).toBe(text)
  await act(async () => { await selectThread(newDraft.id) })
  expect(useAppStore.getState().activeThreadId).toBe(newDraft.id)
  expect(composerInput().value).toBe(text)
}

it('lets the person type in New Thread while the service is still making its draft', async () => {
  await mount(undefined, true)
  let finish!: (thread: typeof newDraft) => void
  window.mousse.threads.create = vi.fn(() => new Promise((resolve) => { finish = resolve }))
  window.mousse.threads.select = vi.fn(async () => undefined)

  await clickNewThread()
  expect(transcript.messages).toEqual([])
  expect(composerInput().disabled).toBe(false)
  await typeDraft('Draft written before the service replied')
  await act(async () => { finish(newDraft) })
  expect(composerInput().value).toBe('Draft written before the service replied')
  expect(window.mousse.threads.select).toHaveBeenCalledExactlyOnceWith(newDraft.id)
})

it('shows New Thread in another project at once, on this computer or another, with its box in use, and keeps the words of the one before', async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { createAndSelectProjectThread, selectThread } = await import('../../src/renderer/lib/threadActions')
  const project = (id: string, node?: string) => ({ id, name: id, path: `/${id}`, createdAt: '', order: 0, ...(node ? { node } : {}) })
  useAppStore.setState({ projects: [project('orchard'), project('lighthouse', 'node-b')] as never })
  await mount()
  const made: Array<(thread: typeof newDraft) => void> = []
  // Words typed for another computer also make a chat there (`remoteChatPreparation.ts`), which is not these two.
  window.mousse.threads.create = vi.fn((_name?: string, _projectId?: string, opts?: { node?: string }) => new Promise((resolve) => { if (!opts?.node) made.push(resolve as never) }))
  window.mousse.threads.select = vi.fn(async () => undefined)
  const press = (id: string) => act(async () => { void createAndSelectProjectThread(id) })
  const shownProject = () => useAppStore.getState().composerWorkspaceDrafts.__blank__?.projectId

  await press('orchard')
  expect(document.activeElement).toBe(composerInput())
  await typeDraft('Orchard words')
  await typeDraft('Orchard words, still being typed')
  await press('lighthouse')
  expect(shownProject()).toBe('lighthouse')
  expect(composerInput().value).toBe('')
  expect(document.activeElement).toBe(composerInput())
  await typeDraft('Lighthouse words')
  // Back to the first: the same chat, whose thread is already being made.
  await press('orchard')
  expect(shownProject()).toBe('orchard')
  expect(composerInput().value).toBe('Orchard words, still being typed')
  expect(composerInput().selectionStart).toBe(composerInput().value.length)
  expect(made).toHaveLength(2)

  // Each thread takes its own words. The box of the one on screen stays in use as its thread is made.
  await act(async () => made[1]!({ ...newDraft, id: 'lighthouse-chat' }))
  expect(useAppStore.getState().activeThreadId).toBeNull()
  const box = composerInput()
  await typeDraft('Orchard words, still being typed now')
  await act(async () => made[0]!({ ...newDraft, id: 'orchard-chat' }))
  expect(useAppStore.getState().activeThreadId).toBe('orchard-chat')
  expect(composerInput()).toBe(box)
  expect(document.activeElement).toBe(box)
  expect(box.value).toBe('Orchard words, still being typed now')
  await act(async () => { await selectThread('lighthouse-chat') })
  expect(composerInput().value).toBe('Lighthouse words')
  expect(useAppStore.getState().composerWorkspaceDrafts['lighthouse-chat']).toMatchObject({ projectId: 'lighthouse', node: 'node-b' })
})

it('brings back the words of a new chat whose thread could not be made while another project showed', async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
  useAppStore.setState({ projects: ['orchard', 'lighthouse'].map((id) => ({ id, name: id, path: `/${id}`, createdAt: '', order: 0 })) as never })
  await mount()
  let fail!: (error: Error) => void
  window.mousse.threads.create = vi.fn((_name?: string, projectId?: string) => projectId === 'orchard'
    ? new Promise<never>((_resolve, reject) => { fail = reject })
    : new Promise<never>(() => undefined))
  await act(async () => { void createAndSelectProjectThread('orchard') })
  await typeDraft('Orchard words')
  await act(async () => { void createAndSelectProjectThread('lighthouse') })
  await act(async () => { fail(new Error('Service unavailable')) })
  expect(composerInput().value).toBe('')
  await act(async () => { void createAndSelectProjectThread('orchard') })
  expect(composerInput().value).toBe('Orchard words')
})

it('keeps a late selection echo out of a new draft and leaves a later thread selected', async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { selectThread } = await import('../../src/renderer/lib/threadActions')
  const later = { ...newDraft, id: 'later', projectId: 'elsewhere' }
  useAppStore.getState().upsertThread(later)
  await mount(undefined, true)
  let finish!: (thread: typeof newDraft) => void
  window.mousse.threads.create = vi.fn(() => new Promise((resolve) => { finish = resolve }))
  window.mousse.threads.select = vi.fn(async () => undefined)

  await clickNewThread()
  await act(async () => useAppStore.getState().switchToThread('thread-a', { keepWorkspace: true }))
  expect(transcript.messages).toEqual([])
  await typeDraft('Keep this draft for when I return')
  await act(async () => { await selectThread(later.id) })
  await act(async () => { finish(newDraft) })
  expect(useAppStore.getState().activeThreadId).toBe(later.id)
  expect(window.mousse.threads.select).toHaveBeenCalledExactlyOnceWith(later.id)
  expect(window.mousse.threads.create).toHaveBeenCalledOnce()
  await expectDraftKeptBesideFreshChat('Keep this draft for when I return')
})

it('sends the first message of a chat still being made there, also when the person leaves it for another chat', async () => {
  orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [], queued: true }))
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { selectThread } = await import('../../src/renderer/lib/threadActions')
  const later = { ...newDraft, id: 'later', projectId: 'elsewhere' }
  useAppStore.setState({
    lastNewThreadProjectId: 'project',
    projects: [{ id: 'project', name: 'Project', path: '/project', createdAt: '', order: 0, newThread: { permissionMode: 'accept_edits' } }]
  })
  useAppStore.getState().upsertThread(later)
  await mount(undefined, true)
  // New thread's own empty chat never answers; the message's chat does when the test says so.
  let finish!: () => void
  let made = ''
  window.mousse.threads.create = vi.fn(async (_name, projectId, opts) => {
    if (!opts?.requestId) return new Promise<never>(() => undefined)
    made = await idOfCreate(opts)
    await new Promise<void>((resolve) => { finish = resolve })
    return { ...newDraft, id: made, projectId, permissionMode: 'accept_edits' as const }
  })
  window.mousse.threads.select = vi.fn(async () => undefined)

  await clickNewThread('Project')
  await send('Sent before leaving')
  expect(transcript.messages.map((message) => message.parts?.[0]?.text)).toContain('Sent before leaving')
  expect(orchestrator.sendToThread).not.toHaveBeenCalled()
  await act(async () => { await selectThread(later.id) })
  await act(async () => { finish() })
  await act(async () => { await vi.waitFor(() => expect(orchestrator.sendToThread).toHaveBeenCalledOnce()) })
  expect(orchestrator.sendToThread).toHaveBeenCalledWith(made, expect.objectContaining({ content: 'Sent before leaving' }))
  expect(useAppStore.getState().activeThreadId).toBe(later.id)
  expect(composerInput().value).toBe('')
  expect(useAppStore.getState().composerDrafts[made] ?? '').toBe('')
})

it('keeps the text available when creating the draft fails and Retry succeeds', async () => {
  const { dismissToast } = await import('../../src/renderer/components/ui/Toast')
  await mount(undefined, true)
  let fail!: (error: Error) => void
  const create = vi.fn()
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    .mockResolvedValueOnce(newDraft)
  window.mousse.threads.create = create
  window.mousse.threads.select = vi.fn(async () => undefined)
  try {
    await clickNewThread()
    await typeDraft('Recover this draft')
    await act(async () => { fail(new Error('Service unavailable')) })
    expect(composerInput().value).toBe('Recover this draft')
    expect(document.body.textContent).toContain('Service unavailable')
    const retry = [...document.querySelectorAll('button')].find((button) => button.textContent === 'Retry')
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    expect(window.mousse.threads.select).toHaveBeenCalledExactlyOnceWith(newDraft.id)
    expect(composerInput().value).toBe('Recover this draft')
  } finally {
    await act(async () => { dismissToast() })
  }
})

it('starts A and B independently and keeps ordinary and Steer sends with A before acknowledgements', async () => {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { createAndSelectThread, selectThread } = await import('../../src/renderer/lib/threadActions')
  const now = new Date().toISOString()
  // Each with a mode of its own: a first message in a chat without one waits for the profile's settings, which this
  // stub never answers.
  const draft = (id: string) => ({ id, name: 'New Chat', createdAt: now, updatedAt: now, order: 0, settingsRevision: 1, worktreeEnabled: false, permissionMode: 'accept_edits' as const })
  useAppStore.setState({ threads: [draft('thread-a')], threadActivity: {}, messages: [], lastNewThreadProjectId: null })
  const sends: Array<{ threadId: string; request: OrchestratorSendRequest; answer: (response: OrchestratorResponse) => void }> = []
  orchestrator.sendToThread = vi.fn((threadId: string, request: OrchestratorSendRequest) =>
    new Promise<OrchestratorResponse>((answer) => sends.push({ threadId, request, answer }))
  )
  orchestrator.steer = vi.fn(async () => false)
  await mount()
  const create = vi.fn(async () => draft('thread-b'))
  window.mousse.threads.create = create
  window.mousse.threads.select = vi.fn(async () => undefined)
  // The service shows a turn as it accepts its message, and says so when asked.
  window.mousse.platformRequest.request = ((method: string) => method === 'orchestrator.sendAccepted' ? Promise.resolve({ accepted: true }) : new Promise(() => undefined)) as typeof window.mousse.platformRequest.request

  await send('First A')
  await act(async () => { await vi.waitFor(() => expect(sends).toHaveLength(1)) })
  expect(sends[0]).toMatchObject({ threadId: 'thread-a', request: { content: 'First A' } })
  await act(async () => { await createAndSelectThread() })
  expect(create).toHaveBeenCalledOnce()
  expect(useAppStore.getState().activeThreadId).toBe('thread-b')

  await send('First B')
  await act(async () => { await vi.waitFor(() => expect(sends).toHaveLength(2)) })
  expect(sends[1]).toMatchObject({ threadId: 'thread-b', request: { content: 'First B' } })
  await act(async () => useAppStore.setState({ turnStates: {
    'thread-a': { threadId: 'thread-a', phase: 'queued', turnId: 'run-a', updatedAt: now },
    'thread-b': { threadId: 'thread-b', phase: 'queued', turnId: 'run-b', updatedAt: now }
  } }))
  await act(async () => { await selectThread('thread-a') })
  expect(transcript.messages.map((message) => message.parts?.[0]?.text)).toContain('First A')

  // Identical text still represents two different requests with different intent.
  await send('Follow up')
  await send('Follow up', { ctrlKey: true })
  expect(sends.slice(2).map(({ threadId, request }) => [threadId, request.content, request.steerRunId])).toEqual([
    ['thread-a', 'Follow up', undefined], ['thread-a', 'Follow up', 'run-a']
  ])
  expect(sends[2]!.request.requestId).not.toBe(sends[3]!.request.requestId)
  expect(orchestrator.steer).not.toHaveBeenCalled()
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-queued-id]')]
  expect(rows()).toHaveLength(2)
  expect(rows().every((row) => row.textContent?.includes('Follow up'))).toBe(true)
  // The Steer waits for its turn: it cannot be sent again.
  const fixed = () => rows().filter((row) => row.querySelector<HTMLButtonElement>('.queued-message-send')?.getAttribute('aria-label') === 'Sent into the running reply')
  expect(fixed()).toHaveLength(1)

  await act(async () => { await selectThread('thread-b') })
  expect(rows()).toHaveLength(0)
  expect(transcript.messages.map((message) => message.parts?.[0]?.text)).toContain('First B')
  const saved = sends.slice(2).map(({ request }, index): QueuedMessage => ({
    id: `saved-${index}`, threadId: 'thread-a', clientRequestId: request.requestId, content: request.content,
    enqueuedAt: now, order: index,
    ...(request.steer ? { state: 'steering' as const, intent: 'steer' as const, steerRunId: 'run-a' } : { state: 'pending' as const, intent: 'normal' as const })
  }))
  await act(async () => sends.slice(2).forEach(({ answer }, index) => answer({ message: '', actions: [], queued: true, queueItem: saved[index] })))
  await act(async () => { await selectThread('thread-a') })
  expect(rows().map((row) => row.dataset.queuedId)).toEqual(['saved-0', 'saved-1'])
  await act(async () => {
    for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: saved })
  })
  expect(rows().map((row) => row.dataset.queuedId)).toEqual(['saved-0', 'saved-1'])
  expect(fixed().map((row) => row.dataset.queuedId)).toEqual(['saved-1'])
})

describe('follow-ups while switching between starting threads', () => {
  const now = new Date().toISOString()
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-queued-id]')]
  const updateQueue = async (threadId: string, items: QueuedMessage[]) => {
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId, items }) })
  }
  const openThreads = async (queueList?: typeof window.mousse.queue.list) => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { selectThread } = await import('../../src/renderer/lib/threadActions')
    const threads = ['thread-a', 'thread-b'].map((id, order) => ({ id, name: id, order, createdAt: now, startedAt: now, updatedAt: now }))
    useAppStore.setState({
      threads, composerDrafts: {},
      turnStates: Object.fromEntries(threads.map(({ id }) => [id, { threadId: id, phase: 'queued', turnId: 'run-' + id, updatedAt: now }]))
    })
    let answer!: (response: OrchestratorResponse) => void
    let refuse!: (error: Error) => void
    const sendToThread = vi.fn((_threadId: string, _request: OrchestratorSendRequest) =>
      new Promise<OrchestratorResponse>((resolve, reject) => { answer = resolve; refuse = reject })
    )
    orchestrator.sendToThread = sendToThread
    await mount(() => { if (queueList) window.mousse.queue.list = queueList })
    window.mousse.threads.select = vi.fn(async () => undefined)
    return { sendToThread, select: (id: string) => act(async () => { await selectThread(id) }), answer: (response: OrchestratorResponse) => answer(response), refuse: (error: Error) => refuse(error) }
  }

  it.each([{ name: 'Send', steer: false }, { name: 'Steer', steer: true }])('keeps a consumed $name gone when stale replies arrive across A, B, A', async ({ steer }) => {
    const reads: Array<{ id: string; answer: (items: QueuedMessage[]) => void }> = []
    const w = await openThreads((id) =>
      new Promise<QueuedMessage[]>((answer) => reads.push({ id, answer }))
    )
    await send('From A', { ctrlKey: steer })
    await vi.waitFor(() => expect(w.sendToThread).toHaveBeenCalledOnce())
    const request = w.sendToThread.mock.calls[0]![1]
    expect(request.steer).toBe(steer || undefined)
    expect(rows()).toHaveLength(1)
    await vi.waitFor(() => expect(reads[0]?.id).toBe('thread-a'))

    await w.select('thread-b')
    await vi.waitFor(() => expect(reads[1]?.id).toBe('thread-b'))
    const saved: QueuedMessage = {
      id: 'a-saved', threadId: 'thread-a', clientRequestId: request.requestId, content: 'From A',
      state: 'pending', intent: 'normal', enqueuedAt: now, order: 0
    }
    await updateQueue('thread-a', [saved])
    await updateQueue('thread-a', [])
    expect(rows()).toHaveLength(0)

    await w.select('thread-a')
    await act(async () => {
      reads[0]!.answer([saved])
      reads[1]!.answer([])
      w.answer({ message: '', actions: [], queued: true, queueItem: saved })
    })
    expect(rows()).toHaveLength(0)
  })

  it.each(['already accepted', 'accepted after refresh'] as const)('reconciles a consumed Steer with its receipt (%s)', async (timing) => {
    const w = await openThreads(async () => [])
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const steer = vi.fn(async () => true)
    orchestrator.steer = steer
    let accepted = timing === 'already accepted'
    const readReceipt = vi.fn(async () => ({ accepted }))
    window.mousse.platformRequest.request = readReceipt as typeof window.mousse.platformRequest.request

    await send('From A', { ctrlKey: true })
    expect(w.sendToThread).toHaveBeenCalledOnce()
    const original = w.sendToThread.mock.calls[0]![1]
    expect(original).toMatchObject({ steer: true, steerRunId: 'run-thread-a' })
    await act(async () => {
      w.refuse(Object.assign(new Error('Reply lost'), { code: 'outcome_uncertain' }))
    })
    await settle()
    expect(composerInput().value).toBe(accepted ? '' : 'From A')
    expect(rows()).toHaveLength(0)

    if (accepted) {
      expect(readReceipt).toHaveBeenCalledWith('orchestrator.sendAccepted', { threadId: 'thread-a', clientRequestId: original.requestId })
      return
    }
    // The first IPC is admitted and consumed after the first receipt check, with no queue or transcript push.
    accepted = true
    await act(async () => useAppStore.getState().setTurnState({
      threadId: 'thread-a', phase: 'streaming', turnId: 'run-next', updatedAt: now
    }))
    await send('From A', { ctrlKey: true })
    expect(steer).not.toHaveBeenCalled()
    expect(w.sendToThread).toHaveBeenCalledTimes(2)
    expect(w.sendToThread.mock.calls[1]![1]).toMatchObject({
      requestId: original.requestId, steer: true, steerRunId: 'run-thread-a'
    })
    await act(async () => w.answer({
      message: '', actions: [], replayed: true, accepted: true, steerApplied: true, runId: 'run-thread-a'
    }))
    expect(composerInput().value).toBe('')
    expect(rows()).toHaveLength(0)
  })

  describe('on a thread of another computer', () => {
    const remote = 'nod_0123456789abcdefghjkmnpqrs:thread-r'
    const openRemote = async () => {
      const { useAppStore } = await import('../../src/renderer/stores/appStore')
      useAppStore.setState({
        activeThreadId: remote, composerDrafts: {},
        threads: [{ id: remote, node: 'nod_0123456789abcdefghjkmnpqrs', name: 'R', order: 0, createdAt: now, startedAt: now, updatedAt: now }] as never,
        turnStates: { [remote]: { threadId: remote, phase: 'queued', turnId: 'run-r', updatedAt: now } }
      })
      let answer!: (response: OrchestratorResponse) => void
      let refuse!: (error: Error) => void
      const sendToThread = vi.fn((_threadId: string, _request: OrchestratorSendRequest) =>
        new Promise<OrchestratorResponse>((resolve, reject) => { answer = resolve; refuse = reject })
      )
      orchestrator.steer = vi.fn(async () => true)
      orchestrator.sendToThread = sendToThread
      await mount(() => { window.mousse.queue.list = async () => [] })
      window.mousse.threads.select = vi.fn(async () => undefined)
      return { sendToThread, answer: (response: OrchestratorResponse) => answer(response), refuse: (error: Error) => refuse(error) }
    }

    // The other computer's queue updates travel apart from its answers. One that never comes (a dropped link, a service
    // that froze) must not leave the row the send was answered with: that computer's own list settles it.
    describe('when the update that says the message left the queue never comes', () => {
      const stream = () => useStore(async (store) => store.setTurnState({ threadId: remote, phase: 'streaming', turnId: 'run-r', updatedAt: now }))
      const useStore = async (change: (store: ReturnType<typeof import('../../src/renderer/stores/appStore').useAppStore.getState>) => void) => {
        const { useAppStore } = await import('../../src/renderer/stores/appStore')
        await act(async () => change(useAppStore.getState()))
      }
      const held = (patch: Partial<QueuedMessage> = {}): QueuedMessage => ({
        id: 'r-saved', threadId: remote, content: 'From R', state: 'steering', intent: 'steer', steerRunId: 'run-r', enqueuedAt: now, order: 0, ...patch
      })
      const saved = { id: 'r-saved', role: 'user' as const, content: 'From R', timestamp: now, steered: true }
      const answerWith = async (item: QueuedMessage) => {
        const w = await openRemote()
        await send('From R', { ctrlKey: true })
        const requestId = w.sendToThread.mock.calls[0]![1].requestId
        return { ...w, reply: () => act(async () => w.answer({ message: '', actions: [], queued: true, steerApplied: true, queueItem: { ...item, clientRequestId: requestId } })) }
      }

      it('a message the reply already read leaves the queue, and stays gone when the reply ends', async () => {
        const w = await answerWith(held())
        await useStore((store) => store.addMessage(saved))
        await w.reply()
        await settle()
        expect(rows()).toHaveLength(0)
        await stream()
        await useStore((store) => store.setTurnState({ threadId: remote, phase: 'completed', turnId: 'run-r', updatedAt: now }))
        await settle()
        expect(rows()).toHaveLength(0)
        expect(composerInput().value).toBe('')
      })

      it('a message still queued when its send is answered leaves the queue when the reply ends', async () => {
        const w = await answerWith(held())
        let list = [held()]
        window.mousse.queue.list = async () => list
        await stream()
        await w.reply()
        await settle()
        // The reply reads it and ends; only the update that says it left the queue is lost.
        list = []
        await useStore((store) => store.addMessage(saved))
        await useStore((store) => store.setTurnState({ threadId: remote, phase: 'completed', turnId: 'run-r', updatedAt: now }))
        await settle()
        expect(rows()).toHaveLength(0)
        expect(composerInput().value).toBe('')
      })

      it('a message whose transcript row is late too shows until the thread is read again, then once, there', async () => {
        const w = await answerWith(held())
        let read!: () => void
        window.mousse.threads.select = vi.fn(() => new Promise<void>((resolve) => { read = resolve }))
        await w.reply()
        await settle()
        expect(rows()).toHaveLength(1)
        await useStore((store) => store.addMessage(saved))
        await act(async () => read())
        await settle()
        expect(rows()).toHaveLength(0)
        expect(composerInput().value).toBe('')
      })

      it('a message found neither in the queue nor in the thread is said to be unconfirmed, with its text back in the composer', async () => {
        const w = await answerWith(held())
        vi.useFakeTimers()
        try {
          await w.reply()
          await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
        } finally {
          vi.useRealTimers()
        }
        expect(rows()).toHaveLength(0)
        expect(composerInput().value).toBe('From R')
        expect(host.textContent).toContain('Couldn’t confirm that your message arrived')
      })

      it('nothing is dropped or said while the computer cannot be read, and its answer settles it', async () => {
        const w = await answerWith(held())
        let online = false
        window.mousse.queue.list = async () => { if (!online) throw new Error('offline'); return [] }
        vi.useFakeTimers()
        try {
          await w.reply()
          await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
          expect(rows()).toHaveLength(1)
          expect(composerInput().value).toBe('')
          await useStore((store) => store.addMessage(saved))
          online = true
          await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
        } finally {
          vi.useRealTimers()
        }
        expect(rows()).toHaveLength(0)
        expect(composerInput().value).toBe('')
      })

      it.each(['Remove', 'Steer'] as const)('%s on a row that computer no longer has clears the row, with no refusal left behind', async (action) => {
        const w = await answerWith(held({ intent: 'normal', state: 'pending', steerRunId: undefined }))
        // Listed until the click, so nothing settles it before.
        let there = true
        window.mousse.queue.list = async () => (there ? [held({ intent: 'normal', state: 'pending' })] : [])
        await w.reply()
        await settle()
        expect(rows()).toHaveLength(1)
        await useStore((store) => store.addMessage({ ...saved, id: 'r-prompt', queueItemId: 'r-saved', steered: false }))
        const refuse = async () => { throw Object.assign(new Error('Queued message was not found or is no longer removable.'), { code: 'queue_item_not_found' }) }
        window.mousse.queue.remove = refuse
        window.mousse.queue.promoteToSteer = refuse
        await act(async () => { there = false; host.querySelector<HTMLButtonElement>(action === 'Remove' ? '[aria-label="Remove queued message"]' : '.queued-message-send')!.click() })
        await settle()
        expect(rows()).toHaveLength(0)
        expect(host.textContent).not.toContain('was not found')
        expect(host.textContent).not.toContain('still queued')
      })
    })

    it('sends a Steer whose reply was lost again with its request id and the run it was for', async () => {
      const w = await openRemote()
      window.mousse.platformRequest.request = (async () => ({ accepted: false })) as typeof window.mousse.platformRequest.request
      await send('From R', { ctrlKey: true })
      expect(w.sendToThread).toHaveBeenCalledOnce()
      const original = w.sendToThread.mock.calls[0]![1]
      expect(original).toMatchObject({ steer: true, steerRunId: 'run-r' })
      await act(async () => { w.refuse(Object.assign(new Error('Reply lost'), { code: 'outcome_uncertain' })) })
      await settle()
      expect(composerInput().value).toBe('From R')
      // The turn now takes a direct Steer; the retry still goes as the same send, never as a second, text-only steer.
      const { useAppStore } = await import('../../src/renderer/stores/appStore')
      await act(async () => useAppStore.getState().setTurnState({ threadId: remote, phase: 'streaming', turnId: 'run-next', updatedAt: now }))
      await send('From R', { ctrlKey: true })
      expect(orchestrator.steer).not.toHaveBeenCalled()
      expect(w.sendToThread).toHaveBeenCalledTimes(2)
      expect(w.sendToThread.mock.calls[1]![1]).toMatchObject({ requestId: original.requestId, steer: true, steerRunId: 'run-r' })
    })
  })

  it('restores a refused Steer and its attachment to A while B remains open', async () => {
    const w = await openThreads()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:refused', revokeObjectURL: () => undefined }))
    const shot = new File([wholePng()], 'refused.png', { type: 'image/png' })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => shot }], files: [], getData: () => '' } })
    await act(async () => { composerInput().dispatchEvent(paste) })
    await settle()
    await send('Refused A', { ctrlKey: true })
    await vi.waitFor(() => expect(w.sendToThread).toHaveBeenCalledOnce())
    expect(w.sendToThread.mock.calls[0]![1].images).toHaveLength(1)
    await typeDraft('Newer A')
    await w.select('thread-b')
    await typeDraft('Draft B')
    await act(async () => w.refuse(Object.assign(new Error('Queue closed'), { code: 'queue_closed' })))
    expect(composerInput().value).toBe('Draft B')
    expect(host.querySelector('[aria-label="Remove refused.png"]')).toBeNull()
    await w.select('thread-a')
    expect(composerInput().value).toBe('Refused A\n\nNewer A')
    expect(host.querySelector('[aria-label="Remove refused.png"]')).not.toBeNull()
    expect(rows()).toHaveLength(0)
  })
})
