// @vitest-environment jsdom
/**
 * A message belongs to the thread it was written in: it goes there, and comes back there when it is refused, even when
 * another thread is shown by then. The other thread's own draft is never touched.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** What the chat hands its transcript: the actions a prompt's Edit calls. */
const shell = vi.hoisted(() => ({ turnActions: undefined as undefined | { editPrompt?: (promptId: string, turnId: string, text: string) => Promise<void> } }))
const toasts = vi.hoisted(() => ({ shown: [] as string[] }))

// The shell shows the composer only; this file is about what the composers hold.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return {
    MousseAgentChatShell: ({ composer, turnActions }: { composer: never; turnActions: never }) => {
      shell.turnActions = turnActions
      return create(ComposerNoticeProvider, null, composer)
    }
  }
})
vi.mock('../../src/renderer/components/ui/Toast', async (original) => ({
  ...await original<object>(),
  showToast: (toast: { message?: string }) => { toasts.shown.push(toast.message ?? ''); return toasts.shown.length }
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

let root: Root
let host: HTMLElement
let orchestrator: Record<string, unknown>
let threads: Record<string, unknown>
let actions: Record<string, unknown>
/** The pasted image's file on disk, written while the send is still being prepared: held until the test lets it finish. */
let staged: () => void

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
    threads: section(threads),
    actions: section(actions),
    fileDrag: section({ pathOf: () => '' }),
    queue: section({ list: async () => [] }),
    // Asked whether a send without an answer arrived: it did not.
    platformRequest: section({ request: (method: string) => method === 'orchestrator.sendAccepted' ? Promise.resolve({ accepted: false }) : pending() })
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

const store = async () => (await import('../../src/renderer/stores/appStore')).useAppStore
const box = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!
const chips = () => host.querySelectorAll('.composer-attachments-scroll > *').length
const sends = () => (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls as Array<[string, { content: string }]>

async function mount(): Promise<void> {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}
async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text)
    box().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function pasteImage(): Promise<void> {
  const shot = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' })
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { items: [{ kind: 'file', getAsFile: () => shot }], files: [], getData: () => '' } })
  await act(async () => { box().dispatchEvent(paste) })
  await settle()
}
async function pressEnter(): Promise<void> {
  await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await settle()
}
async function open(threadId: string): Promise<void> {
  const state = (await store()).getState()
  await act(async () => state.switchToThread(threadId))
  await settle()
}

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:shot', revokeObjectURL: () => undefined }))
  toasts.shown = []
  const written = new Promise<void>((resolve) => { staged = resolve })
  orchestrator = { isTurnActive: vi.fn(async () => false), sendToThread: vi.fn(async () => ({ message: '', actions: [] })) }
  threads = {
    attachmentPath: async (_file: File) => { await written; return '/tmp/mousse-pasted/1/shot.png' },
    keepAttachment: async (_threadId: string, path: string) => path,
    select: vi.fn(async () => undefined)
  }
  actions = {}
  const now = new Date().toISOString()
  ;(await store()).setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, threadActivity: {}, pendingPromptSends: {},
    composerDrafts: { 'thread-b': 'Draft of B' }, composerReferences: {},
    turnStates: { 'thread-a': { phase: 'completed', turnId: 'run-1' }, 'thread-b': { phase: 'completed', turnId: 'run-2' } } as never,
    activeThreadId: 'thread-a',
    threads: ['a', 'b'].map((name, order) => ({ id: `thread-${name}`, name: name.toUpperCase(), createdAt: now, updatedAt: now, startedAt: now, order })) as never,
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

describe('a message sent just before another thread is opened', () => {
  /** Sends "For A" with a picture from thread A, opens thread B while the picture is still written, then lets it finish. */
  async function sendAndLeave(): Promise<void> {
    await mount()
    await pasteImage()
    expect(chips()).toBe(1)
    await type('For A')
    await pressEnter()
    await open('thread-b')
    await act(async () => { staged() })
    await settle(20)
  }

  it('goes to the thread it was written in, and leaves the draft of the other one', async () => {
    orchestrator.sendToThread = vi.fn(() => new Promise(() => undefined))
    await sendAndLeave()
    expect(sends().map(([threadId]) => threadId)).toEqual(['thread-a'])
    expect(sends()[0]![1].content).toContain('For A')
    expect(box().value).toBe('Draft of B')
    // Its own transcript shows it, not the one of the thread that is open.
    expect((await store()).getState().messages.some((message) => message.content.includes('For A'))).toBe(false)
    await open('thread-a')
    expect(box().value).toBe('')
    expect(chips()).toBe(0)
    expect((await store()).getState().messages.filter((message) => message.content.includes('For A'))).toHaveLength(1)
  })

  it('comes back with its picture to that thread when it is refused, and says so', async () => {
    orchestrator.sendToThread = vi.fn(async () => { throw new Error('The thread was deleted') })
    await sendAndLeave()
    expect(box().value).toBe('Draft of B')
    expect(chips()).toBe(0)
    expect(toasts.shown).toHaveLength(1)
    expect(toasts.shown[0]).toContain('“A”')
    await open('thread-a')
    expect(box().value).toBe('For A')
    expect(chips()).toBe(1)
    expect((await store()).getState().messages.some((message) => message.content.includes('For A'))).toBe(false)
  })
})

describe('a message whose worktree could not be set up, sent again', () => {
  it('comes back to the composer under the reason, with the files in the way named', async () => {
    const setupFailure = {
      reason: "Couldn't set up this thread's worktree: files are in the way.", at: new Date().toISOString(), retryable: true,
      detail: 'error: The following untracked working tree files would be overwritten by checkout:\n\tnotes.md\n\tsrc/page.ts\nand 12 more'
    }
    ;(await store()).setState((state) => ({ threads: state.threads.map((thread) => ({ ...thread, setupFailure })) }))
    // What the service refuses it with, once the thread says why.
    orchestrator.sendToThread = vi.fn(async () => { throw Object.assign(new Error(setupFailure.reason), { code: 'thread_setup_failed' }) })
    await mount()
    await type('For A')
    await pressEnter()
    expect(sends()).toHaveLength(1)
    expect(box().value).toBe('For A')
    const notice = host.querySelector('.composer-notice')!.textContent!
    for (const said of ['notes.md', 'src/page.ts', '12 more', 'Retry']) expect(notice).toContain(said)
  })
})

describe('an answer to questions whose thread was left', () => {
  it('is not sent, and waits in its own thread, where its questions are', async () => {
    const asked: Array<(payload: unknown) => void> = []
    orchestrator.onQuestionsPending = (listener: (payload: unknown) => void) => { asked.push(listener); return () => undefined }
    orchestrator.answerQuestionsDetailed = vi.fn(async () => ({ ok: true }))
    await mount()
    await act(async () => { for (const ask of asked) ask({ requestId: 'ask-1', threadId: 'thread-a', questions: [{ id: 'screen', prompt: 'Which screen?', options: [{ id: 'home', label: 'Home' }] }] }) })
    await settle()
    expect(host.textContent).toContain('Which screen?')
    await pasteImage()
    await type('This one')
    await pressEnter()
    await open('thread-b')
    await act(async () => { staged() })
    await settle(20)
    expect(orchestrator.answerQuestionsDetailed).not.toHaveBeenCalled()
    expect(sends()).toEqual([])
    expect(box().value).toBe('Draft of B')
    expect(toasts.shown).toEqual(['Your message to “A” wasn’t sent. It’s in that thread’s composer. Open the thread to answer its questions.'])
    await open('thread-a')
    expect(box().value).toBe('This one')
    expect(chips()).toBe(1)
  })
})

describe('a message without an answer whose thread was left', () => {
  const noAnswer = () => Object.assign(new Error('No answer came'), { code: 'outcome_uncertain' })

  it('comes back to its own thread once it is known that it did not arrive', async () => {
    let fail!: () => void
    orchestrator.sendToThread = vi.fn(() => new Promise((_resolve, reject) => { fail = () => reject(noAnswer()) }))
    await mount()
    await type('For A')
    await pressEnter()
    await open('thread-b')
    await act(async () => fail())
    await settle()
    expect(box().value).toBe('Draft of B')
    expect(toasts.shown).toHaveLength(1)
    await open('thread-a')
    expect(box().value).toBe('For A')
    expect((await store()).getState().messages.some((message) => message.content === 'For A')).toBe(false)
  })

  it('a steer comes back to its own thread, and does not bring that thread back on screen', async () => {
    let fail!: () => void
    orchestrator.isTurnActive = vi.fn(async () => true)
    orchestrator.steer = vi.fn(() => new Promise((_resolve, reject) => { fail = () => reject(noAnswer()) }))
    orchestrator.getMessages = vi.fn(async () => [])
    ;(await store()).setState({ turnStates: { 'thread-a': { phase: 'streaming', turnId: 'run-1' } } as never })
    await mount()
    await type('Look at the logs')
    await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })) })
    await settle()
    expect(orchestrator.steer).toHaveBeenCalledWith('Look at the logs', 'thread-a')
    await open('thread-b')
    await act(async () => fail())
    await settle()
    expect(threads.select).not.toHaveBeenCalled()
    expect(box().value).toBe('Draft of B')
    await open('thread-a')
    expect(box().value).toBe('Look at the logs')
  })
})

