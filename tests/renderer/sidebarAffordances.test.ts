// @vitest-environment jsdom
/**
 * Starting work from the sidebar: each project's "New thread" is always there, the tabs never change width, both
 * tabs end with the same "Archived" footer, the open thread's row is always shown, unsent drafts are marked, and the
 * Projects tab is a tree the keyboard can walk.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const actions = vi.hoisted(() => ({
  selectThread: vi.fn(async () => undefined),
  createAndSelectThread: vi.fn(async () => undefined),
  createAndSelectNoProjectThread: vi.fn(async () => undefined),
  createAndSelectProjectThread: vi.fn(async () => undefined),
}))
vi.mock('../../src/renderer/lib/threadActions', () => actions)
// Neighbours that read the daemon. The pull request dialog leaves a mark to find.
vi.mock('../../src/renderer/components/StartFromPullRequestDialog', async () => {
  const { createElement: h } = await import('react')
  return { StartFromPullRequestDialog: ({ projectName }: { projectName: string }) => h('div', { 'data-testid': 'pr-dialog' }, projectName) }
})
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useThreadFilterStore } = await import('../../src/renderer/stores/threadFilterStore')
const { useSidebarOpenStore } = await import('../../src/renderer/lib/sidebarOpen')
const { useSidebarShowMoreStore } = await import('../../src/renderer/lib/sidebarShowMore')
const { showProjectInSidebar } = await import('../../src/renderer/lib/sidebarReveal')
const { showBotThreads } = await import('../../src/renderer/lib/showBotThreads')
const { hasMoreBelow, revealDelta } = await import('../../src/renderer/lib/sidebarScroll')
const { startRenderCounts, stopRenderCounts } = await import('../../src/renderer/chat/components/agent-elements/render-counts')
const { ARCHIVED_FIRST_ROWS } = await import('../../src/renderer/components/sidebar/ArchivedList')

const at = '2026-11-05T10:00:00.000Z'
const project = (id: string, name: string): Project => ({ id, name, path: `/p/${name}`, createdAt: at, order: 0 })
const thread = (id: string, name: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name, createdAt: at, updatedAt: at, order: 0, startedAt: at, projectId: 'p1', ...over })

const threadsApi = {
  delete: vi.fn(async () => undefined),
  restore: vi.fn(async () => undefined),
  create: vi.fn(async () => thread('draft', 'New thread', { startedAt: undefined, projectId: undefined })),
  select: vi.fn(async () => undefined)
}
const projectsApi = {
  open: vi.fn(async () => null),
  remove: vi.fn(async () => undefined)
}

function preload(): unknown {
  const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => undefined)
  const group = (known: Record<string, unknown> = {}) => new Proxy(known, { get: (target, key: string) => target[key] ?? call(key) })
  return new Proxy({
    threads: group(threadsApi), projects: group(projectsApi), git: group({ heads: async () => ({ threads: {}, projects: {} }) })
  } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? group()
  })
}

const appKeys = ['projects', 'threads', 'threadActivity', 'activeThreadId', 'threadsSidebarView', 'lastThreadListView', 'threadsSidebarOpen', 'sidebarMode', 'composerDrafts', 'composerWorkspaceDrafts'] as const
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
  useSidebarOpenStore.setState({ groups: new Set(), archived: false })
  act(() => root.unmount())
  host.remove()
  act(() => dismissToast())
  document.body.innerHTML = ''
  useAppStore.setState(appOriginal)
  Object.assign(appInitial, appOriginal)
  useThreadFilterStore.setState(useThreadFilterStore.getInitialState(), true)
  // Show more outlives a sidebar mount; one test's expanded project must not open the next test's.
  useSidebarShowMoreStore.setState({ groups: new Set() })
  vi.clearAllMocks()
})

function show(threads: Thread[], options: { view?: 'projects' | 'threads'; projects?: Project[]; active?: string | null } = {}) {
  useAppStore.setState({
    projects: options.projects ?? [project('p1', 'Mousse')],
    threads,
    threadActivity: {},
    activeThreadId: options.active ?? null,
    threadsSidebarView: options.view ?? 'projects',
    sidebarMode: 'projects'
  })
  act(() => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost))))
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const click = (target: Element) => act(() => { (target as HTMLElement).click() })
const key = (target: Element, init: KeyboardEventInit) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
const row = (id: string) => host.querySelector<HTMLButtonElement>(`button[data-thread-id="${id}"]`)!
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!

describe('the footer', () => {
  // Visible-row windowing, scrolling, kept focus and the last row's menu need layout: archived-list-electron.test.ts.
  it('builds no archived card while Archived is closed, and Delete all archived still acts on the whole list', async () => {
    const archived = Array.from({ length: 300 }, (_, index) => thread(`old-${index}`, `Old ${index}`, { archivedAt: at }))
    const counts = startRenderCounts()
    try {
      show([thread('a', 'Fix tests'), ...archived])
      // Another sidebar update while closed builds none either.
      act(() => useAppStore.setState({ threadActivity: {} }))
      expect(Object.keys(counts).filter((name) => name.startsWith('SidebarRow:old-'))).toEqual([])
      expect(host.querySelectorAll('.threads-sidebar-archived-list [data-thread-id]')).toHaveLength(0)
      expect(host.querySelector('.threads-sidebar-archived-count')?.textContent).toBe('300')
      // The menu of a mounted row still acts on all 300 archived threads, not only the visible slice.
      click(host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!)
      click(byLabel('More actions for Old 0')!)
      click(menuItem('Delete all archived…'))
      await flush()
      expect(document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent).toContain('Delete 300 archived threads?')
    } finally {
      stopRenderCounts()
    }
  })
})

describe('row marks', () => {
  // A title cut off by an ellipsis, on each kind of row: one that opens the hover card (which shows the whole title)
  // gets no tooltip of its own, which would cover the rows below; an unsent chat opens no card and keeps one.
  it('gives a cut-off title no tooltip where the hover card shows it whole, and keeps it in the row\'s name', async () => {
    vi.useFakeTimers()
    const width = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(300)
    const visible = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(120)
    try {
      const long = 'A very long thread title that does not fit'
      const hover = (target: Element) => act(() => {
        target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
        target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      })
      const card = () => document.querySelector('.threads-sidebar-hover-card-title')

      // A Projects tree row.
      show([thread('a', long), thread('n', 'New thread', { startedAt: undefined })], { active: 'a' })
      const treeTitle = row('a').querySelector('.threads-sidebar-thread-name')!
      hover(treeTitle)
      expect(treeTitle.hasAttribute('title')).toBe(false)
      expect(row('a').hasAttribute('aria-label')).toBe(false)
      expect(row('a').textContent).toContain(long)
      // Resting on the title opens the card; nothing on the title closes it.
      await act(async () => { await vi.advanceTimersByTimeAsync(600) })
      expect(card()?.textContent).toBe(long)
      act(() => { row('a').dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' })) })

      // An unsent chat, titled by its draft: no card, so its title keeps the tooltip.
      const draft = 'Why does the refund fail when the card expired last month?'
      act(() => useAppStore.setState({ composerDrafts: { n: draft } }))
      const draftTitle = host.querySelector('[role="tree"] button[data-thread-id="n"] .threads-sidebar-thread-name')!
      hover(draftTitle)
      expect(draftTitle.getAttribute('title')).toBe(draft)

      // A Threads tab card.
      act(() => useAppStore.setState({ composerDrafts: {} }))
      show([thread('a', long)], { view: 'threads', active: 'a' })
      const cardRow = host.querySelector<HTMLButtonElement>('button.threads-sidebar-card[data-thread-id="a"]')!
      const cardTitle = cardRow.querySelector('.threads-sidebar-card-title')!
      hover(cardTitle)
      expect(cardTitle.hasAttribute('title')).toBe(false)
      expect(cardRow.textContent).toContain(long)
    } finally {
      width.mockRestore()
      visible.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('the Projects tree', () => {
  const projects = [project('p1', 'Mousse'), project('p2', 'Notes')]

  it('opens a thread with Enter; Delete does nothing to a thread in use, which is archived first', async () => {
    show([thread('a', 'Fix tests')], { active: 'a' })
    row('a').focus()
    click(row('a'))
    expect(actions.selectThread).toHaveBeenCalledWith('a')
    key(row('a'), { key: 'Delete' })
    await flush()
    expect(threadsApi.delete).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.querySelector('.ui-toast [data-action="undo"]')).toBeNull()
  })

  it('asks before deleting an archived thread on Delete, and deletes it for good only on confirm', async () => {
    show([thread('a', 'Fix tests'), thread('c', 'Old', { archivedAt: at })])
    click(host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!)
    row('c').focus()
    key(row('c'), { key: 'Delete' })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain('Delete “Old”?')
    expect(threadsApi.delete).not.toHaveBeenCalled()
    click(dialog.querySelector('[data-testid="archived-delete-confirm"]')!)
    await flush()
    expect(threadsApi.delete).toHaveBeenCalledWith('c')
    expect(document.querySelector('.ui-toast [data-action="undo"]')).toBeNull()
  })

  it('leaves an unticked project\'s threads out of Archived too, and lists them again in the Threads cards', () => {
    const threads = [thread('kept', 'Fix tests', { archivedAt: at }), thread('unticked', 'Shopping list', { projectId: 'p2', archivedAt: at }), thread('loose', 'Loose', { projectId: undefined, archivedAt: at })]
    show(threads, { projects })
    act(() => useThreadFilterStore.getState().setProjectHidden('p2', true))
    const toggle = host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!
    if (toggle.getAttribute('aria-expanded') !== 'true') click(toggle)
    expect(row('kept')).not.toBeNull()
    expect(row('loose')).not.toBeNull()
    expect(row('unticked')).toBeNull()
    show(threads, { projects, view: 'threads' })
    expect(row('unticked')).not.toBeNull()
  })

  it.each([
    ['showing a project in the sidebar', 'threads', () => showProjectInSidebar('p1'), 'projects'],
    ["a bot's See all", 'projects', () => showBotThreads('bot-1'), 'threads']
  ] as const)('keeps the picked list view after %s, through later updates and a trip to Chats', (_, picked, reveal, revealed) => {
    show([thread('a', 'Fix tests')])
    act(() => useAppStore.getState().setThreadsSidebarView(picked))
    act(() => useAppStore.getState().setThreadsSidebarOpen(false))
    act(() => reveal())
    expect(useAppStore.getState()).toMatchObject({ threadsSidebarOpen: true, threadsSidebarView: revealed, lastThreadListView: picked })
    // Any later update, such as a thread's activity, leaves the picked view alone.
    act(() => useAppStore.setState({ threadActivity: {} }))
    expect(useAppStore.getState().lastThreadListView).toBe(picked)
    const tab = (label: string) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((entry) => entry.textContent?.includes(label))!
    click(tab('Chats'))
    expect(useAppStore.getState().threadsSidebarView).toBe('chats')
    click(tab('Threads'))
    expect(useAppStore.getState()).toMatchObject({ threadsSidebarView: picked, lastThreadListView: picked })
  })
})
