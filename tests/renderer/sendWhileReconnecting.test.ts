// @vitest-environment jsdom
/**
 * A message sent while this window's connection to the background service is being opened again (the service froze and
 * did not answer the handshake, `hello_timeout`) was lost behind "Something went wrong ... Reference: <id>". It never
 * reached the service, so the chat keeps it shown, says it is reconnecting, and sends it again with the same request id
 * once the window reconnects. Cancel puts it back in the composer. A send that may have arrived is never sent again.
 *
 * The real chat with the bridge stubbed; main's answers are built by main's own error mapping.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { guiSendFailureAnswer } from '../../src/main/mms/requestErrors'
import { HELLO_TIMEOUT_CODE } from '../../src/mms/protocol/client'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is read from the store; the shell shows the composer only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', () => ({
  MousseAgentChatShell: ({ composer }: { composer: unknown }) => composer
}))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const PROFILE = 'prf_reconnect'
const THREAD = 'thread-1'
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
  useAppStore.setState({ workspaceReady: true, threads: [thread], activeThreadId: THREAD, messages: [] })
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(createElement(OrchestratorChat)))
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

const notice = () => host.querySelector('.composer-notice')
const button = (name: string) => [...host.querySelectorAll('button')].find((entry) => entry.textContent === name)
const shownPrompts = (store: Awaited<ReturnType<typeof start>>) =>
  store.getState().messages.filter((message) => message.role === 'user').map((message) => message.content)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  window.localStorage.clear()
  sends = []
  reconnectListeners = new Set()
  stubBridge()
})

afterEach(() => {
  act(() => root.unmount())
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
})
