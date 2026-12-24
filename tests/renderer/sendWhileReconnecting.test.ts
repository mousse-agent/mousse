// @vitest-environment jsdom
/**
 * A message sent while this window's connection to the background service is being opened again (the service froze and
 * did not answer the handshake, `hello_timeout`) was lost behind "Something went wrong ... Reference: <id>". It never
 * reached the service, so the chat keeps it shown, says it is reconnecting, and sends it again with the same request id
 * once the window reconnects. Cancel puts it back in the composer. A send that may have arrived is never sent again.
 *
 * The real chat with the bridge stubbed; main's answers are built by main's own error mapping.
 */
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { guiSendFailureAnswer } from '../../src/main/mms/requestErrors'
import { HELLO_TIMEOUT_CODE } from '../../src/mms/protocol/client'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { Thread } from '../../src/shared/types'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is read from the store; the shell shows the composer only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', () => ({
  MousseAgentChatShell: ({ composer }: { composer: unknown }) => composer
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

/**
 * The wait's time, passed in: `now` is the monotonic clock, and `advance` lets that much time pass, ending the waits
 * in progress. No real time passes in these tests.
 */
const time = vi.hoisted(() => {
  const state = { now: 0, pending: [] as Array<{ at: number; resolve: () => void }> }
  return {
    state,
    clock: {
      waitMs: 180_000,
      nudgeMs: 20_000,
      now: () => state.now,
      delay: (ms: number) => {
        let resolve!: () => void
        const done = new Promise<void>((settle) => { resolve = settle })
        const entry = { at: state.now + ms, resolve }
        state.pending.push(entry)
        return { done, cancel: () => { state.pending = state.pending.filter((pending) => pending !== entry) } }
      }
    },
    /** The waits in progress (each a 20 s retry or the rest of the 3 minutes). */
    waits: () => state.pending.length,
    advance(ms: number) {
      state.now += ms
      const due = state.pending.filter((entry) => entry.at <= state.now)
      state.pending = state.pending.filter((entry) => entry.at > state.now)
      for (const entry of due) entry.resolve()
    }
  }
})
vi.mock('../../src/renderer/lib/reconnectingSend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/lib/reconnectingSend')>()
  return {
    ...actual,
    sendWhileReconnecting: (attempt: Parameters<typeof actual.sendWhileReconnecting>[0], hooks: Parameters<typeof actual.sendWhileReconnecting>[1]) =>
      actual.sendWhileReconnecting(attempt, hooks, time.clock)
  }
})

const PROFILE = 'prf_reconnect'
const THREAD = 'thread-1'
const OTHER_THREAD = 'thread-2'
const catalog = (): LlmProviderOption[] => [{ id: 'claude-subscription', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] }]
const settings = (): MousseSettings => ({
  provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'accept_edits' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)
// A thread that already has a turn behind it: a send is an ordinary message, not a first one.
const thread: Thread = {
  id: THREAD, name: 'Report', createdAt: '2026-12-21T00:00:00Z', updatedAt: '2026-12-21T00:00:00Z', startedAt: '2026-12-21T00:00:00Z', settingsRevision: 1,
  modelOverride: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' }
} as Thread
const otherThread: Thread = { ...thread, id: OTHER_THREAD, name: 'Budget' } as Thread

/** What main answers a send the window could not write: its connection's handshake got no answer. */
const helloTimeout = () => guiSendFailureAnswer(Object.assign(new Error('Hello timeout'), { code: HELLO_TIMEOUT_CODE })).answer
/** What main answers a send that was written and got no answer in time: it may have arrived. */
const noAnswer = () => guiSendFailureAnswer(new Error('Request timeout: orchestrator.send')).answer

let root: Root
let host: HTMLElement
let sends: Array<{ content: string; requestId: string; answer: (value: unknown) => void }>
let reconnectListeners: Set<() => void>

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
      get: () => Promise.resolve(settings()),
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: catalog(), agentTypes: [] })
    }),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    threads: section({ get: () => Promise.resolve(thread), select: () => Promise.resolve() }),
    app: section({
      onWindowReconnected: (cb: () => void) => {
        reconnectListeners.add(cb)
        return () => { reconnectListeners.delete(cb) }
      }
    }),
    orchestrator: section({
      sendToThread: (_threadId: string, request: { content: string; requestId: string }) =>
        new Promise((resolve) => { sends.push({ content: request.content, requestId: request.requestId, answer: resolve }) }),
      isTurnActive: () => Promise.resolve(false)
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

async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function start() {
  vi.resetModules()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.getState().activateProfile(PROFILE)
  useAppStore.setState({ workspaceReady: true, threads: [thread, otherThread], activeThreadId: THREAD, messages: [] })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  const { ToastHost } = await import('../../src/renderer/components/ui/Toast')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(createElement(Fragment, null, createElement(OrchestratorChat), createElement(ToastHost))))
  await settle()
  return useAppStore
}

const composer = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!

async function send(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), text)
    composer().dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { composer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await settle()
}

