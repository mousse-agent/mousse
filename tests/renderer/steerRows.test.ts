// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueuedMessage } from '../../src/shared/types'
import { setReplyPacing } from '../../src/renderer/lib/replyPacingSetting'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Keep the shell's transcript data for the placement checks, and render its real bubbles and progress.
const transcript = vi.hoisted(() => ({ messages: [] as Array<{ id: string; role: string; parts?: Array<{ type: string; text?: string }>; metadata?: { steered?: boolean } }> }))
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async (importOriginal) => {
  const { MousseAgentChatShell } = await importOriginal<typeof import('../../src/renderer/chat/components/MousseAgentChatShell')>()
  return {
    MousseAgentChatShell: (props: Parameters<typeof MousseAgentChatShell>[0]) => {
      transcript.messages = props.messages
      return createElement(MousseAgentChatShell, props)
    }
  }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

let root: Root
let host: HTMLElement
let listeners: Record<string, Array<(payload?: unknown) => void>>
let promoteToSteer: ReturnType<typeof vi.fn>
let interrupt: ReturnType<typeof vi.fn>
let resolveUncertain: ReturnType<typeof vi.fn>
let orchestrator: Record<string, unknown>

/** `window.mousse` for the chat: `queue.promoteToSteer`, `interrupt` and `resolveUncertain` answer, `on…` subscriptions are captured; any other call stays pending. */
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
    queue: section('queue', { promoteToSteer, interrupt, resolveUncertain }),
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

const queued = (id: string, content: string, patch: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({ id, threadId: 'thread-a', content, enqueuedAt: new Date().toISOString(), order: 1, intent: 'normal', state: 'pending', source: 'gui', ...patch }) as QueuedMessage

/** The daemon's queue list for the thread. */
async function listQueue(items: QueuedMessage[]): Promise<void> {
  await act(async () => { for (const listener of listeners['queue.onUpdated'] ?? []) listener({ threadId: 'thread-a', items }) })
}

async function store() {
  return (await import('../../src/renderer/stores/appStore')).useAppStore
}

/** The transcript as the conversation shows it: each row's words, steered ones marked. */
const shown = () =>
  transcript.messages.map((message) => {
    const text = (message.parts ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('')
    return message.role === 'user' && message.metadata?.steered ? `steer: ${text}` : text
  }).filter(Boolean)
const queueRows = () => [...host.querySelectorAll<HTMLElement>('.queued-message')]
const row = (id: string) => host.querySelector<HTMLElement>(`[data-queued-id="${id}"]`)

const earlier = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()

// The chat is large: loaded once, before the first test's clock starts.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  setReplyPacing(false)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  listeners = {}
  promoteToSteer = vi.fn(async () => ({ ok: true }))
  interrupt = vi.fn(async () => ({ ok: true }))
  resolveUncertain = vi.fn(async () => ({ outcome: 'resent' }))
  orchestrator = {}
  const useAppStore = await store()
  // The previous turn has finished; a new turn of the thread (a subagent's result woke it) is being set up, so the
  // thread has no running turn yet.
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, threadActivity: {},
    turnStates: { 'thread-a': { phase: 'completed', turnId: 'run-1' } } as never,
    activeThreadId: 'thread-a',
    threads: [{ id: 'thread-a', name: 'A', createdAt: earlier(120), updatedAt: earlier(60), startedAt: earlier(120), order: 0 }] as never,
    messages: [
      { id: 'p-1', role: 'user', content: 'Fix the bug', timestamp: earlier(120), turnId: 'run-1' },
      { id: 'r-1', role: 'assistant', content: 'Fixed it.', timestamp: earlier(60), turnId: 'run-1' }
    ] as never
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(Fragment, null, createElement(OrchestratorChat))))
  await settle()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  setReplyPacing(true)
  vi.unstubAllGlobals()
})

