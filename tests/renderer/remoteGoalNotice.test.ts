// @vitest-environment jsdom
/**
 * The chat on a thread of another computer shows that thread's goal from its row, as for a thread of this computer, and
 * the notice's Stop asks for it by the thread's qualified id, which routes the call to the computer that runs it.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { newGoal } from '../../src/shared/threadGoal'
import { qualifyId } from '../../src/shared/threadRef'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer and its notices only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer }: { composer: never }) => create(ComposerNoticeProvider, null, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const THREAD = qualifyId(NODE, 'thread-a')

let OrchestratorChat: typeof import('../../src/renderer/components/OrchestratorChat').OrchestratorChat
let root: Root
let host: HTMLElement

/** `window.mousse` with the given sections' methods; anything else stays pending, `on…` returns an unsubscribe. */
function stubBridge(bridge: Record<string, Record<string, unknown>>): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : (..._args: unknown[]) => pending()
      }
    })
  const sections: Record<string, unknown> = Object.fromEntries(Object.entries(bridge).map(([name, methods]) => [name, section(methods)]))
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

// The chat's first import is slow on a cold run; it gets its own time, apart from the test's.
beforeAll(async () => {
  ;({ OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat'))
}, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false,
    activeThreadId: THREAD,
    threads: [{ id: THREAD, name: 'A', node: NODE, createdAt: now, updatedAt: now, startedAt: now, order: 0, goal: { ...newGoal('Make the tests pass', 20, now, 'epoch-1'), turns: 3 } }] as never,
    messages: [{ id: 'm-1', role: 'user', content: 'Make the tests pass', timestamp: now }] as never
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

it("shows a thread of another computer's goal, and its Stop goes to that thread", async () => {
  // Only the goal's own call answers; every other read the chat makes stays pending.
  const request = vi.fn((method: string, _params?: unknown) => (method === 'threads.goal' ? Promise.resolve({ goal: null }) : new Promise(() => undefined)))
  stubBridge({ platformRequest: { request }, skills: { list: () => Promise.resolve({ skills: [] }) } })
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()

  const line = [...host.querySelectorAll<HTMLElement>('.composer-notice-text')].find((entry) => entry.textContent?.includes('Goal'))
  expect(line?.textContent).toContain('Goal · Working · turn 3/20')
  expect(line?.textContent).toContain('Make the tests pass')
  const stop = [...host.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Stop' || button.getAttribute('aria-label') === 'Stop')
  await act(async () => stop!.click())
  expect(request).toHaveBeenCalledWith('threads.goal', { threadId: THREAD, action: 'stop' })
})
