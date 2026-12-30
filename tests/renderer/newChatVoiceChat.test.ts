// @vitest-environment jsdom
/**
 * Voice chat started in a new chat speaks the reply to its first spoken message, whichever way the chat got its thread,
 * and the main process knows that thread. The chat, its store, the voice session and main's microphone claim are the
 * real ones; the service, the microphone, the transcription and the audio are stand-ins.
 *
 * Where a new chat can be when voice starts: a blank page (Send makes the thread), an empty thread New thread opened,
 * the empty thread the app opens at first launch, an empty thread of another project than the one picked (Send makes a
 * thread). What can happen on an empty thread afterwards: voice ends and starts again, the person leaves and comes
 * back, the first message is typed.
 */
import { EventEmitter } from 'node:events'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerMicrophoneIpc, type MicrophoneClaims } from '../../src/main/ipc/microphoneIpc'
import type { Project, Thread } from '../../src/shared/types'
import type { VoiceAsk } from '../../src/shared/voiceAsk'
import type { SpeechEvent } from '../../src/renderer/voice/voiceInput'
import { idOfCreate } from './requestedThread'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The shell shows the composer only (still keyed by the thread, so the composer is mounted again on a made thread).
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({
  openMicrophone: async () => ({ stream: {}, levels: () => [0, 0, 0, 0], stop() {}, setEnabled() {}, drain: async () => {} })
}))
vi.mock('../../src/renderer/speech/speechRoute', async (original) => ({
  ...await original<object>(), speechRoute: () => ({ source: 'provider', providerId: 'openai', modelId: 'scripted', label: 'Scripted' })
}))

const audio = vi.hoisted(() => ({ hear: undefined as ((event: SpeechEvent) => void) | undefined, words: '' as string | Error, spoken: [] as string[] }))
vi.mock('../../src/renderer/voice/voiceInput', () => ({
  startVoiceInput: async ({ onSpeech }: { onSpeech: (event: SpeechEvent) => void }) => {
    audio.hear = onSpeech
    return { setEnabled() {}, capturing: () => false, drop() {}, settle() {}, settling: () => false, discard() {}, finishTurn: async () => { if (audio.words instanceof Error) throw audio.words; return { text: audio.words, sound: null } }, close() {} }
  }
}))
vi.mock('../../src/renderer/voice/streamingSpeaker', () => ({
  startStreamingSpeaker: () => {
    let finish = () => {}
    const done = new Promise<void>((resolve) => { finish = resolve })
    return { append: (text: string) => { audio.spoken.push(text) }, finish, abort: finish, setPaused() {}, heard: () => [], whole: () => true, signal: new AbortController().signal, done }
  }
}))

const project: Project = { id: 'p1', name: 'Mousse', path: '/work/mousse', createdAt: '', order: 0 }
const now = '2026-12-01T10:00:00.000Z'
const emptyThread = (id: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name: 'New Thread', createdAt: now, updatedAt: now, order: -1, settingsRevision: 0, worktreeEnabled: false, ...over })

let root: Root
let host: HTMLElement
let claims: MicrophoneClaims
let askVoice: (ask: VoiceAsk) => void
let sentTo: string[]
/** The thread made last. */
let made: string
let messages = 0

const app = async () => (await import('../../src/renderer/stores/appStore')).useAppStore
const settle = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const until = (check: () => void) => vi.waitFor(async () => { await settle(1); check() }, { timeout: 15_000 })
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
const voiceState = () => host.querySelector<HTMLElement>('[data-voice-state]')?.dataset.voiceState

/**
 * What came of a reply: the words spoken, what voice chat shows, and the conversation main holds for it, which keeps
 * that thread's finished-turn alerts quiet (guiWindowRoles.test.ts).
 */
const heard = () => ({ spoken: audio.spoken, state: voiceState(), main: claims.voiceChat()?.conversation })