async function answer(index: number, value: unknown): Promise<void> {
  await act(async () => { sends[index].answer(value) })
  await settle()
}

/** This window's connection to the service is open again (`app:windowReconnected`). */
async function reconnect(): Promise<void> {
  await act(async () => { for (const listener of [...reconnectListeners]) listener() })
  await settle()
}

/** Quits or reloads the window: its page is hidden for good, and only what was saved stays. */
function quit(): void {
  act(() => { window.dispatchEvent(new Event('pagehide')) })
  act(() => root.unmount())
  host.remove()
}

/** Lets `ms` of the wait pass (a 20 s retry, or the rest of the 3 minutes). */
async function pass(ms: number): Promise<void> {
  await act(async () => { time.advance(ms) })
  await settle()
}

/** Opens another thread in the chat (or this one again). */
async function open(store: Awaited<ReturnType<typeof start>>, threadId: string): Promise<void> {
  await act(async () => { store.setState({ activeThreadId: threadId, messages: [] }) })
  await settle()
}

const notice = () => host.querySelector('.composer-notice')
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name)
const shownPrompts = (store: Awaited<ReturnType<typeof start>>) =>
  store.getState().messages.filter((message) => message.role === 'user').map((message) => message.content)

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  window.localStorage.clear()
  time.state.now = 0
  time.state.pending = []
  sends = []
  reconnectListeners = new Set()
  stubBridge()
})

afterEach(() => {
  try { act(() => root.unmount()) } catch { /* unmounted by the test */ }
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('a message sent while the window reconnects to the background service', () => {
  it('stays shown, says it is reconnecting, and is sent again once with the same request id when the window reconnects', async () => {
    const store = await start()
    await send('Write the report')
    expect(sends).toHaveLength(1)
    await answer(0, helloTimeout())

    // Kept: shown in the transcript, not back in the composer, no error and no reference.
    expect(composer().value).toBe('')
    expect(shownPrompts(store)).toEqual(['Write the report'])
    expect(notice()?.textContent).toContain('Reconnecting to Mousse')
    expect(notice()?.textContent).not.toMatch(/Something went wrong|Reference/)
    expect(sends).toHaveLength(1)

    await reconnect()
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ content: 'Write the report', requestId: sends[0].requestId })

    await answer(1, { message: '', actions: [] })
    expect(notice()).toBeNull()
    expect(composer().value).toBe('')
    // A later reconnect sends nothing more.
    await reconnect()
    expect(sends).toHaveLength(2)
  })

  it('Cancel puts the message back in the composer and it is not sent when the window reconnects', async () => {
    const store = await start()
    await send('Run the tests')
    await answer(0, helloTimeout())
    expect(composer().value).toBe('')

    await act(async () => { button('Cancel')!.click() })
    await settle()
    expect(composer().value).toBe('Run the tests')
    expect(shownPrompts(store)).toEqual([])
    expect(notice()).toBeNull()

    await reconnect()
    expect(sends).toHaveLength(1)
  })

  it('never sends again by itself a message that may have arrived (no answer in time)', async () => {
    await start()
    await send('Deploy it')
    await answer(0, noAnswer())
    expect(notice()?.textContent).not.toContain('Reconnecting to Mousse')

    await reconnect()
    expect(sends).toHaveLength(1)
  })
  it('ends the notice once the service takes the message sent again, while its reply still runs', async () => {
    const store = await start()
    await send('Write the report')
    await answer(0, helloTimeout())
    await reconnect()
    expect(sends).toHaveLength(2)

    // The service saved the prompt and started its turn; the send answers only when that turn ends.
    await act(async () => { store.getState().addMessage({ id: 'msg-saved', role: 'user', content: 'Write the report', timestamp: new Date().toISOString() }) })
    await settle()
    expect(notice()).toBeNull()
    expect(button('Cancel')).toBeUndefined()
    expect(composer().value).toBe('')
  })

  it('puts the waiting message back in the composer after a reload', async () => {
    await start()
    await send('Write the report')
    await answer(0, helloTimeout())
    expect(composer().value).toBe('')

    quit()
    await start()
    expect(composer().value).toBe('Write the report')
  })

  it('shows the notice only on its own thread, and still sends once when the window reconnects', async () => {
    const store = await start()
    await send('Write the report')
    await answer(0, helloTimeout())
    expect(notice()?.textContent).toContain('Reconnecting to Mousse')

    await open(store, OTHER_THREAD)
    expect(notice()).toBeNull()
    await open(store, THREAD)
    expect(notice()?.textContent).toContain('Reconnecting to Mousse')

    await reconnect()
    expect(sends).toHaveLength(2)
    expect(sends[1].requestId).toBe(sends[0].requestId)
  })

  it('says so when it gives up while another thread is open, and the message is back in its own thread', async () => {
    const store = await start()
    await send('Write the report')
    await answer(0, helloTimeout())
    await open(store, OTHER_THREAD)

    // Every 20 s it is sent again, and the window never reconnects; the last try goes at the 3 minutes.
    for (let index = 1; time.waits() > 0; index += 1) {
      await pass(20_000)
      expect(sends).toHaveLength(index + 1)
      await answer(index, helloTimeout())
    }
    expect(sends).toHaveLength(10)
    expect(document.body.textContent).toContain('your message to “Report” wasn’t sent. It’s back in that thread’s composer.')
    expect(store.getState().composerDrafts[THREAD]).toBe('Write the report')
  })
})