describe('a queued message sent now while the next turn is still being set up', () => {
  it('waits first in the queue, never in the finished reply, and shows in the new turn once it runs', async () => {
    await listQueue([queued('q-1', 'is it still running ?')])
    await act(async () => { row('q-1')!.querySelector<HTMLButtonElement>('.queued-message-send')!.click() })
    await settle()
    expect(promoteToSteer).toHaveBeenCalledWith('thread-a', 'q-1')

    // Bound to the turn being set up: not inside the previous turn's finished reply, but first in the queue.
    const steer = queued('q-1', 'is it still running ?', { intent: 'steer', state: 'steering', steerRunId: 'run-4' })
    await listQueue([steer])
    await settle()
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.'])
    expect(queueRows().map((item) => item.dataset.queuedId)).toEqual(['q-1'])
    expect(row('q-1')!.querySelector<HTMLButtonElement>('.queued-message-send')!.disabled).toBe(true)

    // The turn runs: its prompt is in the transcript, and the steer shows in its reply, no longer in the queue.
    const useAppStore = await store()
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'p-4', role: 'user', content: 'Subagent finished', timestamp: new Date().toISOString(), turnId: 'run-4' } as never)
      useAppStore.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-4' } } as never })
    })
    await settle()
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.', 'Subagent finished', 'steer: is it still running ?'])
    expect(queueRows()).toEqual([])

    // The turn reads it: the row the service writes has the queued message's id, and replaces it in place.
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'q-1', role: 'user', content: 'is it still running ?', timestamp: new Date(Date.now() + 1000).toISOString(), steered: true, turnId: 'run-4' } as never)
    })
    await settle()
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.', 'Subagent finished', 'steer: is it still running ?'])
    await listQueue([])
    await settle()
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.', 'Subagent finished', 'steer: is it still running ?'])
    expect(queueRows()).toEqual([])
  })

  it('is an ordinary queued message again, first, when the turn is stopped before it runs', async () => {
    const useAppStore = await store()
    await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'queued', turnId: 'run-4' } } as never }) })
    await listQueue([queued('q-2', 'two', { intent: 'steer', state: 'steering', steerRunId: 'run-4' }), queued('q-1', 'one')])
    await settle()
    expect(queueRows().map((item) => item.dataset.queuedId)).toEqual(['q-2', 'q-1'])
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.'])

    // Stopped while set up: the service hands the steer back, first, as a message waiting for the person.
    await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'idle' } } as never }) })
    await listQueue([queued('q-2', 'two'), queued('q-1', 'one')])
    await settle()
    expect(queueRows().map((item) => item.dataset.queuedId)).toEqual(['q-2', 'q-1'])
    expect(row('q-2')!.querySelector<HTMLButtonElement>('.queued-message-send')!.disabled).toBe(false)
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.'])
  })

  it('runs as a turn of its own when the thread has nothing running by then: its prompt shows once, not as a steer', async () => {
    await listQueue([queued('q-1', 'next thing')])
    await act(async () => { row('q-1')!.querySelector<HTMLButtonElement>('.queued-message-send')!.click() })
    await settle()
    const useAppStore = await store()
    await listQueue([])
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'p-5', role: 'user', content: 'next thing', timestamp: new Date().toISOString(), turnId: 'run-5', queueItemId: 'q-1' } as never)
      useAppStore.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-5' } } as never })
    })
    await settle()
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.', 'next thing'])
    expect(queueRows()).toEqual([])
  })
})

