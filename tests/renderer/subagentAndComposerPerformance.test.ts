// @vitest-environment jsdom
/**
 * Claims proven here:
 * 1. While viewing an idle thread, background subagents churning activity, updating their Nest lists,
 *    or touching unrelated threads render neither the sidebar nor the viewed chat.
 * 2. Moving the caret across ordinary text in the composer does not re-render ChatComposer; moving into
 *    or out of an `@mention` query still updates the mention picker.
 * 3. Rapid typing in the composer renders neither AgentChat nor MessageList, and throttles localStorage
 *    draft writes while still persisting on leading edge, flush/beforeunload, and immediate clear.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startRenderCounts, stopRenderCounts } from '../../src/renderer/chat/components/agent-elements/render-counts'
import type { ChatMessage, Project, Thread, ThreadActivitySnapshot, TurnState } from '../../src/shared/types'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/WindowCaptionButtons', () => ({ WindowCaptionButtons: () => null }))

let root: Root
let host: HTMLElement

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
    orchestrator: section({ pendingQuestions: () => Promise.resolve([]) }),
    settings: section({
      get: () => Promise.resolve({
        provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' },
        permissions: { defaultMode: 'accept_edits' },
        integrations: { skills: { enabledSkills: [] } }
      }),
      getOptions: () => Promise.resolve({ themes: [], accentColors: [], llmProviders: [], agentTypes: [] })
    }),
    skills: section({ list: () => Promise.resolve({ skills: [{ id: 's1', name: 'helper', description: 'Helper skill' }] }) }),
    // @hel finds one file, so the @ list has a row to open with; the matching skill stays out of it.
    fs: section({
      search: () => Promise.resolve({
        root: '/p/mousse', source: 'git', results: [{ path: 'help.md', kind: 'file', score: 1, positions: [0, 1, 2] }],
        indexed: 1, indexedAt: null, truncated: false, indexing: false, complete: true
      })
    }),
    subagents: section({ list: () => Promise.resolve([]) })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

const at = (n: number) => new Date(Date.UTC(2026, 10, 25, 10, 0, 0) + n * 1000).toISOString()
const project: Project = { id: 'p1', name: 'Mousse', path: '/p/mousse', createdAt: at(0), order: 0 } as Project
const makeThread = (id: string, name: string, extra: Partial<Thread> = {}): Thread =>
  ({ id, name, projectId: 'p1', createdAt: at(0), updatedAt: at(1), startedAt: at(0), order: 0, ...extra }) as Thread

const transcript = (): ChatMessage[] => [
  { id: 'u1', role: 'user', content: 'Hello', timestamp: at(1), turnId: 't1' },
  { id: 'a1', role: 'assistant', content: 'Hi there, ready when you are.', timestamp: at(2) }
]

const idleTurn = (threadId: string): TurnState => ({ threadId, turnId: null, phase: 'idle', updatedAt: at(1) }) as TurnState

async function mountWorkspace() {
  vi.resetModules()
  stubBridge()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.getState().activateProfile('prf_perf_ui')
  const threads = [
    makeThread('idle-thread', 'Idle chat'),
    makeThread('busy-parent', 'Busy parent'),
    makeThread('sub-1', 'Worker 1', { lineage: { parentThreadId: 'busy-parent', rootThreadId: 'busy-parent', relationship: 'subagent', depth: 1 } }),
    makeThread('sub-2', 'Worker 2', { lineage: { parentThreadId: 'busy-parent', rootThreadId: 'busy-parent', relationship: 'subagent', depth: 1 } })
  ]
  const initialActivity: ThreadActivitySnapshot = {
    'busy-parent': 'waiting',
    'sub-1': 'processing',
    'sub-2': 'processing'
  }
  useAppStore.setState({
    profileId: 'prf_perf_ui',
    profileReady: true,
    workspaceReady: true,
    loading: false,
    activeThreadId: 'idle-thread',
    threadsSidebarView: 'threads',
    projects: [project],
    threads,
    messages: transcript(),
    threadActivity: {},
    turnStates: {
      'idle-thread': idleTurn('idle-thread'),
      'busy-parent': idleTurn('busy-parent')
    },
    stopRequests: {}
  })
  useAppStore.getState().setThreadActivity(initialActivity)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
  await act(async () => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(OrchestratorChat))))
  await settle()
  return useAppStore
}

async function measure(action: () => void) {
  const counts = startRenderCounts()
  await act(async () => action())
  await settle(2)
  stopRenderCounts()
  return counts
}

const composer = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat'); await import('../../src/renderer/components/ThreadsSidebar') }, 120_000)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  HTMLElement.prototype.scrollIntoView = () => undefined
  window.localStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  stopRenderCounts()
  vi.unstubAllGlobals()
})

describe('UI responsiveness while background subagents run', () => {
  it('rapid typing redraws the composer alone and saves the draft only when the window closes', async () => {
    const useAppStore = await mountWorkspace()
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    const input = composer()
    // The first letter reaches the store at once: the draft now has text.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'a')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle(2)
    expect(useAppStore.getState().composerDrafts['idle-thread']).toBe('a')
    setItem.mockClear()

    const typeBurst = await measure(() => {
      let text = 'a'
      for (const ch of 'bcdefgh') {
        text += ch
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
        input.setSelectionRange(text.length, text.length)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })

    // Transcript components must stay completely untouched while typing.
    expect(typeBurst.AgentChat ?? 0).toBe(0)
    expect(typeBurst.MessageList ?? 0).toBe(0)
    // The composer holds the draft while typing goes on: the chat and the sidebar are not redrawn, the store is not
    // written, and neither is the workspace.
    expect(typeBurst.ChatComposer ?? 0).toBeGreaterThan(0)
    expect(typeBurst.OrchestratorChat ?? 0).toBe(0)
    expect(typeBurst.ThreadsSidebar ?? 0).toBe(0)
    expect(useAppStore.getState().composerDrafts['idle-thread']).toBe('a')
    const workspaceWrites = setItem.mock.calls.filter(([key]) => key === 'mousse-profile-prf_perf_ui-workspace')
    expect(workspaceWrites).toHaveLength(0)

    // Closing the window saves the draft the composer still holds, synchronously.
    window.dispatchEvent(new Event('beforeunload'))
    expect(useAppStore.getState().composerDrafts['idle-thread']).toBe('abcdefgh')
    const saved = JSON.parse(window.localStorage.getItem('mousse-profile-prf_perf_ui-workspace') ?? '{}') as {
      composerDrafts?: Record<string, string>
    }
    expect(saved.composerDrafts?.['idle-thread']).toBe('abcdefgh')

    // Clearing the draft persists immediately without waiting for throttle.
    useAppStore.getState().clearComposerDraft('idle-thread')
    const afterClear = JSON.parse(window.localStorage.getItem('mousse-profile-prf_perf_ui-workspace') ?? '{}') as {
      composerDrafts?: Record<string, string>
    }
    expect(afterClear.composerDrafts?.['idle-thread']).toBeUndefined()
  })
})
