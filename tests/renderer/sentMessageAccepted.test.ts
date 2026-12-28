// @vitest-environment jsdom
/**
 * A sent message stops looking pending (its small clock) once the service has accepted it, which is well before it is
 * saved: its folder is prepared in between. One the service has not said it took keeps its clock, and a refused one
 * comes back to the composer, before or after the acceptance. The saved copy takes the shown one's place: never twice,
 * never elsewhere. The real chat, over a service whose answers the test gives.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage, QueuedMessage, Thread } from '../../src/shared/types'
import { idOfCreate } from './requestedThread'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

/** What the conversation hands its rows: the actions a prompt's Edit calls. */
const shell = vi.hoisted(() => ({ turnActions: undefined as undefined | { editPrompt?: (promptId: string, turnId: string, text: string) => Promise<void> } }))
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async (importOriginal) => {
  const { MousseAgentChatShell } = await importOriginal<typeof import('../../src/renderer/chat/components/MousseAgentChatShell')>()
  return {
    MousseAgentChatShell: (props: Parameters<typeof MousseAgentChatShell>[0]) => {
      shell.turnActions = props.turnActions as typeof shell.turnActions
      return createElement(MousseAgentChatShell, props)
    }
  }
})

const STUDIO = 'nod_0123456789abcdefghjkmnpqrs'

interface Send { threadId: string; requestId: string; content: string; answer: (result: object) => void; refuse: (error: Error) => void }

let root: Root
let host: HTMLElement
let sends: Send[]
/** The sends the service has accepted, by their id. `asked` is every id it was asked about. */
let accepted: Set<string>
let asked: string[]
let unreadable: boolean
let steers: Array<(result: unknown) => void>
let listeners: Record<string, Array<(payload?: unknown) => void>>
let bridge: Record<string, Record<string, unknown>>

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
        return () => pending()
      }
    })
  const sections: Record<string, unknown> = {}
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => typeof key === 'string' ? target[key] ??= section(key, bridge[key] ?? {}) : undefined
  })
}

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const store = async () => (await import('../../src/renderer/stores/appStore')).useAppStore
const earlier = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()
const thread = (id: string, patch: Partial<Thread> = {}): Thread =>
  ({ id, name: 'A', createdAt: earlier(120), updatedAt: earlier(60), startedAt: earlier(120), order: 0, ...patch }) as Thread

const box = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!
const clocks = () => host.querySelectorAll('[aria-label="Sending"], [aria-label="Sending queued message"]').length
/** Every prompt the conversation shows, top to bottom. */
const prompts = () => [...host.querySelectorAll<HTMLElement>('[data-prompt-id]')].map((row) => row.querySelector('.an-user-message-text, .user-message-text')?.textContent ?? row.textContent ?? '')
const times = (words: string) => host.querySelector('.an-message-list, [data-following-end]')!.textContent!.split(words).length - 1

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text)
    box().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function pressEnter(init: KeyboardEventInit = {}): Promise<void> {
  await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })) })
  await settle(20)
}
async function mount(props: { sideThreadId?: string; fork?: boolean } = {}): Promise<void> {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat, props)))
  await settle()
}
/** The service shows the thread's turn: it does so as it accepts a message, long before that message is saved. */
async function turn(threadId: string, turnId: string, phase = 'queued'): Promise<void> {
  const useAppStore = await store()
  await act(async () => { useAppStore.setState((state) => ({ turnStates: { ...state.turnStates, [threadId]: { phase, turnId } as never } })) })
  await settle()
}
async function accept(send: Send, turnId = 'run-2'): Promise<void> {
  accepted.add(send.requestId)
  await turn(send.threadId, turnId)
}
/** The saved copy arrives, as the window takes it in (`landMessage`). */
async function land(message: Partial<ChatMessage>): Promise<void> {
  const { landMessage } = await import('../../src/renderer/stores/liveTextStore')
  await act(async () => landMessage({ id: 'm-2', role: 'user', content: '', timestamp: new Date().toISOString(), turnId: 'run-2', ...message }, () => undefined))
  await settle()
}
const save = (send: Send) => land({ content: send.content })

beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:shot', revokeObjectURL: () => undefined }))
  sends = []
  accepted = new Set()
  asked = []
  unreadable = false
  steers = []
  listeners = {}
  bridge = {
    orchestrator: {
      isTurnActive: async () => false,
      sendToThread: (threadId: string, request: { requestId: string; content: string }) => new Promise((answer, refuse) => {
        sends.push({ threadId, requestId: request.requestId, content: request.content, answer, refuse })
      }),
      steer: () => new Promise((answer) => { steers.push(answer) })
    },
    skills: { list: async () => ({ skills: [] }) },
    queue: { list: async () => [] },
    platformRequest: {
      request: async (method: string, params: { clientRequestId: string }) => {
        if (method !== 'orchestrator.sendAccepted') return new Promise(() => undefined)
        asked.push(params.clientRequestId)
        if (unreadable) throw new Error('No answer')
        return { accepted: accepted.has(params.clientRequestId) }
      }
    }
  }
  ;(await store()).setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {}, pendingPromptSends: {},
    composerDrafts: {}, composerReferences: {}, composerWorkspaceDrafts: {}, workspacePending: {}, projects: [],
    turnStates: { 'thread-a': { phase: 'completed', turnId: 'run-1' } } as never,
    activeThreadId: 'thread-a',
    threads: [thread('thread-a')],
    messages: [
      { id: 'm-1', role: 'user', content: 'First message', timestamp: earlier(120), turnId: 'run-1' },
      { id: 'r-1', role: 'assistant', content: 'Done.', timestamp: earlier(60), turnId: 'run-1' }
    ] as never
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

describe('a message sent to an idle thread', () => {
  it('has no clock once it is accepted, and its saved copy takes its place', async () => {
    await mount()
    await type('Second message')
    await pressEnter()
    expect(clocks()).toBe(1)
    await accept(sends[0]!)
    expect(clocks()).toBe(0)
    expect(prompts()).toHaveLength(2)
    expect(prompts()[1]).toContain('Second message')

    await save(sends[0]!)
    expect(clocks()).toBe(0)
    expect(prompts()).toHaveLength(2)
    expect(times('Second message')).toBe(1)
  })

  it('keeps its clock while the service has not said it took it: another turn starts, or it cannot be asked', async () => {
    await mount()
    await type('Second message')
    await pressEnter()
    await turn('thread-a', 'run-other')
    expect(asked).toEqual([sends[0]!.requestId])
    expect(clocks()).toBe(1)
    unreadable = true
    accepted.add(sends[0]!.requestId)
    await turn('thread-a', 'run-2')
    expect(clocks()).toBe(1)
    // The next change asks again.
    unreadable = false
    await turn('thread-a', 'run-2', 'thinking')
    expect(clocks()).toBe(0)
  })

  it('comes back to the composer when it is refused, never having looked accepted', async () => {
    await mount()
    await type('Second message')
    await pressEnter()
    expect(clocks()).toBe(1)
    await act(async () => sends[0]!.refuse(Object.assign(new Error('Another turn is running'), { code: 'thread_busy' })))
    await settle()
    expect(prompts()).toHaveLength(1)
    expect(box().value).toBe('Second message')
  })

  it('comes back when its connection drops before the answer and it did not arrive', async () => {
    bridge.threads = { select: async () => undefined }
    await mount()
    await type('Second message')
    await pressEnter()
    await act(async () => sends[0]!.refuse(Object.assign(new Error('No answer came'), { code: 'outcome_uncertain' })))
    await settle()
    expect(prompts()).toHaveLength(1)
    expect(box().value).toBe('Second message')
  })

  it('still comes back, and says why, when its turn cannot start after it was accepted', async () => {
    await mount()
    await type('Second message')
    await pressEnter()
    await accept(sends[0]!)
    expect(clocks()).toBe(0)
    await act(async () => sends[0]!.refuse(new Error('This folder is missing.')))
    await settle()
    expect(prompts()).toHaveLength(1)
    expect(box().value).toBe('Second message')
    expect(host.textContent).toContain('This folder is missing.')
  })

  it('stays accepted while another thread is open', async () => {
    const useAppStore = await store()
    useAppStore.setState({ threads: [thread('thread-a'), thread('thread-b', { name: 'B', order: 1 })] })
    bridge.threads = { select: async () => undefined }
    await mount()
    await type('Second message')
    await pressEnter()
    await act(async () => useAppStore.getState().switchToThread('thread-b'))
    await accept(sends[0]!)
    await act(async () => useAppStore.getState().switchToThread('thread-a'))
    await settle()
    expect(times('Second message')).toBe(1)
    expect(clocks()).toBe(0)
  })
})

