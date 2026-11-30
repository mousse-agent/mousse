// @vitest-environment jsdom
/**
 * A new chat offers voice chat too. Its first spoken message makes the thread through the chat's own Send, and voice
 * chat goes on in that thread: the composer is mounted again there, the session is not. Going to another chat ends it.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, Thread } from '../../src/shared/types'
import type { VoiceSessionOptions } from '../../src/renderer/voice/VoiceSession'
import type { VoiceReply } from '../../src/renderer/voice/voiceTarget'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The shell shows the composer only (still keyed by the thread, so the composer is mounted again on the made thread).
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

/** The session the composer made: no microphone or speech models, only the target it was given. */
const fake = vi.hoisted(() => ({ options: null as VoiceSessionOptions | null, ended: 0 }))
vi.mock('../../src/renderer/voice/VoiceSession', () => ({
  VoiceSession: class {
    constructor(options: VoiceSessionOptions) { fake.options = options }
    async start() { fake.options!.onChange({ state: 'listening', partial: '', levels: null }); return true }
    end() { fake.ended++ }
  }
}))

let root: Root
let host: HTMLElement
let create: ReturnType<typeof vi.fn>
let sendToThread: ReturnType<typeof vi.fn>

const project: Project = { id: 'p1', name: 'Mousse', path: '/work/mousse', createdAt: '', order: 0 }
const madeThread = (id: string): Thread => ({
  id, name: 'New Thread', projectId: 'p1', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  startedAt: new Date().toISOString(), order: -1, settingsRevision: 0, firstSendPending: true
})

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : (..._args: unknown[]) => pending()
      }
    })
  const sections: Record<string, unknown> = {
    settings: section({
      get: async () => ({ provider: { llmProvider: 'claude-subscription', model: 'opus' }, permissions: { defaultMode: 'accept_edits' }, integrations: { skills: { enabledSkills: [] } } }),
      getOptions: async () => ({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }),
    skills: section({ list: async () => ({ skills: [] }) }),
    queue: section({ list: async () => [] }),
    threads: section({
      create, select: async () => undefined, get: async (id: string) => madeThread(id),
      applySettings: async (id: string, _setup: unknown, revision: number) => ({ ok: true, thread: { ...madeThread(id), settingsRevision: revision + 1 } })
    }),
    orchestrator: section({ sendToThread, isTurnActive: async () => false })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)

beforeEach(() => {
  fake.options = null
  fake.ended = 0
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0))
  create = vi.fn(async () => madeThread('t1'))
  // The service has the message once its prompt is saved; the send that starts a turn answers only when it ends.
  sendToThread = vi.fn(async (threadId: string, request: { content: string }) => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.getState().addMessage({ id: 'saved-1', role: 'user', content: request.content, timestamp: new Date().toISOString() })
    useAppStore.setState((state) => ({ turnStates: { ...state.turnStates, [threadId]: { phase: 'streaming', turnId: 'run-1' } as never } }))
    return new Promise(() => undefined)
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

/** Shows a new chat and starts voice chat from its empty composer. */
async function startVoiceChatInNewChat() {
  stubBridge()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {}, turnStates: {},
    projects: [project], threads: [], activeThreadId: null, messages: [], workspacePending: {}, composerDrafts: {},
    composerWorkspaceDrafts: { __blank__: { projectId: 'p1', worktreeEnabled: false } }
  })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
  expect(button('Voice chat')).not.toBeNull()
  await act(async () => { button('Voice chat')!.click() })
  // The session's code loads on the first click.
  await vi.waitFor(() => expect(fake.options).not.toBeNull(), { timeout: 15_000 })
  await settle()
  expect(button('End voice chat')).not.toBeNull()
  return fake.options!.target
}

describe('voice chat in a new chat', () => {
  it('makes the thread with the first spoken message and goes on there, speaking its reply', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const target = await startVoiceChatInNewChat()
    const replies: VoiceReply[] = []
    const stopListening = target.onReply((reply) => { replies.push(reply) })

    let taken = false
    void target.send('plan the release notes', { spoken: true }).then(() => { taken = true })
    await settle(40)

    expect(taken).toBe(true)
    expect(create).toHaveBeenCalledTimes(1)
    expect(sendToThread).toHaveBeenCalledWith('t1', expect.objectContaining({ content: 'plan the release notes', spoken: true }))
    expect(useAppStore.getState().activeThreadId).toBe('t1')
    // Still running on the made thread: same session, its bar in the composer mounted there.
    expect(fake.ended).toBe(0)
    expect(button('End voice chat')).not.toBeNull()

    // The made thread's reply reaches voice chat.
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'reply-1', role: 'assistant', content: 'Here is a plan.', timestamp: new Date().toISOString(), streaming: true, turnId: 'run-1' } as never)
    })
    expect(replies.map((reply) => [reply.threadId, reply.text])).toContainEqual(['t1', 'Here is a plan.'])
    stopListening()
  })

  it('ends when the person goes to another chat', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    await startVoiceChatInNewChat()
    const now = new Date().toISOString()
    await act(async () => {
      useAppStore.setState({
        threads: [{ id: 'thread-b', name: 'B', createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never,
        activeThreadId: 'thread-b',
        messages: [{ id: 'b-1', role: 'user', content: 'Earlier', timestamp: now }] as never
      })
    })
    await settle()
    expect(fake.ended).toBeGreaterThan(0)
    expect(button('End voice chat')).toBeNull()
  })
})
