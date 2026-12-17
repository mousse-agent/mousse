// @vitest-environment jsdom
/**
 * Continue on "Run interrupted", through the chat a person uses (OrchestratorChat with its real transcript and the
 * bridge stubbed): what it sends, that it sends once, that the notice gives way while the run starts, and that a
 * refused Continue says why on the notice and offers Continue again (issue #514).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONTINUE_INTERRUPTED_TEXT } from '../../src/renderer/chat/components/agent-elements/turn-actions'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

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

const notice = () => host.querySelector<HTMLElement>('.chat-run-interrupted')
const continueButton = () => [...host.querySelectorAll<HTMLButtonElement>('.chat-run-interrupted button')].find((button) => button.textContent === 'Continue')
const composer = () => host.querySelector<HTMLTextAreaElement>('.composer-input')
const sent = () => (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls as Array<[string, { content: string; continuationOfRunId?: string }]>

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  orchestrator = { isTurnActive: vi.fn(async () => false) }
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  // A thread whose last run a Stop cut off.
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {}, stopRequests: {},
    turnStates: { 'thread-a': { threadId: 'thread-a', phase: 'stopped', turnId: 'run-1', updatedAt: now } } as never,
    activeThreadId: 'thread-a',
    threads: [{ id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never,
    messages: [
      { id: 'u-1', role: 'user', content: 'Fix the staging deploy', timestamp: now, turnId: 'run-1' },
      { id: 'a-1', role: 'assistant', content: 'Reading the deploy script', timestamp: now }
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

async function openThread(): Promise<void> {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

describe('Continue on a stopped run', () => {
  it('sends a message saying the run was interrupted, once, and the notice gives way while the run starts', async () => {
    let answer!: (result: unknown) => void
    orchestrator.sendToThread = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    await openThread()
    expect(notice()?.textContent).toContain('Run interrupted')

    const button = continueButton()!
    await act(async () => { button.click(); button.click() })
    expect(sent()).toHaveLength(1)
    const [threadId, request] = sent()[0]
    expect(threadId).toBe('thread-a')
    expect(request.content).toBe(CONTINUE_INTERRUPTED_TEXT)
    expect(request.content).toMatch(/interrupted/)
    // A plain message: a new turn, which resumes the provider's session where the adapter left it resumable.
    expect(request.continuationOfRunId).toBeUndefined()
    expect(notice()).toBeNull()

    // The send answered before the thread reports its new turn: still no notice, and no second Continue.
    await act(async () => answer({ accepted: true }))
    await settle()
    expect(notice()).toBeNull()
    expect(sent()).toHaveLength(1)
  })

  it('says why on the notice when the send is refused, keeps Continue, and leaves the composer alone', async () => {
    orchestrator.sendToThread = vi.fn(async () => { throw Object.assign(new Error('This chat is busy on another computer.'), { code: 'thread_busy' }) })
    await openThread()
    await act(async () => continueButton()!.click())
    await settle()

    expect(notice()?.textContent).toContain("Couldn't continue: ")
    expect(notice()?.textContent).toContain('This chat is busy on another computer.')
    expect(continueButton()?.disabled).toBe(false)
    expect(composer()?.value ?? '').toBe('')
    expect(host.textContent?.match(/This chat is busy on another computer\./g)).toHaveLength(1)

    // Continue again sends again.
    orchestrator.sendToThread = vi.fn(() => new Promise(() => undefined))
    stubBridge()
    await act(async () => continueButton()!.click())
    expect(sent()).toHaveLength(1)
    expect(notice()).toBeNull()
  })

  it('while the interrupted run\'s approval waits, Continue sends nothing and says that answering it continues the run', async () => {
    // A request a restart left: answering it is what continues the run, and a message never answers it.
    let asked: ((question: unknown) => void) | undefined
    orchestrator.onQuestionsPending = (listener: (question: unknown) => void) => { asked = listener; return () => undefined }
    orchestrator.sendToThread = vi.fn(() => new Promise(() => undefined))
    await openThread()
    await act(async () => asked!({
      requestId: 'req-1',
      threadId: 'thread-a',
      questions: [{ id: 'permission', prompt: 'Allow Claude Code to run a command (Bash)?\nnpm run deploy', options: [
        { id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' },
        { id: 'reject', label: 'Reject', decision: 'reject' }
      ] }],
      approval: { answerPath: 'continue' }
    }))
    await settle()
    await act(async () => continueButton()!.click())
    await settle()

    expect(sent()).toHaveLength(0)
    expect(notice()?.textContent).toContain("Couldn't continue: Answer the waiting request first. Answering it continues the run.")
  })

  it('a message typed in the composer also clears the notice at once (#1451)', async () => {
    orchestrator.sendToThread = vi.fn(() => new Promise(() => undefined))
    await openThread()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), 'Try the other region')
      composer()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { composer()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await settle()
    expect(sent().map(([, request]) => request.content)).toEqual(['Try the other region'])
    expect(notice()).toBeNull()
  })

  it('a run a restart left uncertain: a refused Continue anyway says why on the notice too', async () => {
    orchestrator.sendToThread = vi.fn(async () => ({ error: { code: 'pause_ended', message: 'This run was already continued.' } }))
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    useAppStore.setState({
      turnStates: { 'thread-a': { threadId: 'thread-a', phase: 'stopped', turnId: 'run-1', updatedAt: new Date().toISOString(), uncertain: { runId: 'run-1', tools: ['bash'] } } } as never
    })
    await openThread()
    const byText = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('.chat-run-interrupted button')].find((button) => button.textContent === label)
    await act(async () => byText('Continue anyway')!.click())
    await settle()
    expect(sent()[0][1].continuationOfRunId).toBe('run-1')
    expect(notice()?.textContent).toContain("Couldn't continue: ")
    expect(notice()?.textContent).toContain('This run was already continued.')
    expect(byText('Continue anyway')).toBeDefined()
  })

  it('offers Continue again when the continued run is stopped too', async () => {
    // The send answers when its turn ends.
    let answer!: (result: unknown) => void
    orchestrator.sendToThread = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    await openThread()
    await act(async () => continueButton()!.click())
    expect(notice()).toBeNull()
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const now = new Date().toISOString()
    await act(async () => useAppStore.getState().setTurnState({ threadId: 'thread-a', phase: 'streaming', turnId: 'run-2', updatedAt: now }))
    await act(async () => useAppStore.getState().setTurnState({ threadId: 'thread-a', phase: 'stopped', turnId: 'run-2', updatedAt: now }))
    await act(async () => answer({ accepted: true }))
    await settle()
    expect(notice()?.textContent).toContain('Run interrupted')
    expect(continueButton()).toBeDefined()
  })
})