function stubBridge(): void {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  claims = registerMicrophoneIpc(((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler) }) as never)
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  const main = (channel: string) => async (...args: unknown[]) => handlers.get(channel)!({ sender }, ...args)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : () => new Promise(() => undefined)
      }
    })
  const sections: Record<string, unknown> = {
    settings: section({
      get: async () => ({ provider: { llmProvider: 'claude-subscription', model: 'opus' }, permissions: { defaultMode: 'accept_edits' }, integrations: { skills: { enabledSkills: [] } }, pill: { voice: { processingCues: false, endOfTurnMs: 500 } } }),
      getOptions: async () => ({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }),
    skills: section({ list: async () => ({ skills: [] }) }),
    queue: section({ list: async () => [] }),
    threads: section({
      create: async (_name: unknown, projectId?: string, opts?: { requestId?: string }) => {
        made = await idOfCreate(opts, 'made')
        return emptyThread(made, projectId ? { projectId } : {})
      },
      select: async () => undefined,
      get: async (id: string) => emptyThread(id),
      setWorktreeEnabled: async (id: string, worktreeEnabled: boolean) => emptyThread(id, { worktreeEnabled }),
      applyModel: async (id: string, _model: unknown, revision: number) => ({ ok: true, thread: emptyThread(id, { settingsRevision: revision + 1 }) })
    }),
    orchestrator: section({
      isTurnActive: async () => false,
      // The message is saved and its turn starts; this answers only when that turn ends.
      sendToThread: async (threadId: string, request: { content: string }) => {
        sentTo.push(threadId)
        await startTurn(threadId, request.content)
        return new Promise(() => undefined)
      }
    }),
    speech: section({
      claimMicrophone: main('speech:claimMicrophone'), releaseMicrophone: main('speech:releaseMicrophone'), voiceConversation: main('speech:voiceConversation'),
      onVoiceAsk: (listener: typeof askVoice) => { askVoice = listener; return () => { askVoice = () => {} } }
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

async function startTurn(threadId: string, content: string): Promise<void> {
  const store = await app()
  const turnId = `run-${++messages}`
  store.getState().addMessage({ id: `prompt-${turnId}`, role: 'user', content, timestamp: new Date().toISOString(), turnId } as never)
  store.setState((state) => ({
    turnStates: { ...state.turnStates, [threadId]: { phase: 'streaming', turnId } as never },
    threads: state.threads.map((thread) => thread.id === threadId ? { ...thread, startedAt: now } : thread)
  }))
}

/** The agent answers the running turn of the thread on screen, and the turn ends. */
async function answer(content: string): Promise<void> {
  const store = await app()
  const threadId = store.getState().activeThreadId!
  const { turnId } = store.getState().turnStates[threadId]
  await act(async () => { store.getState().addMessage({ id: `reply-${turnId}`, role: 'assistant', content, timestamp: new Date().toISOString(), turnId } as never) })
  await act(async () => { store.setState((state) => ({ turnStates: { ...state.turnStates, [threadId]: { phase: 'completed', turnId } as never } })) })
  await settle()
}

/** Shows the chat on this thread, or on a blank page. */
async function open(thread: Thread | null, pickedProject?: string): Promise<void> {
  const store = await app()
  store.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {}, turnStates: {},
    projects: [project], threads: thread ? [thread] : [], activeThreadId: thread?.id ?? null, messages: [], composerDrafts: {},
    composerWorkspaceDrafts: pickedProject ? { [thread?.id ?? '__blank__']: { projectId: pickedProject, worktreeEnabled: false } } : {}
  })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

async function startVoice(): Promise<void> {
  await until(() => expect(button('Voice chat')).not.toBeNull())
  await act(async () => { button('Voice chat')!.click() })
  await until(() => expect(voiceState()).toBe('listening'))
}

async function say(words: string): Promise<void> {
  const before = sentTo.length
  audio.words = words
  await act(async () => { audio.hear!('started'); audio.hear!('ended') })
  await until(() => expect(sentTo.length).toBe(before + 1))
  await settle()
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(() => {
  vi.resetModules()
  audio.spoken = []
  sentTo = []
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0))
  stubBridge()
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

it('puts the words of a spoken first message back once when the service took it and a Stop came before its turn', async () => {
  await open(null)
  let refuse!: (error: Error) => void
  window.mousse.orchestrator.sendToThread = (async (threadId: string) => {
    sentTo.push(threadId)
    return new Promise((_resolve, reject) => { refuse = reject })
  }) as never
  window.mousse.platformRequest.request = ((method: string) => method === 'orchestrator.sendAccepted' ? Promise.resolve({ accepted: true }) : new Promise(() => undefined)) as never
  const store = await app()
  await startVoice()
  await say('plan the release notes')
  await act(async () => store.getState().setTurnState({ threadId: made, phase: 'queued', turnId: 'r1', updatedAt: now }))
  await settle()
  await act(async () => refuse(Object.assign(new Error('The thread was stopped before this message started.'), { code: 'thread_stopped' })))
  await settle()
  expect(store.getState().composerDrafts[made]).toBe('plan the release notes')
  expect(store.getState().messages).toEqual([])
})

describe('words not sent before the person went to another profile', () => {
  const profile = async (id: string) => {
    const store = await app()
    await act(async () => { store.getState().activateProfile(id); store.setState({ profileReady: true, workspaceReady: true }) })
    await settle()
    return store.getState().composerDrafts
  }

  it('of a new chat still being made wait in its box in the first profile, once', async () => {
    window.localStorage.clear()
    const store = await app()
    await act(async () => store.getState().activateProfile('prf_test'))
    await open(null)
    let answer!: () => void
    const held = new Promise<void>((resolve) => { answer = resolve })
    window.mousse.threads.create = (async (_name: unknown, _project: unknown, opts: { requestId?: string }) => { made = await idOfCreate(opts, 'made'); await held; return emptyThread(made) }) as never
    await startVoice()
    audio.words = 'plan the release notes'
    await act(async () => { audio.hear!('started'); audio.hear!('ended') })
    await until(() => expect(Object.keys(store.getState().newChats)).toHaveLength(1))
    await settle()
    await profile('prf_other')
    await act(async () => answer())
    await settle()
    expect(store.getState().composerDrafts).toEqual({})
    expect(await profile('prf_test')).toEqual({ [made]: 'plan the release notes' })
  })

  it('that were to follow a first message on its way go nowhere, and wait in that chat’s box in the first profile', async () => {
    window.localStorage.clear()
    const store = await app()
    await act(async () => store.getState().activateProfile('prf_test'))
    const { lineUp } = await import('../../src/renderer/lib/newChatSends')
    const { createThreadVoiceTarget } = await import('../../src/renderer/voice/threadVoiceTarget')
    store.setState({ activeThreadId: 'other', messages: [] })
    const first = lineUp('prf_test', 'empty', 'plan the release notes', [], () => undefined)
    first.go()
    const target = createThreadVoiceTarget(store, 'empty', async () => undefined)
    const said = Promise.resolve(target.send('and the changelog', { requestId: 'said-1' })).catch((error: Error) => error)
    await profile('prf_other')
    first.taken()
    expect(await said).toBeInstanceOf(Error)
    expect(sentTo).toEqual([])
    expect(store.getState().composerDrafts).toEqual({})
    expect(await profile('prf_test')).toEqual({ empty: 'and the changelog' })
  })
})

describe('a spoken message with a part that could not be heard', () => {
  it('waits in the box of its chat, also when another chat shows by then, and Retry completes it there', async () => {
    await open(null)
    const { MissingSpeech } = await import('../../src/renderer/dictation/missingSpeech')
    const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
    const toasts = document.body.appendChild(document.createElement('div'))
    const toastRoot = createRoot(toasts)
    await act(async () => toastRoot.render(createElement(ToastHost)))
    const retry = () => [...document.querySelectorAll('button')].find((item) => item.textContent === 'Retry')
    const store = await app()
    const box = () => host.querySelector('textarea')!.value

    await startVoice()
    await say('plan the release notes')
    await answer('Here is a plan.')
    audio.words = new MissingSpeech(new Error('Service unavailable'), 'One. Three.', async () => 'One. Two. Three.')
    await act(async () => { audio.hear!('started'); audio.hear!('ended') })
    await until(() => expect(box()).toBe('One. Three.'))
    expect(sentTo).toEqual([made])
    expect(voiceState()).toBe('listening')
    expect(document.body.textContent).toContain('Some words are missing: Service unavailable')

    await act(async () => {
      store.setState((state) => ({ threads: [...state.threads, emptyThread('other', { name: 'Other', startedAt: now })], activeThreadId: 'other', messages: [] }))
    })
    await settle()
    await act(async () => { retry()!.click() })
    await until(() => expect(store.getState().composerDrafts[made]).toBe('One. Two. Three.'))
    expect(box()).toBe('')
    expect(retry()).toBeUndefined()
    act(() => toastRoot.unmount())
  })
})

describe('voice chat started in a new chat', () => {
  it.each([
    ['on the empty thread New thread opened', 'made', async () => {
      await open(null)
      const { createAndSelectThread } = await import('../../src/renderer/lib/threadActions')
      await act(async () => { await createAndSelectThread() })
      await settle()
      expect((await app()).getState().activeThreadId).toBe('made')
    }],
    ['on the empty "New Chat" thread the app opens at first launch', 'empty', () => open(emptyThread('empty', { name: 'New Chat' }))],
    ['on a blank page, where the message makes the thread', null, () => open(null)],
    ['on an empty thread, for another project, so the message makes a thread', null, () => open(emptyThread('empty'), 'p1')]
  ] as const)('speaks the reply, listens again, and main knows its thread: %s', async (_where, shown, show) => {
    await show()
    await startVoice()
    await say('plan the release notes')
    const threadId = shown ?? made
    expect(sentTo).toEqual([threadId])
    expect(voiceState()).toBe('thinking')
    await answer('Here is a plan.')
    expect(heard()).toEqual({ spoken: ['Here is a plan.'], state: 'listening', main: { threadId } })

    // The agent's "end voice chat" for another thread is not for this one.
    await act(async () => { askVoice({ threadId: 'other', askId: 'ask-1', end: true }) })
    expect(voiceState()).toBe('listening')
    await act(async () => { askVoice({ threadId, askId: 'ask-2', end: true }) })
    await until(() => expect(button('Voice chat')).not.toBeNull())
    expect(claims.voiceChat()).toBeUndefined()
  })

  it.each([
    ['voice was ended and started again', async () => {
      await startVoice()
      await say('plan the release notes')
      await answer('Here is a plan.')
      await act(async () => { button('End voice chat')!.click() })
      await settle()
      await startVoice()
    }],
    ['the person went to another thread and came back', async () => {
      await startVoice()
      await say('plan the release notes')
      await answer('Here is a plan.')
      const store = await app()
      const { messages: shown } = store.getState()
      await act(async () => {
        store.setState((state) => ({
          threads: [...state.threads, emptyThread('other', { name: 'Other', startedAt: now })], activeThreadId: 'other',
          messages: [{ id: 'o-1', role: 'user', content: 'Earlier', timestamp: now }]
        }))
      })
      await settle()
      // Leaving ends voice chat.
      expect(claims.voiceChat()).toBeUndefined()
      await act(async () => { store.setState({ activeThreadId: 'empty', messages: shown }) })
      await settle()
      await startVoice()
    }],
    ['the first message was typed while voice was on', async () => {
      await startVoice()
      await act(async () => { await startTurn('empty', 'Hi') })
      await answer('Hello.')
    }]
  ])('still speaks on an empty thread it started on after %s', async (_what, before) => {
    await open(emptyThread('empty'))
    await before()
    audio.spoken = []
    await say('and the changelog')
    await answer('Second answer.')
    expect(heard()).toEqual({ spoken: ['Second answer.'], state: 'listening', main: { threadId: 'empty' } })
  })

  it('ends when the computer the chat runs on turns to Read-only, which takes its message box away', async () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    const allow = (level: 'full' | 'read') => act(async () => useComputersStore.setState({
      loaded: true, routed: true, byNode: { [node]: { node, name: 'Mac mini', online: true } },
      devices: [{ node, name: 'Mac mini', kind: 'computer', state: 'open', caps: ['read', 'chat', 'write'], there: { kind: 'level', level, raise: [], ask: { state: 'none' } } }]
    } as never))
    // Send, and so voice chat, waits for what that computer offers.
    const offers = { providers: [{ id: 'claude-subscription', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus' }] }], defaultModel: null, permission: { defaultMode: 'ask' } }
    Object.assign(window.mousse, { platformRequest: { request: (method: string) => method === 'bridge.hub.composerOptions' ? Promise.resolve(offers) : new Promise(() => undefined) } })
    await allow('full')
    await open(emptyThread('empty'))
    const store = await app()
    await act(async () => store.getState().setComposerWorkspaceDraft('empty', { node: node as never, worktreeEnabled: false }))
    await settle()
    await startVoice()
    // In the middle of a sentence.
    audio.words = 'update the changelog'
    await act(async () => { audio.hear!('started') })
    await allow('read')
    await settle()
    expect(button('End voice chat')).toBeNull()
    expect(claims.voiceChat()).toBeUndefined()
    // What was said goes nowhere, and waits in the chat's draft.
    await until(() => expect(store.getState().composerDrafts.empty).toBe('update the changelog'))
    expect(sentTo).toEqual([])
  })
})
