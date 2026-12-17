// @vitest-environment jsdom
/**
 * Opening a thread again, through the chat a person uses (OrchestratorChat with the bridge stubbed): the window last
 * saw its run stopped, and the run has gone on since (on another computer, or while this window missed its updates).
 * While main reads the thread, the chat does not say "Run interrupted" from the turn it held; what the read says is
 * shown: Working for a run that runs, "Run interrupted" for one that really was cut off (a restart, a Stop).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TurnState } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

let root: Root
let host: HTMLElement
let select: ReturnType<typeof vi.fn>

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
    orchestrator: section({ isTurnActive: vi.fn(async () => false) }),
    // Main reads the thread; its answer is the turn states the test delivers.
    threads: section({ select }),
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
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
}

const notice = () => host.querySelector<HTMLElement>('.chat-run-interrupted')
const turn = (phase: TurnState['phase'], turnId: string): TurnState => ({ threadId: 'thread-b', turnId, phase, updatedAt: new Date().toISOString(), startedAt: new Date().toISOString() })

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  select = vi.fn(() => new Promise(() => undefined))
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  // The window showed thread B when its run was stopped, then moved to thread A.
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, threadActivity: {}, stopRequests: {},
    turnStates: { 'thread-b': turn('stopped', 'run-1') } as never,
    activeThreadId: 'thread-b',
    openingThreadId: null,
    threads: [
      { id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0 },
      { id: 'thread-b', name: 'B', createdAt: now, updatedAt: now, startedAt: now, order: 1 }
    ] as never,
    messages: [
      { id: 'u-1', role: 'user', content: 'Fix the staging deploy', timestamp: now, turnId: 'run-1' },
      { id: 'a-1', role: 'assistant', content: 'Reading the deploy script', timestamp: now }
    ] as never
  })
  useAppStore.getState().switchToThread('thread-a')
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

async function reopenB(): Promise<void> {
  const { openAndSelect } = await import('../../src/renderer/lib/threadActions')
  await act(async () => { void openAndSelect('thread-b') })
  await settle()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  // Its transcript is on screen from the window's copy; main's read has not answered.
  expect(useAppStore.getState().activeThreadId).toBe('thread-b')
  expect(host.textContent).toContain('Reading the deploy script')
  expect(select).toHaveBeenCalledWith('thread-b')
}

async function mainSays(state: TurnState): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  await act(async () => useAppStore.getState().setTurnState(state))
  await settle()
}

describe('opening a thread whose run went on after the window last saw it stopped', () => {
  it('does not say "Run interrupted" while the thread is read, then shows the run working', async () => {
    await reopenB()
    expect(notice()).toBeNull()

    await mainSays(turn('streaming', 'run-2'))
    expect(notice()).toBeNull()
    expect(host.textContent).toContain('Working')
  })

  it('says "Run interrupted" when the read says the run really was cut off', async () => {
    await reopenB()
    expect(notice()).toBeNull()

    await mainSays(turn('stopped', 'run-1'))
    expect(notice()?.textContent).toContain('Run interrupted')
  })

  it('keeps showing a Stop this window is still waiting on', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const running = turn('streaming', 'run-2')
    // The person stopped B's run here, then opened A; the service has not confirmed the Stop yet.
    act(() => useAppStore.setState({
      turnStates: { 'thread-b': { ...running, phase: 'stopped' } } as never,
      stopRequests: { 'thread-b': { turnId: 'run-2', daemon: running, requestedAt: Date.now() } }
    }))
    await reopenB()
    expect(notice()?.textContent).toContain('Run interrupted')
  })
})
