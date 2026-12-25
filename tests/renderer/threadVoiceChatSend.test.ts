// @vitest-environment jsdom
/**
 * Voice chat in a thread sends what was said through the thread's own Send (pill plan rule 6): the words go to the
 * service as an ordinary message, the composer stays empty, and a refused message rejects so voice chat can say so, with
 * the words waiting in the composer. An open question or approval is answered on screen, never by what is said.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceSessionOptions } from '../../src/renderer/voice/VoiceSession'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The shell shows the composer only; this file is about what the composer sends.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

/** The session the composer made: no microphone or speech models, only the target it was given. */
const fake = vi.hoisted(() => ({ options: null as VoiceSessionOptions | null }))
vi.mock('../../src/renderer/voice/VoiceSession', () => ({
  VoiceSession: class {
    constructor(options: VoiceSessionOptions) { fake.options = options }
    async start() { fake.options!.onChange({ state: 'listening', words: null, levels: null }); return true }
    end() {}
  }
}))

let root: Root
let host: HTMLElement
let orchestrator: Record<string, unknown>
let listeners: Record<string, Array<(payload: unknown) => void>>

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>, name?: string): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        if (key.startsWith('on')) return (listener: (payload: unknown) => void) => {
          (listeners[`${name}.${key}`] ??= []).push(listener)
          return () => undefined
        }
        return () => pending()
      }
    })
  const sections: Record<string, unknown> = {
    orchestrator: section(orchestrator, 'orchestrator'),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    settings: section({ get: async () => ({}) }),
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
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  fake.options = null
  listeners = {}
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  orchestrator = { isTurnActive: vi.fn(async () => false) }
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  // A thread that already had a turn, idle now.
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, threadActivity: {},
    turnStates: { 'thread-a': { phase: 'completed', turnId: 'run-1' } } as never,
    activeThreadId: 'thread-a',
    composerDrafts: {},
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

/** Opens the thread and starts voice chat from its empty composer; returns what voice chat sends through. */
async function startVoiceChat(sideThreadId?: string) {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat, sideThreadId ? { sideThreadId } : {})))
  await settle()
  await act(async () => { button('Voice chat')!.click() })
  // The session's code loads on the first click, after voice chat already shows as started: in a busy test worker
  // that takes longer than a few ticks (as in newChatVoiceChat.test.ts).
  await vi.waitFor(() => expect(fake.options).not.toBeNull(), { timeout: 15_000 })
  await settle()
  expect(button('End voice chat')).not.toBeNull()
  return fake.options!.target
}