describe('a composer command that ends after another thread is opened', () => {
  it('leaves the draft of the other thread, and its own thread has an empty composer', async () => {
    let renamed!: () => void
    threads.rename = vi.fn(() => new Promise<void>((resolve) => { renamed = resolve }))
    await mount()
    await type('/rename New name')
    await pressEnter()
    expect(threads.rename).toHaveBeenCalledWith('thread-a', 'New name')
    await open('thread-b')
    await act(async () => renamed())
    await settle()
    expect(box().value).toBe('Draft of B')
    await open('thread-a')
    expect(box().value).toBe('')
  })
})

describe('an edited message that is refused', () => {
  const image = { name: 'shot.png', mimeType: 'image/png', data: 'iVBORw==' }
  async function edit(leave: boolean): Promise<void> {
    let refuse!: () => void
    orchestrator.sendToThread = vi.fn(() => new Promise((_resolve, reject) => { refuse = () => reject(new Error('No room for a new turn')) }))
    actions.list = async () => ({
      journalGeneration: 1, activeBranchId: 'main',
      actions: [{ id: 'act-1', turnId: 'turn-1', conversationBranchId: 'main', scope: 'files', state: 'done', conversationStartBoundary: { headEntryId: null } }]
    })
    actions.fork = async () => ({ branch: { id: 'branch-2' } })
    const now = new Date().toISOString()
    ;(await store()).setState({ messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now, images: [image] }] as never })
    await mount()
    await type('Next message')
    let done: Promise<void> | undefined
    await act(async () => { done = shell.turnActions!.editPrompt!('m-1', 'turn-1', 'First message, edited').catch(() => undefined) })
    await settle()
    expect(sends()).toHaveLength(1)
    if (leave) await open('thread-b')
    await act(async () => { refuse(); await done })
    await settle()
  }

  it('comes back to the composer with its picture, beside what is typed there', async () => {
    await edit(false)
    expect(box().value).toContain('First message, edited')
    expect(box().value).toContain('Next message')
    expect(chips()).toBe(1)
  })

  it('comes back to its own thread when another one is open', async () => {
    await edit(true)
    expect(box().value).toBe('Draft of B')
    await open('thread-a')
    expect(box().value).toContain('First message, edited')
    expect(chips()).toBe(1)
  })
})
