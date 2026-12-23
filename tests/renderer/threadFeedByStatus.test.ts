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

async function show(options: { view?: 'projects' | 'threads'; byStatus?: boolean; activity?: ThreadActivitySnapshot; threads?: Thread[]; workingOpen?: boolean } = {}) {
  const shown = options.threads ?? threads
  useAppStore.setState({
    projects: [project],
    threads: shown,
    threadActivity: options.activity ?? activity,
    // The list's own order, top first, as if dragged so.
    threadFeedOrder: shown.map((entry) => entry.id),
    activeThreadId: null,
    threadsSidebarView: options.view ?? 'threads',
    sidebarMode: 'projects',
    threadFeedGroupByStatus: options.byStatus ?? false,
    threadFeedWorkingOpen: options.workingOpen ?? false
  })
  act(() => root.render(createElement(ThreadsSidebar)))
  // Until the bridge says who a waiting thread waits on, it counts as at work (useSupervisedWaits).
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

const working = () => host.querySelector<HTMLElement>('section.threads-sidebar-working')
const workingToggle = () => working()!.querySelector<HTMLButtonElement>('.threads-sidebar-heading-toggle')!
const listed = () => [...host.querySelectorAll<HTMLElement>('.threads-sidebar-feed-list [data-thread-id]')].map((row) => row.dataset.threadId)
const inWorking = () => [...(working()?.querySelectorAll<HTMLElement>('[data-thread-id]') ?? [])].map((row) => row.dataset.threadId)

describe('Group by status', () => {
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

  it('moves the open thread up once its work ends, without another thread being opened', async () => {
    await show({ byStatus: true, workingOpen: true })
    act(() => useAppStore.setState({ activeThreadId: 'build' }))
    act(() => useAppStore.setState({ threadActivity: { ...activity, build: 'completed' } }))
    expect(inWorking()).not.toContain('build')
    expect(listed()).toContain('build')
  })

  it('keeps the open thread in the list when it starts working', async () => {
    await show({ byStatus: true, workingOpen: true })
    act(() => useAppStore.setState({ activeThreadId: 'fix' }))
    act(() => useAppStore.setState({ threadActivity: { ...activity, fix: 'processing' } }))
    expect(listed()).toContain('fix')
    expect(inWorking()).not.toContain('fix')
  })
})

describe('Pinned threads in the Threads list', () => {
  it.each([false, true])('lead the list once, at work or not, with Group by status %s', async (byStatus) => {
    // Build works and Watch waits on background work: both pinned, but last in the dragged order.
    const pinned = new Set(['build', 'watch'])
    const order = [...threads.filter((entry) => !pinned.has(entry.id)), ...threads.filter((entry) => pinned.has(entry.id))]
    await show({ byStatus, workingOpen: true, threads: order.map((entry) => (pinned.has(entry.id) ? { ...entry, pinnedAt: at } : entry)) })

    expect(listed().slice(0, 2)).toEqual(['build', 'watch'])
    expect(listed().filter((id) => pinned.has(id!))).toHaveLength(2)
    expect(inWorking().filter((id) => pinned.has(id!))).toEqual([])
    // Unpinned work still folds into Working while Group by status is on.
    expect(inWorking().includes('review')).toBe(byStatus)
  })

  it('keeps a row being renamed, and the name typed so far, in Working when it is pinned from elsewhere', async () => {
    await show({ byStatus: true, workingOpen: true })
    act(() => { working()!.querySelector('[data-thread-id="build"] .threads-sidebar-card-title')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    const input = () => host.querySelector<HTMLInputElement>('.threads-sidebar-rename-input')
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input()!, 'Build the nightly')
      input()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => useAppStore.setState({ threads: useAppStore.getState().threads.map((entry) => (entry.id === 'build' ? { ...entry, pinnedAt: at } : entry)) }))
    expect(inWorking()).toContain('build')
    expect(input()?.value).toBe('Build the nightly')
    // Once the rename ends, the pinned thread goes up to the top.
    act(() => { input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(listed()[0]).toBe('build')
    expect(inWorking()).not.toContain('build')
  })

  it('moves the open thread up as soon as it is pinned, though it is at work', async () => {
    await show({ byStatus: true, workingOpen: true })
    act(() => useAppStore.setState({ activeThreadId: 'build' }))
    expect(inWorking()).toContain('build')
    act(() => useAppStore.setState({ threads: useAppStore.getState().threads.map((entry) => (entry.id === 'build' ? { ...entry, pinnedAt: at } : entry)) }))
    expect(listed()[0]).toBe('build')
  })
})