describe("steers the live turn has not read", () => {
  const running = async (steerWait?: unknown) => {
    const useAppStore = await store()
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'p-4', role: 'user', content: 'Run the tests', timestamp: new Date().toISOString(), turnId: 'run-4' } as never)
      useAppStore.setState({ turnStates: { 'thread-a': { phase: 'tool_running', turnId: 'run-4', ...(steerWait ? { steerWait } : {}) } } as never })
    })
    await settle()
  }
  const wait = (reason: unknown, waitRev = 1) => ({ runId: 'run-4', waitRev, messageIds: ['q-1'], reason, since: new Date().toISOString() })
  const waitLine = () => host.querySelector<HTMLElement>('[data-steer-wait]')
  const interruptButton = () => [...host.querySelectorAll<HTMLButtonElement>('.steer-hold-send')].find((button) => /Interrupt|Interrupting/.test(button.textContent ?? ''))
  const steer = queued('q-1', 'use pnpm', { intent: 'steer', state: 'steering', steerRunId: 'run-4' })

  it('show in the reply with what they wait for, in the words of the wait', async () => {
    await running(wait({ kind: 'tool', calls: [{ callId: 'c1', name: 'Bash', detail: 'npm test' }], interruptible: true }))
    await listQueue([steer])
    await settle()
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.', 'Run the tests', 'steer: use pnpm'])
    expect(queueRows()).toEqual([])
    expect(waitLine()?.textContent).toBe('Waiting for Bash')
    expect(waitLine()?.title).toContain('npm test')
    const useAppStore = await store()
    for (const [reason, words] of [
      [{ kind: 'approval', interruptible: false }, 'Waiting for your answer'],
      [{ kind: 'compaction', interruptible: false }, 'Waiting for compaction'],
      [{ kind: 'turn_end', interruptible: true }, 'Waiting for turn to end'],
      [{ kind: 'tool', calls: [{ callId: 'c1', name: 'Bash' }, { callId: 'c2', name: 'Read' }], interruptible: true }, 'Waiting for 2 tools']
    ] as const) {
      await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'tool_running', turnId: 'run-4', steerWait: wait(reason) } } as never }) })
      await settle(2)
      expect(waitLine()?.textContent).toBe(words)
    }
  })

  // Inputs: a person's own text; a notice that only carries their answer to the agent's question (its answers row is
  // already in the transcript); a subagent's result; a settle notice; a notice with no structured part at all.
  it('a waiting steer that carries a Mousse notice shows as the delivered notice does, or not at all, never as raw markup', async () => {
    const markup = (kind: string, body: string) => `<mousse_notice kind="${kind}" ref="q_1">${body} <mousse_message from="user">Chose "Go now".</mousse_message></mousse_notice>`
    const answer = queued('q-a', markup('question_answered', 'The user answered your open question q_1.'), {
      intent: 'steer', state: 'steering', steerRunId: 'run-4', origin: { kind: 'agent', threadId: 'thread-a', runId: 'run-4' } as never,
      inboxIds: ['in-1'], subagentNotice: [{ delegationId: 'q_1', childThreadId: 'thread-a', title: null, runStatus: 'completed', fullyShown: true, event: 'answer', requestId: 'q_1', answers: [] }] as never
    })
    const result = queued('q-r', markup('subagent_result', 'Your subagent finished.'), {
      intent: 'steer', state: 'steering', steerRunId: 'run-4', origin: { kind: 'agent', threadId: 'child-1', runId: 'run-c' } as never,
      inboxIds: ['in-2'], subagentNotice: [{ delegationId: 'd-1', childThreadId: 'child-1', title: 'Check the build', runStatus: 'completed', fullyShown: true }] as never
    })
    const bare = queued('q-b', markup('wake', 'Time to look again.'), { intent: 'steer', state: 'steering', steerRunId: 'run-4', origin: { kind: 'agent', threadId: 'thread-a', runId: 'run-4' } as never })
    const mine = queued('q-1', 'use pnpm', { intent: 'steer', state: 'steering', steerRunId: 'run-4' })
    await running({ runId: 'run-4', waitRev: 1, messageIds: ['q-a', 'q-r', 'q-b', 'q-1'], reason: { kind: 'tool', calls: [{ callId: 'c1', name: 'Bash' }], interruptible: true }, since: new Date().toISOString() })
    await listQueue([answer, result, bare, mine])
    await settle()
    expect(host.textContent).not.toContain('<mousse_')
    expect(host.textContent).not.toContain('The user answered your open question')
    // The person's own text is a person's bubble; the subagent's result shows as its notice does once delivered.
    expect(shown()).toContain('steer: use pnpm')
    expect(host.textContent).toContain('Check the build')
    expect(transcript.messages.some((message) => message.id === 'q-a')).toBe(false)
    // Without a person's own message waiting, nothing offers Interrupt & send: the notices are not the person's words.
    await listQueue([answer, result, bare])
    await settle()
    expect(host.textContent).not.toContain('<mousse_')
    expect(host.querySelector('.steer-hold-send')).toBeNull()
  })

  it('offer Interrupt & send only while the wait can be interrupted, and the click names the wait it was shown for', async () => {
    const useAppStore = await store()
    await running(wait({ kind: 'approval', interruptible: false }))
    await listQueue([steer])
    await settle()
    expect(interruptButton()).toBeUndefined()

    await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'tool_running', turnId: 'run-4', steerWait: wait({ kind: 'tool', calls: [{ callId: 'c1', name: 'Bash' }], interruptible: true }, 3) } } as never }) })
    await settle(2)
    expect(interruptButton()?.textContent).toBe('Interrupt & send')
    // The wait changed before the click landed: the service refuses it as stale, and the button is offered again.
    interrupt.mockResolvedValueOnce({ ok: false, reason: 'stale' })
    await act(async () => { interruptButton()!.click() })
    await settle()
    expect(interrupt).toHaveBeenCalledExactlyOnceWith({ threadId: 'thread-a', runId: 'run-4', waitRev: 3 })
    expect(interruptButton()?.textContent).toBe('Interrupt & send')

    // Accepted: it shows that it interrupts until the wait changes.
    await act(async () => { interruptButton()!.click() })
    await settle()
    expect(interrupt).toHaveBeenCalledTimes(2)
    expect(interruptButton()?.textContent).toBe('Interrupting…')
    await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'tool_running', turnId: 'run-4', steerWait: wait({ kind: 'tool', calls: [{ callId: 'c2', name: 'Read' }], interruptible: true }, 4) } } as never }) })
    await settle(2)
    expect(interruptButton()?.textContent).toBe('Interrupt & send')
  })

  it('a message whose delivery is uncertain shows "May have been delivered" with Resend and Dismiss, and nothing sends it by itself', async () => {
    await running()
    await listQueue([queued('q-9', 'did it get this?', { state: 'uncertain' })])
    await settle()
    expect(shown()).toEqual(['Fix the bug', 'Fixed it.', 'Run the tests', 'steer: did it get this?'])
    expect(queueRows()).toEqual([])
    const line = host.querySelector<HTMLElement>('[data-steer-uncertain="q-9"]')!
    expect(line.textContent).toContain('May have been delivered')
    const buttons = [...line.querySelectorAll<HTMLButtonElement>('button')]
    expect(buttons.map((button) => button.textContent)).toEqual(['Resend', 'Dismiss'])
    expect(resolveUncertain).not.toHaveBeenCalled()
    await act(async () => { buttons[0]!.click() })
    await settle()
    expect(resolveUncertain).toHaveBeenCalledExactlyOnceWith('thread-a', 'q-9', 'resend', expect.any(String))
  })
})
