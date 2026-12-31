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
  const interruptButton = () => [...host.querySelectorAll<HTMLButtonElement>('.steer-hold-send')].find((button) => /Send now|Sending/.test(button.textContent ?? ''))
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

  it('keeps the live thinking and tool run intact while a steer is sending and waiting', async () => {
    const useAppStore = await store()
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'p-4', role: 'user', content: 'Run the tests', timestamp: earlier(10), turnId: 'run-4' } as never)
      useAppStore.getState().addMessage({ id: 'th-4', role: 'system', kind: 'thinking', content: '', timestamp: earlier(8), thinking: { content: 'Checking test failures', status: 'processing' }, turnId: 'run-4' } as never)
      useAppStore.getState().addMessage({
        id: 'tc-4', role: 'system', kind: 'tool_call', content: '', timestamp: earlier(6), turnId: 'run-4',
        toolCall: { title: 'Bash', summary: 'npm test', details: ['Tool: Bash'], status: 'pending', toolName: 'Bash', input: { command: 'npm test' } }
      } as never)
      useAppStore.setState({
        turnStates: {
          'thread-a': {
            phase: 'tool_running',
            turnId: 'run-4',
            steerWait: wait({ kind: 'tool', calls: [{ callId: 'c1', name: 'Bash', detail: 'npm test' }], interruptible: true })
          }
        } as never
      })
    })
    await settle()
    const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, steer.content)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })) })
    await settle()
    expect(host.querySelector('.steer-group [aria-label="Sending"]')).not.toBeNull()
    expect(host.querySelector('[data-turn-live] .turn-live-toggle')).not.toBeNull()

    await listQueue([steer])
    await settle()

    const steerGroup = host.querySelector<HTMLElement>('.steer-group')
    const live = host.querySelector<HTMLElement>('[data-turn-live]')
    expect(steerGroup).not.toBeNull()
    expect(live).not.toBeNull()
    // The live run stays in TurnProgressRow above the waiting SteerGroup, not collapsed into a closed ToolCallsGroup.
    expect(host.querySelectorAll('[data-turn-live]')).toHaveLength(1)
    expect(live!.querySelector('.turn-live-toggle')).not.toBeNull()
    expect(live!.compareDocumentPosition(steerGroup!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(live!.textContent).toContain('Checking test failures')

    // Once the steer is consumed (no steerState), the turn behaves normally with the live row after the steer.
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'q-1', role: 'user', content: 'use pnpm', timestamp: new Date().toISOString(), steered: true, turnId: 'run-4' } as never)
    })
    await listQueue([])
    await settle()
    const consumedSteer = host.querySelector<HTMLElement>('.steer-group')
    const liveAfter = host.querySelector<HTMLElement>('[data-turn-live]')
    expect(consumedSteer).not.toBeNull()
    expect(liveAfter).not.toBeNull()
    expect(consumedSteer!.compareDocumentPosition(liveAfter!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(liveAfter!.querySelector('.turn-live-toggle')).toBeNull()
  })

  it('waiting for a compaction leave its row to say what runs: nothing claims the agent thinks', async () => {
    const useAppStore = await store()
    await running()
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'c-4', role: 'assistant', kind: 'context_compaction', content: 'Compacting context…', streaming: true, timestamp: new Date().toISOString(), turnId: 'run-4' } as never)
      useAppStore.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-4', steerWait: wait({ kind: 'compaction', interruptible: false }) } } as never })
    })
    await listQueue([steer])
    await settle()
    expect(waitLine()?.textContent).toBe('Waiting for compaction')
    expect(host.textContent).toContain('Compacting context…')
    expect(host.textContent).not.toMatch(/Thinking|Waiting…/)
  })

  it('take their place once the agent has them: what it did stays above, what it does from then on shows below', async () => {
    const useAppStore = await store()
    const follows = (a: Element | null | undefined, b: Element | null | undefined): boolean => Boolean(a && b && a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    const live = () => host.querySelector<HTMLElement>('[data-turn-live]')
    const groups = () => [...host.querySelectorAll<HTMLElement>('.steer-group')]
    const turnState = (state: unknown) => act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'thinking', turnId: 'run-4', ...(state as object) } } as never }) })
    await act(async () => {
      useAppStore.getState().addMessage({ id: 'p-4', role: 'user', content: 'Run the tests', timestamp: earlier(10), turnId: 'run-4' } as never)
      useAppStore.getState().addMessage({ id: 'w-4', role: 'assistant', content: 'Before the steer.', timestamp: earlier(8), turnId: 'run-4' } as never)
    })
    await turnState({})
    await listQueue([steer])
    await settle()
    // Nothing runs that it waits for: it is where it stays once read, the live "Thinking" below it. The wait says so
    // once it lasts.
    expect(follows(groups()[0], live())).toBe(true)
    expect(groups()[0]!.querySelector('.steer-hold-wait.is-late')?.textContent).toBe('· Waiting for next step')
    expect(groups()[0]!.querySelector('[data-steer-pending]')).not.toBeNull()

    // The agent has it, though the queue still keeps it (a Stop now hands it back).
    await turnState({ steersTaken: ['q-1'] })
    await settle()
    expect(shown()).toContain('steer: use pnpm')
    const before = [...host.querySelectorAll<HTMLElement>('p')].find((node) => node.textContent === 'Before the steer.')
    expect(follows(before, groups()[0])).toBe(true)
    expect(follows(groups()[0], live())).toBe(true)
    expect(groups()[0]!.querySelector('.steer-hold-wait')).toBeNull()
    expect(groups()[0]!.querySelector('[data-steer-pending]')).toBeNull()

    // The next one joins it at once, sending or queued: one block with the live row below, so nothing moves as it is read.
    const next = queued('q-2', 'and lint', { intent: 'steer', state: 'steering', steerRunId: 'run-4' })
    const joined = () => {
      expect(groups()).toHaveLength(1)
      expect([...groups()[0]!.querySelectorAll('.chat-user-bubble')].map((bubble) => bubble.textContent)).toEqual(['use pnpm', 'and lint'])
      expect(follows(groups()[0], live())).toBe(true)
    }
    await act(async () => { useAppStore.getState().addMessage({ id: 'optimistic:2', role: 'user', content: 'and lint', timestamp: new Date().toISOString(), steered: true } as never) })
    await settle()
    joined()
    await act(async () => { useAppStore.getState().dropMessage('thread-a', 'optimistic:2') })
    await listQueue([steer, next])
    await settle()
    joined()

    // Held back for a reason, it waits below what the agent does now, with that reason.
    await turnState({ steersTaken: ['q-1'], steerWait: { ...wait({ kind: 'compaction', interruptible: false }), messageIds: ['q-2'] } })
    await settle()
    expect(groups()).toHaveLength(2)
    expect(groups()[0]!.textContent).toContain('use pnpm')
    expect(groups()[1]!.textContent).toContain('and lint')
    expect(follows(groups()[0], live())).toBe(true)
    expect(follows(live(), groups()[1])).toBe(true)
    expect(waitLine()?.textContent).toBe('Waiting for compaction')

    // Both read, and the provider names no step: the text above them is no longer being written, so the live row stays.
    await act(async () => {
      for (const item of [steer, next]) useAppStore.getState().addMessage({ id: item.id, role: 'user', content: item.content, timestamp: new Date().toISOString(), steered: true, turnId: 'run-4' } as never)
    })
    await listQueue([])
    await turnState({ phase: 'streaming' })
    await settle()
    joined()
    expect(live()!.hidden).toBe(false)
    // The step before it is held for a moment.
    await vi.waitFor(() => expect(live()!.textContent).toContain('Waiting…'))
  })

  it('offer Send now only while the wait can be interrupted, and the click names the wait it was shown for', async () => {
    const useAppStore = await store()
    await running(wait({ kind: 'approval', interruptible: false }))
    await listQueue([steer])
    await settle()
    expect(interruptButton()).toBeUndefined()

    await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'tool_running', turnId: 'run-4', steerWait: wait({ kind: 'tool', calls: [{ callId: 'c1', name: 'Bash' }], interruptible: true }, 3) } } as never }) })
    await settle(2)
    expect(interruptButton()?.textContent).toBe('Send now')
    // The wait changed before the click landed: the service refuses it as stale, and the button is offered again.
    interrupt.mockResolvedValueOnce({ ok: false, reason: 'stale' })
    await act(async () => { interruptButton()!.click() })
    await settle()
    expect(interrupt).toHaveBeenCalledExactlyOnceWith({ threadId: 'thread-a', runId: 'run-4', waitRev: 3 })
    expect(interruptButton()?.textContent).toBe('Send now')

    // Accepted: it shows that it sends until the wait changes.
    await act(async () => { interruptButton()!.click() })
    await settle()
    expect(interrupt).toHaveBeenCalledTimes(2)
    expect(interruptButton()?.textContent).toBe('Sending…')
    await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'tool_running', turnId: 'run-4', steerWait: wait({ kind: 'tool', calls: [{ callId: 'c2', name: 'Read' }], interruptible: true }, 4) } } as never }) })
    await settle(2)
    expect(interruptButton()?.textContent).toBe('Send now')
  })

  describe('the chord in an empty composer', () => {
    const input = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!
    const press = async (init: KeyboardEventInit = { ctrlKey: true }) => {
      await act(async () => {
        input().focus()
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }))
      })
      await settle(3)
    }
    const enter = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text)
        input().dispatchEvent(new Event('input', { bubbles: true }))
      })
      await press({})
    }
    const turn = async (state: object) => {
      const useAppStore = await store()
      await act(async () => { useAppStore.setState({ turnStates: { 'thread-a': { phase: 'tool_running', turnId: 'run-4', ...state } } as never }) })
      await settle(3)
    }
    const one = queued('q-1', 'one', { enqueuedAt: earlier(20) })
    const two = queued('q-2', 'two', { enqueuedAt: earlier(10) })
    /** Types "two" and presses Enter, with "one" queued before it; its send has no answer. Gives the send's id. */
    const sendTwo = async (): Promise<string> => {
      const sendToThread = vi.fn((..._args: unknown[]) => new Promise(() => undefined))
      orchestrator.sendToThread = sendToThread
      await running()
      await listQueue([one])
      await settle()
      await enter('two')
      await settle()
      return (sendToThread.mock.calls[0]![1] as { requestId: string }).requestId
    }

    it('sends the newest message that waits: queued into the reply, then through the wait, once for a press', async () => {
      await running()
      await listQueue([one, two])
      await settle()
      await press()
      expect(promoteToSteer.mock.calls).toEqual([['thread-a', 'q-2']])

      // It waits for the running command: a held key leaves it at that, a second press cuts in.
      await listQueue([{ ...two, intent: 'steer', state: 'steering', steerRunId: 'run-4' }, one])
      await turn({ steerWait: { ...wait({ kind: 'tool', calls: [{ callId: 'c1', name: 'Bash' }], interruptible: true }, 5), messageIds: ['q-2'] } })
      await press({ ctrlKey: true, repeat: true })
      expect(interrupt).not.toHaveBeenCalled()
      await press()
      expect(interrupt.mock.calls).toEqual([[{ threadId: 'thread-a', runId: 'run-4', waitRev: 5 }]])
      expect(interruptButton()?.textContent).toBe('Sending…')
      expect(promoteToSteer).toHaveBeenCalledTimes(1)
    })

    it('pressed before the message just sent is in the queue, sends that one once it is there, never the older one', async () => {
      const requestId = await sendTwo()
      await press()
      await press()
      expect(promoteToSteer).not.toHaveBeenCalled()
      await listQueue([one, { ...two, clientRequestId: requestId }])
      await settle()
      await listQueue([one, { ...two, clientRequestId: requestId }])
      await settle()
      expect(promoteToSteer.mock.calls).toEqual([['thread-a', 'q-2']])
    })

    it.each<[string, (requestId: string) => Promise<void>]>([
      ['its run ended', async () => { await turn({ phase: 'completed' }) }],
      ['another run took its place', async () => { await turn({ turnId: 'run-5' }) }],
      ['the message left the queue', async (requestId) => { await listQueue([one, { ...two, clientRequestId: requestId, state: 'claimed' }]) }],
      ['another thread was opened', async () => {
        const useAppStore = await store()
        await act(async () => { useAppStore.getState().switchToThread('thread-b') })
        await settle(3)
        await act(async () => { useAppStore.getState().switchToThread('thread-a') })
        await running()
      }]
    ])('a press kept for a message on its way is dropped once %s', async (_name, happens) => {
      const requestId = await sendTwo()
      await press()
      await happens(requestId)
      await turn({})
      await listQueue([one, { ...two, clientRequestId: requestId }])
      await settle()
      expect(promoteToSteer).not.toHaveBeenCalled()
    })

    it('pressed twice fast, sends one message: also when the turn has read it by the second press', async () => {
      let answer!: (result: unknown) => void
      promoteToSteer.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
      await running()
      await listQueue([one, two])
      await settle()
      await press()
      // Not answered; then a steer with no wait shown; then read, and gone from the queue.
      await press()
      await listQueue([{ ...two, intent: 'steer', state: 'steering', steerRunId: 'run-4' }, one])
      await act(async () => { answer({ ok: true }) })
      await settle(3)
      await press()
      await listQueue([one])
      await settle(3)
      await press()
      expect(promoteToSteer.mock.calls).toEqual([['thread-a', 'q-2']])
      // A later press is for the one that waits now.
      const now = Date.now()
      vi.spyOn(Date, 'now').mockReturnValue(now + 5_000)
      await press()
      vi.mocked(Date.now).mockRestore()
      expect(promoteToSteer.mock.calls.at(-1)).toEqual(['thread-a', 'q-1'])
    })

    it('pressed again right after it steered the typed text, sends no older message', async () => {
      orchestrator.steer = vi.fn(() => new Promise(() => undefined))
      await running()
      await listQueue([one])
      await settle()
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), 'two')
        input().dispatchEvent(new Event('input', { bubbles: true }))
      })
      await press()
      await press()
      expect(orchestrator.steer).toHaveBeenCalledTimes(1)
      expect(promoteToSteer).not.toHaveBeenCalled()
    })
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
