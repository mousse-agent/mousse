// @vitest-environment jsdom
/**
 * "Group by status" in the Threads list: the filter menu turns it on and off, and while it is on the threads at work
 * fold into a closed "Working" section under the others, coming back up once their work ends.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, Thread, ThreadActivitySnapshot } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/lib/threadActions', () => ({
  selectThread: vi.fn(async () => undefined),
  createAndSelectThread: vi.fn(async () => undefined),
  createAndSelectNoProjectThread: vi.fn(async () => undefined),
  createAndSelectProjectThread: vi.fn(async () => undefined)
}))
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useThreadFilterStore } = await import('../../src/renderer/stores/threadFilterStore')

const at = '2026-11-05T10:00:00.000Z'
const project: Project = { id: 'p1', name: 'Mousse', path: '/p/Mousse', createdAt: at, order: 0 }
const thread = (id: string, name: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name, createdAt: at, updatedAt: at, order: 0, startedAt: at, projectId: 'p1', ...over })

/** The questions waiting threads ask, as the bridge reports them; `supervised` ones the starting bot answers. */
let pendingQuestions: unknown[] = []
/** Who hears that a question was asked or settled on any thread (`onOpenQuestionsChanged`). */
const openQuestionListeners = new Set<(payload: { threadId?: string }) => void>()

function preload(): unknown {
  const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => undefined)
  const group = () => new Proxy({}, { get: (_target, key: string) => call(key) })
  return new Proxy({
    orchestrator: new Proxy({
      pendingQuestions: async () => pendingQuestions,
      onOpenQuestionsChanged: (listener: (payload: { threadId?: string }) => void) => {
        openQuestionListeners.add(listener)
        return () => openQuestionListeners.delete(listener)
      }
    }, { get: (target, key: string) => (target as Record<string, unknown>)[key] ?? call(key) }),
    git: new Proxy({ heads: async () => ({ threads: {}, projects: {} }) }, { get: (target, key: string) => (target as Record<string, unknown>)[key] ?? call(key) }) } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? group()
  })
}

const appKeys = ['projects', 'threads', 'threadActivity', 'threadFeedOrder', 'activeThreadId', 'threadsSidebarView', 'sidebarMode', 'threadFeedGroupByStatus', 'threadFeedWorkingOpen'] as const
const appInitial = useAppStore.getInitialState()
const appOriginal = Object.fromEntries(appKeys.map((key) => [key, appInitial[key]]))

let root: Root
let host: HTMLElement

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = preload()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  pendingQuestions = []
  openQuestionListeners.clear()
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState(appOriginal)
  useThreadFilterStore.setState(useThreadFilterStore.getInitialState(), true)
})

// Fix and Docs are free; Build works, Watch waits on background work, Review's subagent works, Ask needs the person.
const threads = [
  thread('fix', 'Fix'),
  thread('build', 'Build'),
  thread('docs', 'Docs'),
  thread('watch', 'Watch'),
  thread('review', 'Review'),
  thread('reviewer', 'Reviewer', { lineage: { parentThreadId: 'review', rootThreadId: 'review', relationship: 'subagent' } }),
  thread('ask', 'Ask')
]
const activity: ThreadActivitySnapshot = { fix: 'completed', build: 'processing', watch: 'waiting', reviewer: 'processing', ask: 'awaiting_input' }

async function show(options: { view?: 'projects' | 'threads'; byStatus?: boolean; activity?: ThreadActivitySnapshot } = {}) {
  useAppStore.setState({
    projects: [project],
    threads,
    threadActivity: options.activity ?? activity,
    // The list's own order, top first, as if dragged so.
    threadFeedOrder: threads.map((entry) => entry.id),
    activeThreadId: null,
    threadsSidebarView: options.view ?? 'threads',
    sidebarMode: 'projects',
    threadFeedGroupByStatus: options.byStatus ?? false,
    threadFeedWorkingOpen: false
  })
  act(() => root.render(createElement(ThreadsSidebar)))
  // Until the bridge says who a waiting thread waits on, it counts as at work (useSupervisedWaits).
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

const filterButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Filter threads"]')!
const groupItem = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) => item.textContent === 'Group by status')
const titles = (scope: Element | null) => [...(scope?.querySelectorAll('.threads-sidebar-card-title') ?? [])].map((title) => title.textContent)
const feedList = () => host.querySelector('.threads-sidebar-feed-list')
const working = () => host.querySelector<HTMLElement>('section.threads-sidebar-working')
const workingToggle = () => working()!.querySelector<HTMLButtonElement>('.threads-sidebar-heading-toggle')!

