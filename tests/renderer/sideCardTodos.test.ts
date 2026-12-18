// @vitest-environment jsdom
/**
 * The thread side card's To-dos: the list the thread's runtime keeps (Claude's TodoWrite, Codex's plan), the latest one
 * set, updated as the turn rewrites it, and absent while the thread has none. It starts collapsed to how far it is.
 *
 * Which messages set the list:
 * | message                                   | sets the list |
 * | Claude TodoWrite (kind todo)              | yes           |
 * | Codex plan update with steps              | yes           |
 * | Codex/Claude plan with text only          | no            |
 * | a subagent's TodoWrite (parentId)         | no            |
 * | a failed TodoWrite                        | no            |
 * | TodoWrite with an empty list (cleared)    | yes, to none  |
 *
 * Claude Code turns TodoWrite off by default and keeps its list with TaskCreate and TaskUpdate instead; the tasks an
 * agent keeps with Mousse's task_create follow the runtime's list.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentActivityItem } from '../../src/shared/agentActivity'
import type { Agent, ChatMessage, Task } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The card's other sections read git, devices and quick actions; only To-dos is under test.
vi.mock('../../src/renderer/components/sideCard/DeviceSection', () => ({ DeviceSection: () => null }))
vi.mock('../../src/renderer/components/sideCard/GitSection', () => ({ GitSection: () => null }))
vi.mock('../../src/renderer/components/sideCard/ActionsSection', () => ({ ActionsSection: () => null }))
vi.mock('../../src/renderer/components/sideCard/LineageSection', () => ({ LineageSection: () => null }))
vi.mock('../../src/renderer/components/sideCard/StartedThreadsSection', () => ({ StartedThreadsSection: () => null }))

const { SideCardSections } = await import('../../src/renderer/components/sideCard/ThreadSideCard')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { latestTodoMessage, threadTodoEntries, todoEntriesOf, todoStatus } = await import('../../src/renderer/lib/todoList')

const AT = '2026-11-19T09:00:00.000Z'
let n = 0
function activityMessage(activity: Partial<AgentActivityItem> & Pick<AgentActivityItem, 'kind'>): ChatMessage {
  const id = `m${++n}`
  return {
    id, role: 'assistant', content: '', timestamp: AT,
    activity: { id, callId: id, toolName: 'TodoWrite', status: 'done', startedAt: AT, ...activity } as AgentActivityItem
  } as ChatMessage
}
const todo = (items: Array<[string, 'pending' | 'in_progress' | 'completed']>, extra: Partial<AgentActivityItem> = {}) =>
  activityMessage({ kind: 'todo', items: items.map(([content, status]) => ({ content, status })), ...extra } as AgentActivityItem)

const claudeCall = (toolName: string, input: Record<string, unknown>, output?: string) =>
  activityMessage({ kind: 'generic', toolName, input, ...(output ? { output } : {}) } as AgentActivityItem)
const keptTask = (id: string, description: string, status: Task['status'], progressMessage?: string): Task =>
  ({ id, description, status, createdAt: AT, ...(progressMessage ? { progressMessage } : {}) }) as Task

let root: Root
let host: HTMLElement
const appInitial = useAppStore.getInitialState()

const section = () => [...host.querySelectorAll('.side-card-section')].find((item) => item.textContent?.startsWith('To-dos'))
const rows = () => [...(section()?.querySelectorAll('li') ?? [])].map((row) => `${row.querySelector('svg')?.getAttribute('aria-label')}: ${row.textContent}`)
async function show(messages: ChatMessage[]) {
  await act(async () => useAppStore.setState({ messages }))
}
const toggle = () => section()!.querySelector<HTMLButtonElement>('.side-card-section-toggle')!

beforeEach(async () => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(createElement(SideCardSections, { threadId: 't1', projectId: null })))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState({ messages: appInitial.messages, tasks: appInitial.tasks, agents: appInitial.agents, activeThreadId: appInitial.activeThreadId, sideCardCollapsed: appInitial.sideCardCollapsed })
})

describe('the side card To-dos', () => {
  it('follows Claude Code’s TaskCreate and TaskUpdate', async () => {
    await show([
      claudeCall('TaskCreate', { subject: 'Read the form' }, 'Task #1 created successfully: Read the form'),
      claudeCall('TaskCreate', { subject: 'Fix the bug' }, 'Task #2 created successfully: Fix the bug'),
      claudeCall('TaskCreate', { subject: 'Drop me' }, 'Task #3 created successfully: Drop me'),
      claudeCall('TaskUpdate', { taskId: '1', status: 'completed' }),
      claudeCall('TaskUpdate', { taskId: '2', status: 'in_progress', subject: 'Fix the login bug' }),
      claudeCall('TaskUpdate', { taskId: '3', status: 'deleted' }),
      // Still running: its id is not known yet, so it shows as to do.
      claudeCall('TaskCreate', { subject: 'Run the tests' })
    ])
    await act(async () => toggle().click())
    expect(rows()).toEqual(['Done: Read the form', 'In progress: Fix the login bug', 'To do: Run the tests'])
  })
})

// A thread of another computer whose list is too large for its stream sends only that it changed (#3092).
describe('tasks that arrive as something other than a list', () => {
  const note = { omitted: true, threadId: 't1' } as unknown
  it.each([
    ['a thread view', () => useAppStore.getState().applyThreadView({ threadId: 't1', messages: [], tasks: note as Task[], agents: note as Agent[] })],
    ['a task update', () => useAppStore.getState().setTasks(note as Task[])]
  ])('%s keeps the tasks shown, and the card still shows them', async (_label, apply) => {
    await act(async () => useAppStore.setState({ activeThreadId: 't1', tasks: [keptTask('a', 'Ship the fix', 'in_progress')] }))
    await act(async () => apply())
    expect(Array.isArray(useAppStore.getState().agents)).toBe(true)
    await act(async () => toggle().click())
    expect(rows()).toEqual(['In progress: Ship the fix'])
  })

  it('are read as no tasks, and the runtime’s list still shows', () => {
    expect(threadTodoEntries([todo([['Plan it', 'completed']])], note as Task[]).map((entry) => entry.text)).toEqual(['Plan it'])
  })
})
