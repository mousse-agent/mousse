// @vitest-environment jsdom
/**
 * A Claude Code workflow in its thread, as a person sees it: the card at its call in the transcript, its line in the
 * background-work pill above the composer, and its node in Nest with its agents, one of which opens its log. The
 * surfaces are mounted together over one transcript, as the window draws them; only the bridge is stubbed.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatStatusFromTurn, mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { BackgroundWorkRow } from '../../src/renderer/components/BackgroundWorkRow'
import { NativeSubagentPage } from '../../src/renderer/components/NativeSubagentPage'
import { LineageSection } from '../../src/renderer/components/sideCard/LineageSection'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useNativeSubagentViewStore } from '../../src/renderer/stores/nativeSubagentViewStore'
import { useAgentWorkflowViewStore } from '../../src/renderer/stores/agentWorkflowViewStore'
import { BACKGROUND_SUMMARY, type AgentActivityItem } from '../../src/shared/agentActivity'
import type { AgentWorkflowProgress } from '../../src/shared/agentWorkflow'
import type { ThreadBackgroundWork } from '../../src/shared/backgroundWork'
import type { ChatMessage } from '../../src/shared/types'
import { workflowAgentLog } from '../../src/mms/harness/vendors/claude/workflowAgentLog'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.parse('2026-12-16T10:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const RUN = 'run:thread:t1:ordinal:1'
const DIR = '/home/u/.claude/projects/-p/s/subagents/workflows/wf_demo-1'

const running: AgentWorkflowProgress = {
  rev: 3,
  state: 'running',
  agents: [
    { id: 'a1', label: 'chat-store', phase: 'Audit', state: 'done', startedAt: at(1), endedAt: at(8) },
    { id: 'a2', label: 'thread-feed', phase: 'Audit', state: 'failed', startedAt: at(1), endedAt: at(9) },
    { id: 'a3', label: 'relay-pairing', phase: 'Audit', state: 'running', startedAt: at(2) },
    { id: 'a4', label: 'net-engine', phase: 'Audit', state: 'running', startedAt: at(3) }
  ]
}

const workflowRow = (progress: AgentWorkflowProgress): ChatMessage =>
  ({
    id: 'wf1',
    role: 'system',
    kind: 'mcp_tool_call',
    content: '',
    timestamp: at(0),
    turnId: RUN,
    toolCall: { title: 'Workflow', summary: 'Workflow', details: [], status: 'complete', toolName: 'Workflow' },
    activity: {
      id: 'wf1', callId: 'toolu_wf1', toolName: 'Workflow', runId: RUN, startedAt: at(0),
      kind: 'agent_workflow', name: 'purge-low-signal-tests', phases: ['Audit', 'Verify'], workflowRunId: 'wf_demo-1', nativeId: 'wtask', dir: DIR,
      ...(progress.state === 'running' ? { status: 'done', summary: BACKGROUND_SUMMARY, endedAt: at(0) } : { status: 'done', summary: 'Finished', endedAt: at(60) }),
      progress
    } as AgentActivityItem
  }) as ChatMessage

const transcript = (progress: AgentWorkflowProgress): ChatMessage[] => [
  { id: 'u1', role: 'user', content: 'Purge the low-signal tests', timestamp: at(0), turnId: RUN } as ChatMessage,
  workflowRow(progress)
]

const work: ThreadBackgroundWork = {
  threadId: 't1',
  items: [],
  providerWork: true,
  providerTasks: [{ id: 'wtask', kind: 'other', description: 'Sort every test into keep or delete', stoppable: true }]
}

const AGENT_LOG = [
  JSON.stringify({ type: 'user', timestamp: at(2), message: { role: 'user', content: '[Workflow harness — computed task] Frame.\n  Audit tests/relay.' } }),
  JSON.stringify({ type: 'assistant', timestamp: at(3), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_r1', name: 'Read', input: { file_path: '/p/tests/relay.test.ts' } }] } })
].join('\n')

describe('a running Claude Code workflow in its thread', () => {
  let host: HTMLDivElement
  let root: Root
  const agentLog = vi.fn(async (_dir: string, agentId: string) => workflowAgentLog(AGENT_LOG, `wfagent-${agentId}`))
  const stopBackground = vi.fn(async () => true)

  beforeEach(() => {
    agentLog.mockClear()
    stopBackground.mockClear()
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(window as unknown as { mousse: unknown }).mousse = {
      orchestrator: { getMessages: async () => [], abort: async () => true },
      subagents: { list: async () => [], onUpdated: () => () => undefined },
      threads: { get: async () => null, stopBackground },
      agentWorkflows: { agentLog }
    }
    useAppStore.setState({ activeThreadId: 't1', messages: transcript(running), threadActivity: { t1: 'waiting' } })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useAppStore.setState(useAppStore.getInitialState())
    useNativeSubagentViewStore.setState({ open: null })
    useAgentWorkflowViewStore.setState({ reveal: null })
  })

  const render = async (messages: ChatMessage[], background: ThreadBackgroundWork | undefined = work) => {
    useAppStore.setState({ messages })
    const ui = mousseToUIMessages(messages)
    await act(async () => {
      root.render(createElement(Fragment, null,
        createElement('main', null,
          createElement(MessageList, { messages: ui, status: chatStatusFromTurn({ phase: 'completed', turnId: RUN }) }),
          createElement(NativeSubagentPage, { threadId: 't1' })),
        createElement('footer', null, createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work: background, onStopAll: () => undefined })),
        createElement('aside', null, createElement(LineageSection, { threadId: 't1', projectId: null }))))
    })
  }
  const text = (selector: string) => host.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  const buttonIn = (where: string, label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>(`${where} button`)].find((button) => button.textContent?.includes(label) || button.getAttribute('aria-label')?.includes(label))

  it('shows the live card at its call, the pill line with its phases, and Nest with its agents', async () => {
    await render(transcript(running))

    // The card at the call: its phases in order and its counts.
    const card = text('main .awf-card')
    expect(card).toContain('Workflow')
    expect(card).toContain('Purge low signal tests')
    expect([...host.querySelectorAll('main .awf-phase')].map((phase) => [phase.textContent, phase.getAttribute('data-state')])).toEqual([['Audit 2/4', 'active'], ['Verify', 'waiting']])
    expect(text('main .awf-counts-text')).toBe('2 running · 1 done · 1 failed')

    // The pill: one line for the run, standing for the provider's task (no separate "command" line).
    const bar = host.querySelector<HTMLButtonElement>('footer .bgi-bar')!
    expect(bar.getAttribute('aria-label')).toContain('Waiting on 1 workflow')
    expect([text('footer .bgi-shown-title'), text('footer .bgi-shown-note')]).toEqual(['Workflow', 'Audit · 2 running · 1 done · 1 failed'])
    await act(async () => bar.click())
    expect(text('footer .bgi-count')).toBe('1 running')
    expect([...host.querySelectorAll('footer .bgi-phase')].map((phase) => phase.textContent)).toEqual(['Audit2 running · 1 done · 1 failed', 'VerifyWaiting'])
    expect(host.querySelectorAll('footer .bgi-line')).toHaveLength(1)
    // Its Stop stops the provider's task for the run alone.
    await act(async () => buttonIn('footer', 'Stop Workflow')!.click())
    expect(stopBackground).toHaveBeenCalledWith('t1', 'provider:wtask')

    // Nest: the run as one node, its running agents under it, the finished ones folded with the failed one marked.
    expect(text('aside .side-card-section-title, aside h3')).toContain('Nest · 2 running')
    const node = buttonIn('aside', 'Purge low signal tests')!
    expect(node.getAttribute('aria-expanded')).toBe('true')
    expect(node.textContent).toContain('Workflow · Audit · 1 done')
    const agents = () => [...host.querySelectorAll<HTMLButtonElement>('aside .awf-agents button.lineage-row')].map((button) => button.querySelector('.lineage-name')?.textContent)
    expect(agents()).toEqual(['relay-pairing', 'net-engine', '2 finished · 1 failed'])
    await act(async () => buttonIn('aside', '2 finished')!.click())
    expect(agents()).toEqual(['relay-pairing', 'net-engine', '2 finished · 1 failed', 'thread-feed', 'chat-store'])
    expect(buttonIn('aside', 'thread-feed')!.querySelector('.lineage-status')?.textContent).toBe('Failed')
  })

  it('opens a running agent\'s log from Nest, with its task and its calls, and goes back', async () => {
    await render(transcript(running))
    await act(async () => buttonIn('aside', 'relay-pairing')!.click())
    await vi.waitFor(() => expect(agentLog).toHaveBeenCalledWith(DIR, 'a3'))
    await vi.waitFor(() => expect(host.querySelector('.native-subagent-page')?.textContent).toContain('Audit tests/relay.'))
    const page = text('.native-subagent-page')
    expect(page).toContain('relay-pairing')
    expect(page).toContain('Audit · Purge low signal tests')
    expect(page).toContain('Workflow agent · only its workflow can direct it')
    expect(host.querySelectorAll('.native-subagent-calls > *')).toHaveLength(1)
    await act(async () => buttonIn('.native-subagent-page', 'Back')?.click() ?? useNativeSubagentViewStore.getState().close())
    expect(host.querySelector('.native-subagent-page')).toBeNull()
  })

  it('turns the card into one quiet line once the run is over, drops its pill line and folds its node', async () => {
    const ended: AgentWorkflowProgress = {
      rev: 9,
      state: 'done',
      endedAt: at(60),
      agents: running.agents.map((agent) => (agent.state === 'running' ? { ...agent, state: 'done', endedAt: at(50) } : agent))
    }
    // Claude Code's roster no longer lists the run's task.
    await render(transcript(ended), { threadId: 't1', items: [], providerWork: false })
    expect(host.querySelector('main .awf-body')).toBeNull()
    const summary = host.querySelector<HTMLButtonElement>('main button.awf-summary')!
    expect(summary.textContent).toContain('Ran workflow')
    expect(summary.textContent).toContain('4 agents · 1 failed')
    expect(summary.textContent).toContain('1m 00s')
    expect(host.querySelector('footer .bgi-line, footer .bgi-bar')).toBeNull()
    const node = buttonIn('aside', 'Purge low signal tests')!
    expect(node.getAttribute('aria-expanded')).toBe('false')
    expect(node.textContent).toContain('Done')
    // The card shows the run in Nest: the node opens.
    await act(async () => summary.click())
    expect(node.getAttribute('aria-expanded')).toBe('true')
  })
})