describe('a spoken turn in a thread', () => {
  it('goes through Send as an ordinary message to the thread on screen, marked spoken', async () => {
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [] }))
    const target = await startVoiceChat()
    await act(async () => { await target.send('turn on the hall lights', { spoken: true }) })
    expect(orchestrator.sendToThread).toHaveBeenCalledTimes(1)
    const [threadId, request] = (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { content: string; spoken?: boolean }]
    expect(threadId).toBe('thread-a')
    expect(request.content).toBe('turn on the hall lights')
    expect(request.spoken).toBe(true)
    expect(composer().value).toBe('')
  })

  it('is taken once the thread has it, so words said while its turn runs are queued before voice chat ends', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    // As the service answers: the send that starts a turn answers only when that turn ends, after its prompt is saved;
    // a send while the turn runs is queued and answers at once.
    orchestrator.sendToThread = vi.fn(async (_threadId: string, request: { content: string; requestId: string }) => {
      if (vi.mocked(orchestrator.sendToThread as () => unknown).mock.calls.length === 1) {
        useAppStore.getState().addMessage({ id: 'saved-1', role: 'user', content: request.content, timestamp: new Date().toISOString() })
        return new Promise(() => undefined)
      }
      return { message: '', actions: [], queued: true }
    })
    const target = await startVoiceChat()
    // Voice chat sends each turn after the previous send is taken.
    const spoken = (async () => {
      await target.send('what changed today', { spoken: true })
      await target.send('and who changed it', { spoken: true })
    })()
    let both = false
    void spoken.then(() => { both = true })
    await settle(20)
    expect(both).toBe(true)
    await act(async () => { button('End voice chat')!.click() })
    const sent = vi.mocked(orchestrator.sendToThread as (threadId: string, request: { content: string }) => unknown).mock.calls.map(([, request]) => request.content)
    expect(sent).toEqual(['what changed today', 'and who changed it'])
  })

  it('leaves text that reached the draft during voice chat in the draft', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [] }))
    const target = await startVoiceChat()
    // An applet's "add to conversation" writes into the thread's draft while voice chat runs.
    await act(async () => { useAppStore.getState().setComposerDraft('thread-a', 'Chart: weekly signups') })
    await act(async () => { await target.send('summarize this week') })
    await settle()
    const [, request] = (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { content: string }]
    expect(request.content).toBe('summarize this week')
    expect(useAppStore.getState().composerDrafts['thread-a']).toBe('Chart: weekly signups')
  })

  it('rejects when the message is refused, and the words wait in the composer, once', async () => {
    orchestrator.sendToThread = vi.fn(async () => { throw new Error('The thread was deleted') })
    const target = await startVoiceChat()
    let refusal: unknown
    await act(async () => { await target.send('turn on the hall lights').catch((error: unknown) => { refusal = error }) })
    await settle()
    expect(refusal).toBeInstanceOf(Error)
    expect(composer().value).toBe('turn on the hall lights')
  })

  it('says so when the last words said in a side panel are refused after it closed: they wait in that chat’s box', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
    const now = new Date().toISOString()
    useAppStore.setState((state) => ({ threads: [...state.threads, { id: 'helper', name: 'Helper', createdAt: now, updatedAt: now, startedAt: now, order: 1 }] as never }))
    orchestrator.sendToThread = vi.fn(async () => { throw new Error('Its provider is off') })
    const target = await startVoiceChat('helper')
    await act(async () => { root.render(createElement(ToastHost)) })
    await act(async () => { await target.send('read the next page', { spoken: true }).catch(() => undefined) })
    await settle()
    expect(vi.mocked(orchestrator.sendToThread as (threadId: string) => unknown).mock.calls.map(([threadId]) => threadId)).toEqual(['helper'])
    expect(useAppStore.getState().composerDrafts).toEqual({ helper: 'read the next page' })
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1)
  })

  it.each([
    ['a question', undefined], ['an approval', true]
  ] as const)('words said over %s leave the card as it is: they are saved once, for the running turn', async (_card, approval) => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    Object.assign(orchestrator, {
      sendToThread: vi.fn(async () => ({ message: '', actions: [], queued: true })),
      answerQuestionsDetailed: vi.fn(async () => ({ ok: true })),
      dismissQuestions: vi.fn(async () => undefined)
    })
    const target = await startVoiceChat()
    await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'awaiting_input', turnId: 'run-2' } } as never }) })
    const asked = {
      requestId: 'ask-1', threadId: 'thread-a', ...(approval ? { approval } : {}),
      questions: [{ id: 'screen', prompt: 'Which screen do you mean?', options: [{ id: 'home', label: 'Home' }, { id: 'settings', label: 'Settings' }] }]
    }
    await act(async () => { for (const listener of listeners['orchestrator.onQuestionsPending'] ?? []) listener(asked) })
    await settle()
    expect(host.textContent).toContain('Which screen do you mean?')

    // The very words of an option choose nothing.
    await act(async () => { await target.send('Home', { spoken: true, requestId: 'said-1' }) })
    await settle()
    expect(orchestrator.answerQuestionsDetailed).not.toHaveBeenCalled()
    expect(orchestrator.dismissQuestions).not.toHaveBeenCalled()
    expect(host.textContent).toContain('Which screen do you mean?')
    expect(orchestrator.sendToThread).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ content: 'Home', steer: true, spoken: true, requestId: 'said-1' }))
  })

  it('the last words, still on their way when another thread is opened, go to the thread they were said in', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    orchestrator.sendToThread = vi.fn(async () => ({ message: '', actions: [] }))
    const target = await startVoiceChat()
    await act(async () => { useAppStore.setState({ activeThreadId: 'thread-b', messages: [] }) })
    await act(async () => { await target.send('turn on the hall lights', { spoken: true, requestId: 'said-1' }) })
    expect(orchestrator.sendToThread).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({ content: 'turn on the hall lights', requestId: 'said-1' }))
  })
})
