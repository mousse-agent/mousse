// @vitest-environment jsdom
/**
 * A background native subagent (Claude Code's `Agent` with `run_in_background`) opened from its thread, after the turn
 * that started it ended, as a person sees it. Inputs that change the outcome:
 * - where it opens: the side panel has room and is the setting, or not (its page then covers the chat)
 * - what the page can read: the agent's own transcript (its launch named a task output file, on this computer), or
 *   only the parent's transcript (no file named, or a thread on another computer)
 * - the parent's turn: running, or over while the agent runs on
 * - text selected in the chat when its page covers the chat
 * The surfaces are mounted together over one transcript, as the window draws them; only the bridge is stubbed.
 */
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackgroundWorkRow } from '../../src/renderer/components/BackgroundWorkRow'
import { NativeSubagentPage } from '../../src/renderer/components/NativeSubagentPage'
import { SubagentSidePanel } from '../../src/renderer/components/sideChats/SubagentSidePanel'
import { setSidePanelSettings } from '../../src/renderer/lib/sidePanelSettings'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useNativeSubagentViewStore } from '../../src/renderer/stores/nativeSubagentViewStore'
import { useSideThreadStore } from '../../src/renderer/stores/sideThreadStore'
import { BACKGROUND_SUMMARY, type AgentActivityItem } from '../../src/shared/agentActivity'
import type { ThreadBackgroundWork } from '../../src/shared/backgroundWork'
import type { ChatMessage } from '../../src/shared/types'
import { workflowAgentLog } from '../../src/mms/harness/vendors/claude/workflowAgentLog'
import { act } from './testAct'

// The side panel's thread column brings the composer, and with it dictation's audio graph, which jsdom lacks.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
// The chat's shell is a conversation to select text in, and its composer.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: h } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  const { QUOTE_SOURCE_ATTRIBUTE } = await import('../../src/renderer/components/SelectionReplyButton')
  return {
    MousseAgentChatShell: ({ composer }: { composer: never }) =>
      h(ComposerNoticeProvider, null, h('div', { [QUOTE_SOURCE_ATTRIBUTE]: '', className: 'conversation' }, h('p', { id: 'said' }, 'A finished reply.')), composer)
  }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-12-19T10:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const RUN = 'run:thread:t1:ordinal:1'
const AGENT = 'a966c48dd26cf017c'
const OUTPUT = `/tmp/claude-1000/-p/s1/tasks/${AGENT}.output`

const helperRow = (outputFile: string | null): ChatMessage =>
  ({
    id: 'h1', role: 'system', kind: 'mcp_tool_call', content: '', timestamp: at(0), turnId: RUN,
    toolCall: { title: 'Agent', summary: 'Agent', details: [], status: 'complete', toolName: 'Agent' },
    activity: {
      id: 'h1', callId: 'toolu_h1', toolName: 'Agent', runId: RUN, startedAt: at(0), endedAt: at(1),
      kind: 'subagent', agentType: 'general-purpose', description: 'Fix the upload test', prompt: 'Fix the upload test.',
      background: true, nativeId: AGENT, status: 'done', summary: BACKGROUND_SUMMARY,
      ...(outputFile ? { outputFile } : {})
    } as AgentActivityItem
  }) as ChatMessage

// The one call the parent's transcript caught before its turn ended.
const caughtCall: ChatMessage = {
  id: 'h1-c1', role: 'assistant', kind: 'tool_call', content: '', timestamp: at(2), turnId: RUN,
  toolCall: { title: 'Bash', summary: '', details: [], status: 'complete', toolName: 'Bash' },
  activity: { id: 'h1-c1', callId: 'toolu_c1', parentId: 'h1', toolName: 'Bash', kind: 'command', command: 'npm test', status: 'done', startedAt: at(2), endedAt: at(3) } as AgentActivityItem
} as ChatMessage

const transcript = (outputFile: string | null = OUTPUT): ChatMessage[] => [
  { id: 'u1', role: 'user', content: 'Fix the upload test in the background', timestamp: at(0), turnId: RUN } as ChatMessage,
  helperRow(outputFile),
  caughtCall
]