describe('waiting to send again (sendWhileReconnecting)', () => {
  const refused = () => ({ message: '', actions: [], requestAcknowledged: false as const, error: { code: 'service_reconnecting', message: 'Mousse is reconnecting' } })
  const taken = () => ({ message: '', actions: [] })
  async function helper() {
    return (await import('../../src/renderer/lib/reconnectingSend')).sendWhileReconnecting
  }
  /** Each try as it is asked, answered by the test. */
  function tries() {
    const asked: Array<{ at: number; answer: (value: unknown) => void }> = []
    return { asked, attempt: () => new Promise<never>((resolve) => { asked.push({ at: time.state.now, answer: resolve as (value: unknown) => void }) }) }
  }
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)) }
  const hooks = (extra: Partial<Parameters<Awaited<ReturnType<typeof helper>>>[1]> = {}) => ({ waiting: () => undefined, done: () => undefined, mayResend: () => true, ...extra })

  it('sends again every 20 s when no reconnect is heard', async () => {
    const sendWhileReconnecting = await helper()
    const { asked, attempt } = tries()
    const sent = sendWhileReconnecting(attempt, hooks())
    await flush()
    asked[0].answer(refused())
    await flush()
    expect(asked).toHaveLength(1)
    time.advance(19_999)
    await flush()
    expect(asked).toHaveLength(1)
    time.advance(1)
    await flush()
    expect(asked).toHaveLength(2)
    asked[1].answer(taken())
    await expect(sent).resolves.toEqual(taken())
  })

  it('makes one last try at the 3 minutes, then gives up', async () => {
    const sendWhileReconnecting = await helper()
    const { asked, attempt } = tries()
    const sent = sendWhileReconnecting(attempt, hooks())
    const outcome = sent.then(() => 'sent', (error: Error) => error.message)
    for (let index = 0; index < 20 && asked.length > index; index += 1) {
      await flush()
      asked[index].answer(refused())
      await flush()
      time.advance(20_000)
      await flush()
    }
    expect(await outcome).toMatch(/Couldn’t reconnect/)
    expect(asked.at(-1)!.at).toBe(180_000)
    expect(asked).toHaveLength(10)
  })

  it('does not count time the computer slept, and tries again after waking before deciding', async () => {
    const sendWhileReconnecting = await helper()
    const { asked, attempt } = tries()
    let settled = false
    const sent = sendWhileReconnecting(attempt, hooks())
    void sent.finally(() => { settled = true }).catch(() => undefined)
    await flush()
    asked[0].answer(refused())
    await flush()
    // The computer sleeps for an hour in the middle of a 20 s wait.
    time.advance(3_600_000)
    await flush()
    expect(asked).toHaveLength(2)
    asked[1].answer(refused())
    await flush()
    // Just awake and not reconnected yet: it still waits.
    expect(settled).toBe(false)
    expect(time.waits()).toBe(1)
    await reconnect()
    expect(asked).toHaveLength(3)
    asked[2].answer(taken())
    await expect(sent).resolves.toEqual(taken())
  })

  it('Cancel during a send again takes the message back only if that send did not reach the service', async () => {
    const sendWhileReconnecting = await helper()
    for (const [second, expected] of [[refused(), 'cancelled'], [taken(), 'sent']] as const) {
      const { asked, attempt } = tries()
      let cancel = () => {}
      const sent = sendWhileReconnecting(attempt, hooks({ waiting: (stop) => { cancel = stop } }))
        .then(() => 'sent', (error: { code?: string }) => error.code === 'send_cancelled' ? 'cancelled' : String(error.code))
      await flush()
      asked[0].answer(refused())
      await flush()
      await reconnect()
      expect(asked).toHaveLength(2)
      cancel()
      asked[1].answer(second)
      expect(await sent).toBe(expected)
      expect(asked).toHaveLength(2)
    }
  })
})
