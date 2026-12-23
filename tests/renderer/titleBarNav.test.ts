// @vitest-environment jsdom
/**
 * The title bar's thread navigation: the window's thread history (back, forward, the mouse buttons and
 * the keys), the open thread's path with its overflow and sibling menus, and the setting that turns it
 * off and brings back the in-thread breadcrumb.
 */
import { act } from 'react'
import { type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))

import { confirmNavigation } from '../../src/renderer/services/navigationGuards'
import { EMPTY_THREAD_HISTORY, goToHistoryIndex, pushVisit, trackThreadHistory, useThreadHistoryStore, type ThreadHistory } from '../../src/renderer/lib/threadHistory'
import { setThreadPathInTitleBar } from '../../src/renderer/lib/threadPathSetting'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Project, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = '2026-11-12T10:00:00.000Z'
const thread = (id: string, name: string, extra: Partial<Thread> = {}): Thread => ({ id, name, createdAt: at, updatedAt: at, order: 0, startedAt: at, ...extra })
const subagentOf = (parentThreadId: string, rootThreadId: string): Thread['lineage'] => ({ parentThreadId, rootThreadId, relationship: 'subagent' })
const project = (id: string, name: string): Project => ({ id, name, path: `/work/${name}`, createdAt: at } as Project)

const projects = [project('p1', 'acme-web'), project('p2', 'payments-api')]
const threads: Thread[] = [
  thread('t1', 'Fix flaky checkout test', { projectId: 'p1', updatedAt: '2026-11-12T12:00:00.000Z' }),
  thread('t2', 'Refactor router to nested routes', { projectId: 'p1', updatedAt: '2026-11-12T11:00:00.000Z' }),
  thread('t3', 'Add dark mode toggle', { projectId: 'p1', updatedAt: '2026-11-12T09:00:00.000Z' }),
  thread('t4', 'Upgrade Stripe SDK', { projectId: 'p2' }),
  thread('archived', 'Old idea', { projectId: 'p1', archivedAt: at }),
  thread('draft', 'New Thread', { projectId: 'p1', startedAt: undefined }),
  thread('s1', 'Audit cart tests', { projectId: 'p1', lineage: subagentOf('t1', 't1') }),
  thread('s1b', 'Audit router tests', { projectId: 'p1', lineage: subagentOf('t1', 't1') }),
  thread('s2', 'Check float asserts', { projectId: 'p1', lineage: subagentOf('s1', 't1') }),
  thread('s3', 'Compare rounding modes in totals', { projectId: 'p1', lineage: subagentOf('s2', 't1') }),
  thread('s4', 'Verify line 19 tolerance', { projectId: 'p1', lineage: subagentOf('s3', 't1') }),
  thread('loose', 'Explain git rebase')
]

type Patch = Partial<ReturnType<typeof useAppStore.getState>>
const initial = useAppStore.getInitialState()
const keys = ['threads', 'projects', 'activeThreadId', 'profileId', 'sidebarMode', 'settingsOpen', 'scheduledOpen', 'usageOpen', 'threadsSidebarOpen', 'threadsSidebarView', 'composerWorkspaceDrafts'] as const
const original = Object.fromEntries(keys.map((key) => [key, initial[key]])) as Patch
/** Server rendering reads the store's initial state, so patch both it and the live state. */
function setStore(patch: Patch) {
  useAppStore.setState(patch)
  Object.assign(initial, patch)
}

let root: Root | null = null
let host: HTMLElement | null = null

beforeEach(() => {
  // Like the main process, a select sends the thread's view, which shows a thread the window had no transcript for.
  const select = vi.fn(async (threadId: string) => useAppStore.getState().applyThreadView({ threadId, messages: [], agents: [], tasks: [] }))
  ;(window as unknown as { mousse: unknown }).mousse = { threads: { select }, platform: 'darwin' }
  setStore({ threads, projects, activeThreadId: null, sidebarMode: 'projects', settingsOpen: false, scheduledOpen: false, usageOpen: false, threadsSidebarOpen: true, threadsSidebarView: 'projects' })
  useThreadHistoryStore.setState(EMPTY_THREAD_HISTORY)
  vi.mocked(confirmNavigation).mockResolvedValue(true)
})
afterEach(() => {
  if (root) act(() => root!.unmount())
  host?.remove()
  root = null
  host = null
  document.body.innerHTML = ''
  setStore(original)
  setThreadPathInTitleBar(true)
})

describe('the thread history', () => {
  const visits = (...ids: string[]): ThreadHistory => ids.reduce((history, id) => pushVisit(history, id), EMPTY_THREAD_HISTORY)
  const all = () => true

  it('stays put when the switch is refused to keep unsaved changes', async () => {
    const stop = trackThreadHistory()
    try {
      useAppStore.setState({ activeThreadId: 't1' })
      useAppStore.setState({ activeThreadId: 't2' })
      vi.mocked(confirmNavigation).mockResolvedValue(false)
      await goToHistoryIndex(0)
      expect(useAppStore.getState().activeThreadId).toBe('t2')
      expect(useThreadHistoryStore.getState().index).toBe(1)
    } finally {
      stop()
    }
  })
})