describe('every other way to send', () => {
  it('a new thread’s first message', async () => {
    const useAppStore = await store()
    useAppStore.setState({
      activeThreadId: null, threads: [], messages: [], turnStates: {}, projects: [{ id: 'p1', name: 'Mousse', path: '/work/mousse', createdAt: '', order: 0 }],
      composerWorkspaceDrafts: { __blank__: { projectId: 'p1', worktreeEnabled: false } }
    } as never)
    let made = thread('thread-n', { projectId: 'p1', settingsRevision: 0, firstSendPending: true } as Partial<Thread>)
    bridge.threads = {
      create: async (_name: unknown, _projectId: unknown, opts: { requestId?: string }) => (made = { ...made, id: await idOfCreate(opts) }), get: async () => made, select: async () => undefined,
      applyModel: async (_id: string, _model: unknown, revision: number) => ({ ok: true, thread: { ...made, settingsRevision: revision + 1 } })
    }
    bridge.settings = {
      get: async () => ({ provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }, permissions: { defaultMode: 'accept_edits' }, integrations: { skills: { enabledSkills: [] } } }),
      getOptions: async () => ({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }
    await mount()
    await type('Plan the release')
    await pressEnter()
    await settle(40)
    expect(sends.map((send) => send.threadId)).toEqual([made.id])
    expect(clocks()).toBe(1)
    await accept(sends[0]!)
    expect(clocks()).toBe(0)
    await save(sends[0]!)
    expect(prompts()).toHaveLength(1)
    expect(times('Plan the release')).toBe(1)
  })

  it('one painted in the queue whose turn the service started at once', async () => {
    await mount()
    const waiting = { id: 'queue-1', threadId: 'thread-a', content: 'Waiting message', enqueuedAt: earlier(5), order: 1, intent: 'normal', state: 'pending', source: 'gui' } as QueuedMessage
    await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items: [waiting] }) })
    await type('Second message')
    await pressEnter()
    const queued = () => [...host.querySelectorAll('.queued-message')].map((row) => row.textContent)
    expect(queued()).toHaveLength(2)
    expect(clocks()).toBe(1)
    await accept(sends[0]!)
    expect(clocks()).toBe(0)
    expect(queued()[1]).toContain('Second message')
    await save(sends[0]!)
    expect(queued()).toHaveLength(1)
    expect(prompts()).toHaveLength(2)
  })

  it('one the service queued: its row says Queued, once', async () => {
    const useAppStore = await store()
    useAppStore.setState({ turnStates: { 'thread-a': { phase: 'streaming', turnId: 'run-1' } } as never })
    bridge.orchestrator!.isTurnActive = async () => true
    await mount()
    await type('Second message')
    await pressEnter()
    expect(clocks()).toBe(1)
    const item = { id: 'queue-1', threadId: 'thread-a', content: 'Second message', enqueuedAt: earlier(0), order: 1, intent: 'normal', state: 'pending', source: 'gui', clientRequestId: sends[0]!.requestId }
    await act(async () => sends[0]!.answer({ message: '', actions: [], queued: true, queueItem: item }))
    await settle()
    expect(clocks()).toBe(0)
    const rows = [...host.querySelectorAll('.queued-message')]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.textContent).toContain('Queued')
    expect(prompts()).toHaveLength(1)
  })

  it('a steer, once the running reply has it', async () => {
    const useAppStore = await store()
    useAppStore.setState({
      turnStates: { 'thread-a': { phase: 'streaming', turnId: 'run-1' } } as never,
      messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: earlier(20), turnId: 'run-1' }] as never
    })
    bridge.orchestrator!.isTurnActive = async () => true
    await mount()
    await type('Use pnpm')
    await pressEnter({ ctrlKey: true })
    expect(steers).toHaveLength(1)
    expect(clocks()).toBe(1)
    await act(async () => steers[0]!(true))
    await settle()
    expect(clocks()).toBe(0)
    expect(times('Use pnpm')).toBe(1)
    await land({ content: 'Use pnpm', steered: true, turnId: 'run-1' })
    expect(times('Use pnpm')).toBe(1)
  })

  it('a steer without an answer keeps its clock', async () => {
    const useAppStore = await store()
    useAppStore.setState({ turnStates: { 'thread-a': { phase: 'streaming', turnId: 'run-1' } } as never })
    bridge.orchestrator!.isTurnActive = async () => true
    bridge.threads = { select: () => new Promise(() => undefined) }
    await mount()
    await type('Use pnpm')
    await pressEnter({ ctrlKey: true })
    await act(async () => steers[0]!('uncertain'))
    await settle()
    expect(clocks()).toBe(1)
  })

  it('a side chat', async () => {
    const useAppStore = await store()
    const { useSideChatsStore, watchSideChats } = await import('../../src/renderer/stores/sideChatsStore')
    const parent = { computerId: 'computer', profileId: 'prf_test', threadId: 'thread-a', runId: 'run-1', depth: 1, maxDepth: 1, role: 'side' }
    useAppStore.setState({ threads: [thread('thread-a'), thread('thread-s', { parent } as Partial<Thread>)] })
    useSideChatsStore.setState({ transcripts: { 'thread-s': [] }, loaded: { 'thread-s': true } } as never)
    await mount({ sideThreadId: 'thread-s', fork: true })
    const stopWatching = watchSideChats()
    await type('Why is it slow')
    await pressEnter()
    expect(sends.map((send) => send.threadId)).toEqual(['thread-s'])
    expect(clocks()).toBe(1)
    await accept(sends[0]!)
    expect(clocks()).toBe(0)
    const message = { id: 'm-2', role: 'user', content: 'Why is it slow', timestamp: new Date().toISOString(), turnId: 'run-2' }
    await act(async () => { for (const listener of listeners['orchestrator.onThreadMessage'] ?? []) listener({ threadId: 'thread-s', message }) })
    await settle()
    stopWatching()
    expect(prompts()).toHaveLength(1)
    expect(times('Why is it slow')).toBe(1)
    // The main conversation never showed it.
    expect(useAppStore.getState().messages.some((message) => message.content === 'Why is it slow')).toBe(false)
  })

  it('an edited message', async () => {
    bridge.actions = {
      list: async () => ({
        journalGeneration: 1, activeBranchId: 'main',
        actions: [{ id: 'act-1', turnId: 'run-1', conversationBranchId: 'main', scope: 'files', state: 'done', conversationStartBoundary: { headEntryId: null } }]
      }),
      fork: async () => ({ branch: { id: 'branch-2' } })
    }
    await mount()
    await act(async () => { void shell.turnActions!.editPrompt!('m-1', 'run-1', 'First message, edited') })
    await settle(20)
    expect(sends.map((send) => send.content)).toEqual(['First message, edited'])
    expect(clocks()).toBe(1)
    await accept(sends[0]!)
    expect(clocks()).toBe(0)
    await save(sends[0]!)
    expect(times('First message, edited')).toBe(1)
  })

  it('one with a picture, which stays with it', async () => {
    bridge.fileDrag = { pathOf: () => '' }
    bridge.threads = { attachmentPath: async () => '/tmp/mousse-pasted/1/shot.png', keepAttachment: async (_threadId: string, path: string) => path }
    await mount()
    const shot = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => shot }], files: [], getData: () => '' } })
    await act(async () => { box().dispatchEvent(paste) })
    await settle()
    await type('Look at this')
    await pressEnter()
    expect(clocks()).toBe(1)
    const pictures = () => (host.querySelector('[data-prompt-id^="optimistic:"]')?.querySelectorAll('.chat-file-tile').length ?? 0)
    const before = pictures()
    expect(before).toBeGreaterThan(0)
    await accept(sends[0]!)
    expect(clocks()).toBe(0)
    expect(pictures()).toBe(before)
    await save(sends[0]!)
    expect(prompts()).toHaveLength(2)
    expect(times('Look at this')).toBe(1)
  })

  it('a thread on another computer, at that computer’s answer and not before', async () => {
    const useAppStore = await store()
    const id = `${STUDIO}:thread-a`
    useAppStore.setState({ activeThreadId: id, threads: [thread(id, { node: STUDIO } as Partial<Thread>)], turnStates: { [id]: { phase: 'completed', turnId: 'run-1' } } as never })
    await mount()
    await type('Second message')
    await pressEnter()
    expect(sends.map((send) => send.threadId)).toEqual([id])
    // Its turn is seen first: only that computer's answer says it has this message.
    accepted.add(sends[0]!.requestId)
    await turn(id, 'run-2')
    expect(clocks()).toBe(1)
    await act(async () => sends[0]!.answer({ message: '', actions: [], accepted: true }))
    await settle()
    expect(clocks()).toBe(0)
    expect(times('Second message')).toBe(1)
    await save(sends[0]!)
    expect(prompts()).toHaveLength(2)
    expect(times('Second message')).toBe(1)
  })
})
