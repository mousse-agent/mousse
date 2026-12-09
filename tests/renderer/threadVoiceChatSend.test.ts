// @vitest-environment jsdom
/**
 * Voice chat in a thread sends what was said through the thread's own Send (pill plan rule 6): the words go to the
 * service as an ordinary message, the composer stays empty, and a refused message rejects so voice chat can say so,
 * without the words coming back into the composer.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceSessionOptions } from '../../src/renderer/voice/VoiceSession'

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
    async start() { fake.options!.onChange({ state: 'listening', partial: '', levels: null }); return true }
    end() {}
  }
}))

let root: Root
let host: HTMLElement
let orchestrator: Record<string, unknown>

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

beforeEach(async () => {
  fake.options = null
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  orchestrator = { isTurnActive: vi.fn(async () => false) }
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  // A thread that already had a turn, idle now.
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {},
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
async function startVoiceChat() {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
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

  it('rejects when the message is refused, and the words do not come back into the composer', async () => {
    orchestrator.sendToThread = vi.fn(async () => { throw new Error('The thread was deleted') })
    const target = await startVoiceChat()
    let refusal: unknown
    await act(async () => { await target.send('turn on the hall lights').catch((error: unknown) => { refusal = error }) })
    await settle()
    expect(refusal).toBeInstanceOf(Error)
    expect(composer().value).toBe('')
  })
})