// The parent's turn is over; Claude Code still runs the agent.
const work: ThreadBackgroundWork = { threadId: 't1', items: [], providerWork: true, providerTasks: [{ id: AGENT, kind: 'other', description: 'Fix the upload test', stoppable: true }] }

const line = (entry: unknown) => JSON.stringify(entry)
// The agent's own transcript, in Claude Code's session format: what it wrote, and every call it made since.
const AGENT_TRANSCRIPT = [
  line({ type: 'user', timestamp: at(1), message: { role: 'user', content: 'Fix the upload test.' } }),
  line({ type: 'assistant', timestamp: at(2), message: { role: 'assistant', content: [{ type: 'text', text: 'Running the suite first.' }, { type: 'tool_use', id: 'toolu_c1', name: 'Bash', input: { command: 'npm test' } }] } }),
  line({ type: 'user', timestamp: at(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_c1', content: '1 failed' }] } }),
  line({ type: 'assistant', timestamp: at(300), message: { role: 'assistant', content: [{ type: 'text', text: 'The upload test reads a stale part; fixing it.' }, { type: 'tool_use', id: 'toolu_e1', name: 'Edit', input: { file_path: '/p/src/upload.ts', old_string: 'a', new_string: 'b' } }] } })
].join('\n')

let host: HTMLDivElement
let root: Root
const log = vi.fn(async (_file: string, _agent: string, rootId: string) => workflowAgentLog(AGENT_TRANSCRIPT, rootId))

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(() => {
  log.mockClear()
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  useAppStore.setState(useAppStore.getInitialState())
  useNativeSubagentViewStore.setState({ open: null })
  useSideThreadStore.getState().clear()
  setSidePanelSettings({ openBotThreadsInSidePanel: true, openSubagentsInSidePanel: true })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a background helper opened after its turn ended', () => {
  beforeEach(() => {
    ;(window as unknown as { mousse: unknown }).mousse = {
      orchestrator: { getMessages: async () => [], abort: async () => true },
      subagents: { list: async () => [], onUpdated: () => () => undefined },
      threads: { get: async () => null, stopBackground: async () => true },
      nativeSubagents: { log }
    }
  })

  const render = async (messages: ChatMessage[]) => {
    useAppStore.setState({
      activeThreadId: 't1', messages, threadActivity: { t1: 'waiting' }, backgroundWorkByThread: { t1: work },
      turnStates: { t1: { phase: 'completed', turnId: RUN } } as never
    })
    await act(async () => {
      root.render(createElement(Fragment, null,
        createElement('main', null, createElement('p', null, 'The chat'), createElement(NativeSubagentPage, { threadId: 't1' })),
        createElement('footer', null, createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work, onStopAll: () => undefined })),
        createElement('section', { className: 'panel' }, createElement(SubagentSidePanel))))
    })
  }
  const text = (selector: string) => host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  const openFromPill = async () => {
    if (!host.querySelector('footer .bgi-line-main')) await act(async () => host.querySelector<HTMLButtonElement>('footer .bgi-bar')!.click())
    await act(async () => host.querySelector<HTMLButtonElement>('footer .bgi-line-main')!.click())
  }

  it('opens in the side panel beside the chat, with what it wrote and every call from its own transcript', async () => {
    await render(transcript())
    await openFromPill()
    // Beside the chat, not over it.
    expect(host.querySelector('.panel .native-subagent-page')).not.toBeNull()
    expect(host.querySelector('main .native-subagent-page')).toBeNull()
    expect(useAppStore.getState().mainView).toBe('subagent')
    // Read on this computer through the file its launch named, nested under its call.
    await vi.waitFor(() => expect(text('.panel .native-subagent-calls')).toContain('The upload test reads a stale part; fixing it.'))
    const page = text('.panel .native-subagent-page')
    expect(page).toContain('Running the suite first.')
    // Both calls, the one made after the turn ended too; nothing says the page is behind.
    expect(text('.panel .native-subagent-count')).toBe('2')
    expect(host.querySelector('.native-subagent-asof')).toBeNull()
    // Its close button closes the panel's subagent; the chat was never covered.
    await act(async () => host.querySelector<HTMLButtonElement>('.panel [aria-label="Close subagent panel"]')!.click())
    expect(host.querySelector('.native-subagent-page')).toBeNull()
  })

  it('says as of when it last saw the helper, when only the parent\'s transcript is there to read', async () => {
    await render(transcript(null))
    await openFromPill()
    expect(text('.panel .native-subagent-count')).toBe('1')
    expect(text('.panel .native-subagent-asof')).toMatch(/^as of /)
  })

  it('covers the chat where subagents are set to open in the main view, and moves from the panel to it', async () => {
    setSidePanelSettings({ openBotThreadsInSidePanel: true, openSubagentsInSidePanel: false })
    await render(transcript())
    await openFromPill()
    expect(host.querySelector('main .native-subagent-page')).not.toBeNull()
    expect(host.querySelector('.panel .native-subagent-page')).toBeNull()

    act(() => useNativeSubagentViewStore.getState().close())
    setSidePanelSettings({ openBotThreadsInSidePanel: true, openSubagentsInSidePanel: true })
    await openFromPill()
    await act(async () => host.querySelector<HTMLButtonElement>('.panel [aria-label="Open in main view"]')!.click())
    expect(host.querySelector('main .native-subagent-page')).not.toBeNull()
    expect(host.querySelector('.panel .native-subagent-page')).toBeNull()
  })
})

describe('text selected in the chat when a helper\'s page covers it', () => {
  it('offers no Read aloud or Reply over the page', async () => {
    const section = (overrides: Record<string, unknown>): unknown =>
      new Proxy(overrides, {
        get: (target, key) => {
          if (typeof key !== 'string') return undefined
          if (key in target) return target[key]
          if (key.startsWith('on')) return () => () => undefined
          return () => new Promise(() => undefined)
        }
      })
    const sections: Record<string, unknown> = { orchestrator: section({ isTurnActive: async () => false }), queue: section({ list: async () => [] }) }
    ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (!(key in target)) target[key] = section({})
        return target[key]
      }
    })
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const rect = { top: 10, bottom: 30, left: 10, right: 100, width: 90, height: 20, x: 10, y: 10, toJSON: () => ({}) } as DOMRect
    Range.prototype.getClientRects = function () { return [rect] as unknown as DOMRectList }
    Range.prototype.getBoundingClientRect = () => rect
    const now = new Date().toISOString()
    useAppStore.setState({
      profileId: 'prf_test', profileReady: true, workspaceReady: true, threadActivity: {},
      turnStates: { t1: { phase: 'completed', turnId: RUN } } as never,
      activeThreadId: 't1',
      threads: [{ id: 't1', name: 'Uploads', createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never,
      messages: transcript()
    })
    const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
    const { SelectionReplyButton } = await import('../../src/renderer/components/SelectionReplyButton')
    await act(async () => root.render(createElement(Fragment, null, createElement(OrchestratorChat), createElement(SelectionReplyButton))))
    const conversation = host.querySelector<HTMLElement>('.conversation')!
    conversation.getBoundingClientRect = () => ({ ...rect, top: 0, bottom: 500 })
    act(() => {
      const range = document.createRange()
      range.selectNodeContents(host.querySelector('#said')!)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(document.querySelector('.selection-actions')).not.toBeNull()

    // Its page covers the chat (no room for the panel) and takes focus. As in Chromium, and unlike jsdom, focusing it
    // leaves the selection under it as it was.
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement) {
      this.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })
    await act(async () => useNativeSubagentViewStore.getState().show({ threadId: 't1', toolCallId: 'h1' }))
    expect(host.querySelector('.native-subagent-page')).not.toBeNull()
    expect(window.getSelection()!.toString()).toBe('A finished reply.')
    expect(document.querySelector('.selection-actions')).toBeNull()
  })
})