describe('Group by status', () => {
  it('is on by default', () => {
    expect(appInitial.threadFeedGroupByStatus).toBe(true)
  })

  it('is offered in the filter menu in the list, and turns on and off from there', async () => {
    await show()
    expect(working()).toBeNull()
    act(() => filterButton().click())
    expect(groupItem()?.getAttribute('aria-checked')).toBe('false')
    act(() => groupItem()!.click())
    expect(useAppStore.getState().threadFeedGroupByStatus).toBe(true)
    expect(working()).not.toBeNull()
    // The menu stays open, so it turns straight back off from there.
    expect(groupItem()?.getAttribute('aria-checked')).toBe('true')
    act(() => groupItem()!.click())
    expect(useAppStore.getState().threadFeedGroupByStatus).toBe(false)
    expect(working()).toBeNull()
  })

  it('is not offered in the Projects tree', async () => {
    await show({ view: 'projects' })
    act(() => filterButton().click())
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    expect(groupItem()).toBeUndefined()
  })

  it('keeps the free threads in the list and folds the working ones into a closed Working section under it', async () => {
    await show({ byStatus: true })
    expect(titles(feedList())).toEqual(['Fix', 'Docs'])
    // The one that needs the person stays in Needs me, at the top.
    expect(titles(host.querySelector('.threads-sidebar-needs-me'))).toEqual(['Ask'])
    expect(workingToggle().textContent).toBe('Working · 3')
    expect(workingToggle().getAttribute('aria-expanded')).toBe('false')
    expect(titles(working())).toEqual([])

    act(() => workingToggle().click())
    expect(workingToggle().getAttribute('aria-expanded')).toBe('true')
    expect(titles(working())).toEqual(['Build', 'Watch', 'Review'])
    expect(useAppStore.getState().threadFeedWorkingOpen).toBe(true)
  })

  it('rests a crowded open Working section as a faded peek, even while a thread in it is open, and dims it while the list is in use', async () => {
    await show({ byStatus: true })
    const sidebar = () => host.querySelector<HTMLElement>('[data-mousse="sidebar"]')!
    const sidebarFocus = () => sidebar().getAttribute('data-section-focus')
    const clipped = () => sidebar().hasAttribute('data-working-clipped')
    // Closed, the Working section takes no share to give.
    act(() => useAppStore.setState({ activeThreadId: 'build' }))
    expect(sidebarFocus()).toBeNull()
    expect(clipped()).toBe(false)
    // Open and showing every thread at rest, there is nothing to resize or fade.
    act(() => workingToggle().click())
    expect(sidebarFocus()).toBeNull()
    expect(clipped()).toBe(false)
    expect(sidebar().style.getPropertyValue('--working-rest')).not.toBe('')
    // Its rows run past what it shows at rest: it hides threads, so its foot fades. The open thread in Working does not
    // grow it (the peek scrolls to the thread instead); only the pointer or the keyboard does.
    const rowsHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('threads-sidebar-working-scroll') ? window.innerHeight : 0
    })
    try {
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(clipped()).toBe(true)
      expect(sidebarFocus()).toBeNull()
      // An open thread in the list keeps the list forward: Working stays a peek, dimmed.
      act(() => useAppStore.setState({ activeThreadId: 'fix' }))
      expect(sidebarFocus()).toBe('list')
      expect(clipped()).toBe(true)
    } finally {
      rowsHeight.mockRestore()
    }
  })

  it('moves a thread back up to its place in the list once its work ends', async () => {
    await show({ byStatus: true })
    act(() => useAppStore.setState({ threadActivity: { ...activity, build: 'completed' } }))
    expect(titles(feedList())).toEqual(['Fix', 'Build', 'Docs'])
    expect(workingToggle().textContent).toBe('Working · 2')
  })

  it('counts a subagent question its bot answers as work, so its parent folds into Working', async () => {
    pendingQuestions = [{ requestId: 'q1', threadId: 'reviewer', questions: [], supervised: true }]
    await show({ byStatus: true, activity: { ...activity, reviewer: 'awaiting_input' } })
    expect(titles(host.querySelector('.threads-sidebar-needs-me'))).toEqual(['Ask'])
    expect(titles(feedList())).toEqual(['Fix', 'Docs'])
    expect(workingToggle().textContent).toBe('Working · 3')
  })

  it('lists a thread whose agent asked without waiting in Needs me, out of Working, until the question is answered', async () => {
    // Build's agent asked and carries on: its activity stays working (the service keeps it so).
    pendingQuestions = [{ requestId: 'q1', threadId: 'build', questions: [], wait: false }]
    await show({ byStatus: true })
    const needsMe = () => host.querySelector('.threads-sidebar-needs-me')
    expect(titles(needsMe())).toEqual(expect.arrayContaining(['Build', 'Ask']))
    expect(workingToggle().textContent).toBe('Working · 2')
    // Its row says why it is there, as Needs me rows do.
    expect(needsMe()!.querySelector('button[data-thread-id="build"]')?.textContent).toContain('Input')

    // Answered: the service clears it, and the thread goes back to Working.
    pendingQuestions = []
    await act(async () => {
      for (const listener of openQuestionListeners) listener({ threadId: 'build' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(titles(needsMe())).toEqual(['Ask'])
    expect(workingToggle().textContent).toBe('Working · 3')
  })

  it('puts the open thread back in Working once its question asked without waiting is answered, while it still works', async () => {
    await show({ byStatus: true })
    act(() => useAppStore.setState({ activeThreadId: 'build' }))
    expect(workingToggle().textContent).toBe('Working · 3')
    const changed = () => act(async () => {
      for (const listener of openQuestionListeners) listener({ threadId: 'build' })
      await Promise.resolve()
      await Promise.resolve()
    })
    pendingQuestions = [{ requestId: 'q1', threadId: 'build', questions: [], wait: false }]
    await changed()
    expect(titles(host.querySelector('.threads-sidebar-needs-me'))).toContain('Build')
    expect(workingToggle().textContent).toBe('Working · 2')
    pendingQuestions = []
    await changed()
    expect(titles(feedList())).toEqual(['Fix', 'Docs'])
    expect(workingToggle().textContent).toBe('Working · 3')
  })

  it('tries a failed read of the open questions again, so the thread still reaches Needs me', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const orchestrator = (window as unknown as { mousse: { orchestrator: Record<string, unknown> } }).mousse.orchestrator
      let failing = true
      orchestrator.pendingQuestions = async () => {
        if (failing) throw new Error('read interrupted')
        return [{ requestId: 'q1', threadId: 'build', questions: [], wait: false }]
      }
      await show({ byStatus: true })
      expect(titles(host.querySelector('.threads-sidebar-needs-me'))).toEqual(['Ask'])
      failing = false
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(titles(host.querySelector('.threads-sidebar-needs-me'))).toContain('Build')
    } finally {
      vi.useRealTimers()
    }
  })

  it('lists a parent in Needs me while a subagent\'s question asked without waiting is open', async () => {
    pendingQuestions = [{ requestId: 'q1', threadId: 'reviewer', questions: [], wait: false }]
    await show({ byStatus: true })
    expect(titles(host.querySelector('.threads-sidebar-needs-me'))).toEqual(expect.arrayContaining(['Review', 'Ask']))
    expect(workingToggle().textContent).toBe('Working · 2')
  })

  it('keeps a thread being renamed where it is, with the typed name, when its work ends', async () => {
    await show({ byStatus: true })
    act(() => workingToggle().click())
    const buildRow = working()!.querySelector<HTMLElement>('button[data-thread-id="build"]')!
    act(() => { buildRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true })) })
    const input = () => working()?.querySelector<HTMLInputElement>('input')
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setValue.call(input()!, 'Build the installer')
      input()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => useAppStore.setState({ threadActivity: { ...activity, build: 'completed' } }))
    expect(input()?.value).toBe('Build the installer')
  })

  it('keeps the open thread in the list while it starts work, and folds it away once another thread is opened', async () => {
    await show({ byStatus: true })
    act(() => useAppStore.setState({ activeThreadId: 'fix' }))
    act(() => useAppStore.setState({ threadActivity: { ...activity, fix: 'processing' } }))
    expect(titles(feedList())).toEqual(['Fix', 'Docs'])
    expect(workingToggle().textContent).toBe('Working · 3')
    act(() => useAppStore.setState({ activeThreadId: 'docs' }))
    expect(titles(feedList())).toEqual(['Docs'])
    expect(workingToggle().textContent).toBe('Working · 4')
  })

  it('moves an open working thread out of Working when it asks for input while a filter hides Needs me', async () => {
    await show({ byStatus: true })
    // Open a thread that is already in Working, with a project filter active so Needs me is hidden.
    act(() => {
      useThreadFilterStore.setState({ projectId: 'p1' })
      useAppStore.setState({ activeThreadId: 'build' })
    })
    expect(workingToggle().textContent).toBe('Working · 3')
    act(() => useAppStore.setState({ threadActivity: { ...activity, build: 'awaiting_input' } }))
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(titles(feedList())).toContain('Build')
    expect(workingToggle().textContent).toBe('Working · 2')
  })

  it('moves an open archiveKept thread out of Working while a filter hides Needs me', async () => {
    const kept = thread('watch', 'Watch', { archiveKept: { at, blockers: [{ kind: 'command', label: 'npm test' }] } })
    await show({ byStatus: true })
    act(() => {
      useThreadFilterStore.setState({ projectId: 'p1' })
      useAppStore.setState({ activeThreadId: 'watch' })
    })
    expect(workingToggle().textContent).toBe('Working · 3')
    act(() => {
      useAppStore.setState({ threads: threads.map((entry) => (entry.id === 'watch' ? kept : entry)) })
    })
    expect(titles(feedList())).toContain('Watch')
    expect(workingToggle().textContent).toBe('Working · 2')
  })

  it('shows no Working section when nothing works, and lists every thread as before while it is off', async () => {
    await show({ byStatus: true, activity: { fix: 'completed' } })
    expect(working()).toBeNull()
    await show({ byStatus: false })
    expect(working()).toBeNull()
    expect(titles(feedList())).toEqual(['Fix', 'Build', 'Docs', 'Watch', 'Review'])
  })
})
