// @vitest-environment jsdom
/**
 * Starting work from the sidebar: each project's "New thread" is always there, the tabs never change width, both
 * tabs end with the same "Archived" footer, the open thread's row is always shown, unsent drafts are marked, and the
 * Projects tab is a tree the keyboard can walk.
 */
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitHeadsRequest, GitHeadsResult, Project, Thread } from '../../src/shared/types'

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

const appKeys = ['projects', 'threads', 'threadActivity', 'activeThreadId', 'threadsSidebarView', 'sidebarMode', 'composerDrafts', 'composerWorkspaceDrafts'] as const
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
const projectRow = (name = 'Mousse') => [...host.querySelectorAll<HTMLButtonElement>('.threads-sidebar-project-toggle')].find((item) => item.textContent?.includes(name))!
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
const headings = () => [...host.querySelectorAll<HTMLElement>('.threads-sidebar-footer section:not([hidden]) .threads-sidebar-heading-toggle')].map((item) => item.textContent)
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!
const sidebarCss = readFileSync('src/renderer/styles/threads-sidebar.css', 'utf8')
/** The declarations of a selector's top-level rule. */
const rule = (css: string, selector: string) => {
  const found = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css)
  if (!found) throw new Error(`no rule for ${selector}`)
  return found[2]
}
const many = (count: number) => Array.from({ length: count }, (_, index) => thread(`t${index + 1}`, `Thread ${index + 1}`))

describe('starting work', () => {
  it('says "No projects" with an inline Add project when there are none', () => {
    show([], { projects: [] })
    const empty = host.querySelector<HTMLElement>('.threads-sidebar-empty-projects')!
    expect(empty.textContent).toBe('No projects' + 'Add project')
    click(empty.querySelector('button')!)
    // It opens New project, as the title bar's Add project does.
    expect(useAppStore.getState().newProjectOpen).toBe(true)
    expect(host.querySelector('[role="tree"]')).toBeNull()
  })

  it('gives each project one "New thread" button and offers the pull request start under Git', () => {
    show([thread('a', 'Fix tests')])
    click(byLabel('New thread in Mousse')!)
    expect(actions.createAndSelectProjectThread).toHaveBeenCalledWith('p1')
    expect(byLabel('New thread from a pull request')).toBeNull()

    click(byLabel('More actions for Mousse')!)
    expect(menuItem('New thread from a pull request')).toBeUndefined()
    click(menuItem('Git'))
    click(menuItem('New thread from a pull request'))
    expect(document.querySelector('[data-testid="pr-dialog"]')?.textContent).toBe('Mousse')
  })

  it('gives No project a "New thread" button that starts a thread with no project, and no menu', () => {
    show([thread('a', 'Fix tests'), thread('b', 'Loose', { projectId: undefined })])
    const group = host.querySelector('.threads-sidebar-other-threads')!
    expect(group.querySelector('[aria-haspopup="menu"]')).toBeNull()
    click(group.querySelector('.threads-sidebar-project-row button[aria-label="New thread"]')!)
    expect(actions.createAndSelectNoProjectThread).toHaveBeenCalledTimes(1)
    expect(actions.createAndSelectThread).not.toHaveBeenCalled()
    expect(actions.createAndSelectProjectThread).not.toHaveBeenCalled()
  })

  it('starts a thread in the project from its menu', () => {
    show([thread('a', 'Fix tests')])
    click(byLabel('More actions for Mousse')!)
    click(menuItem('New thread'))
    expect(actions.createAndSelectProjectThread).toHaveBeenCalledWith('p1')
  })
})

describe('a project whose folder is gone', () => {
  const missing = (over: Partial<Project> = {}): Project => ({ ...project('p1', 'Mousse'), folderMissing: true, ...over })
  const group = () => projectRow().closest<HTMLElement>('.threads-sidebar-project')!

  it('says so in its tooltip, dims the group, and keeps its threads and New thread', () => {
    show([thread('a', 'Fix tests')], { projects: [missing()] })
    expect(projectRow().title).toBe('Folder not found · Mousse · /p/Mousse')
    expect(projectRow().getAttribute('aria-description')).toMatch(/^Folder not found · /)
    expect(group().hasAttribute('data-folder-missing')).toBe(true)
    click(projectRow())
    expect(row('a')).not.toBeNull()
    click(byLabel('New thread in Mousse')!)
    expect(actions.createAndSelectProjectThread).toHaveBeenCalledWith('p1')
  })

  it('marks its threads in the list view too', async () => {
    show([thread('a', 'Fix tests'), thread('b', 'Loose', { projectId: undefined })], { projects: [missing()], view: 'threads' })
    const card = (id: string) => row(id).querySelector<HTMLElement>('.threads-sidebar-card-meta')!
    expect(card('a').querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Folder not found')
    expect(card('a').querySelector<HTMLElement>('.threads-sidebar-card-project')!.title).toBe('Folder not found · Mousse')
    expect(card('b').querySelector('[aria-label="Folder not found"]')).toBeNull()
  })

  it('is not marked while one computer of the group still has the folder', () => {
    const here = project('p1', 'Mousse')
    const there = missing({ id: 'n1:p1', node: 'n1', sameAs: 'p1' })
    show([thread('a', 'Fix tests')], { projects: [here, there] })
    // One group, holding both computers' checkouts.
    expect(host.querySelectorAll('.threads-sidebar-project:not(.threads-sidebar-other-threads)')).toHaveLength(1)
    expect(projectRow().title).not.toMatch(/Folder not found/)
    expect(group().hasAttribute('data-folder-missing')).toBe(false)
  })
})

describe('tabs', () => {
  it('label both segments, not only the selected one', () => {
    show([thread('a', 'Fix tests')])
    const labels = [...host.querySelectorAll('[role="tab"] .threads-sidebar-tab-label')].map((label) => label.textContent)
    expect(labels).toEqual(['Threads', 'Chats'])
  })

  it('keep their names as tooltips when the words are hidden', () => {
    show([thread('a', 'Fix tests')])
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    expect(tabs.map((tab) => [tab.title, tab.getAttribute('aria-label')])).toEqual([['Threads', 'Threads'], ['Chats', 'Chats']])
    expect(tabs.map((tab) => tab.classList.contains('active'))).toEqual([true, false])
  })

  it('show the threads by project or as one list under Threads, swapped by the button after the filter, and come back in the view used last', async () => {
    show([thread('a', 'Fix tests')])
    const swap = () => host.querySelector<HTMLButtonElement>('.thread-filter-swap')!
    const shown = () => host.querySelector('.threads-sidebar-section:not([hidden])')!.classList
    expect(shown().contains('threads-sidebar-section-projects')).toBe(true)
    expect(swap().getAttribute('aria-label')).toBe('Show as a list')
    await act(async () => swap().click())
    expect(useAppStore.getState().threadsSidebarView).toBe('threads')
    expect(shown().contains('threads-sidebar-section-feed')).toBe(true)
    expect(swap().getAttribute('aria-label')).toBe('Show by project')
    // The one Threads tab stays selected, and controls the list that shows.
    const threadsTab = host.querySelector<HTMLElement>('[role="tab"][title="Threads"]')!
    expect(threadsTab.classList.contains('active')).toBe(true)
    expect(document.getElementById(threadsTab.getAttribute('aria-controls')!)?.hidden).toBe(false)
    await act(async () => host.querySelector<HTMLElement>('[role="tab"][title="Chats"]')!.click())
    await act(async () => threadsTab.click())
    expect(useAppStore.getState().threadsSidebarView).toBe('threads')
  })

  it('make a bot from the + next to Bots in the Agents tab, which no longer opens Automations', async () => {
    const { ChatsSidebar } = await vi.importActual<typeof import('../../src/renderer/components/chats/ChatsSidebar')>('../../src/renderer/components/chats/ChatsSidebar')
    const html = renderToStaticMarkup(createElement(ChatsSidebar))
    expect(html).toMatch(/<h2>(?:(?!<\/h2>).)*>Bots<(?:(?!<\/h2>).)*<\/h2>/)
    expect(html).toContain('aria-label="New bot"')
    expect(html).not.toContain('aria-label="Open Automations"')
    expect(html).not.toContain('Roster')
    expect(html).not.toContain('Manage agents')
  })
})

describe('the footer', () => {
  it('ends Projects and Threads with Archived only', () => {
    show([thread('a', 'Fix tests'), thread('b', 'Loose', { projectId: undefined }), thread('c', 'Old', { archivedAt: at })])
    expect(headings()).toEqual(['Archived1'])
    act(() => useAppStore.setState({ threadsSidebarView: 'threads' }))
    expect(headings()).toEqual(['Archived1'])
  })

  it('holds archived threads inside Archived, with no Clear all and no Recently deleted', () => {
    show([thread('a', 'Fix tests'), thread('c', 'Old', { archivedAt: at })])
    click(host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!)
    const archived = host.querySelector('.threads-sidebar-section-archived')!
    expect(archived.querySelector('[data-thread-id="c"]')).not.toBeNull()
    expect(archived.textContent).not.toContain('Clear all')
    expect(host.textContent).not.toContain('Recently deleted')
  })

  it('heads Archived with its count and a chevron that turns while it is open; the whole heading toggles', () => {
    show([thread('a', 'Fix tests'), thread('c', 'Old', { archivedAt: at }), thread('d', 'Older', { archivedAt: at })])
    const archived = host.querySelector<HTMLElement>('.threads-sidebar-section-archived')!
    const toggle = archived.querySelector<HTMLButtonElement>('.threads-sidebar-heading-toggle')!
    expect(archived.querySelectorAll('.threads-sidebar-heading > *')).toHaveLength(1)
    expect(toggle.querySelector('.threads-sidebar-archived-count')?.textContent).toBe('2')
    expect(toggle.querySelector('.threads-sidebar-archived-chevron')).not.toBeNull()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(archived.classList.contains('expanded')).toBe(true)
    expect(rule(sidebarCss, '.threads-sidebar-section-archived.expanded .threads-sidebar-archived-chevron')).toMatch(/rotate\(90deg\)/)
    expect(rule(sidebarCss, '.app .threads-sidebar-section-archived .threads-sidebar-heading-toggle')).toMatch(/flex:\s*1/)
  })

  it('hides the count when nothing is archived', () => {
    show([thread('a', 'Fix tests')])
    expect(host.querySelector('.threads-sidebar-archived-count')).toBeNull()
    expect(headings()).toEqual(['Archived'])
  })

  it('comes after the lists', () => {
    show([thread('a', 'Fix tests')])
    const scroller = host.querySelector<HTMLElement>('.threads-sidebar-scroll')!
    expect(scroller.dataset.view).toBe('projects')
    expect(scroller.nextElementSibling?.classList.contains('threads-sidebar-footer')).toBe(true)
  })

  it('records the Archived heading height when Archived opens', () => {
    show([thread('a', 'Fix tests'), thread('c', 'Old', { archivedAt: at })])
    click(host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!)
    expect(host.querySelector<HTMLElement>('.threads-sidebar-footer')!.style.getPropertyValue('--threads-sidebar-archived-head')).toMatch(/px$/)
  })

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

describe('a long list', () => {
  it('draws only the first cards of the Threads tab, and the open thread\'s wherever it is', () => {
    const threads = many(80)
    show(threads, { view: 'threads', active: 't80' })
    const cards = host.querySelectorAll('.threads-sidebar-feed-list [data-thread-id]')
    expect(cards.length).toBeLessThanOrEqual(ARCHIVED_FIRST_ROWS + 1)
    expect(host.querySelector('.threads-sidebar-feed-list [data-thread-id="t80"]')).not.toBeNull()
  })

  it('redraws only the changed thread\'s row when the whole list is read or pushed again', () => {
    show(many(40), { view: 'threads', active: 't1' })
    const counts = startRenderCounts()
    try {
      // The service's list comes as new objects for every thread; only t10 changed.
      const again = useAppStore.getState().threads.map((entry) => (entry.id === 't10' ? { ...entry, name: 'Renamed' } : structuredClone(entry)))
      act(() => useAppStore.getState().setThreads(again))
      expect(Object.keys(counts).filter((name) => name.startsWith('SidebarRow:')).sort()).toEqual(['SidebarRow:t10'])
      expect(row('t10').textContent).toContain('Renamed')
    } finally {
      stopRenderCounts()
    }
  })

  it('redraws only the rows whose thread is opened or left when another thread opens', () => {
    show(many(40), { view: 'threads', active: 't1' })
    const counts = startRenderCounts()
    try {
      // t10 sorts second (by id) in both lists, so opening it reveals nothing new.
      act(() => useAppStore.setState({ activeThreadId: 't10' }))
      const redrawn = new Set(Object.keys(counts).filter((name) => name.startsWith('SidebarRow:')))
      expect([...redrawn].sort()).toEqual(['SidebarRow:t1', 'SidebarRow:t10'])
    } finally {
      stopRenderCounts()
    }
  })
})

/** Gives the list a height, a content height and a scroll position jsdom does not have. */
function layOut(scroller: HTMLElement, size: { height: number; content: number }) {
  let top = 0
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, get: () => size.height },
    scrollHeight: { configurable: true, get: () => size.content },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value } }
  })
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: size.height, height: size.height }) as DOMRect
}

describe('a list taller than the sidebar', () => {
  const waiting = { n1: 'awaiting_input', n2: 'awaiting_input' } as const
  const tall = () => [
    thread('n1', 'Answer me', { projectId: 'p1' }),
    thread('n2', 'Approve me', { projectId: 'p1' }),
    ...many(5),
    thread('q1', 'Payments fix', { projectId: 'p2' }),
    thread('q2', 'Payments docs', { projectId: 'p2' })
  ]

  it('is marked while rows sit below the fold', () => {
    show(tall(), { projects: [project('p1', 'Mousse'), project('p2', 'Payments')] })
    const scroller = host.querySelector<HTMLElement>('.threads-sidebar-scroll')!
    expect(scroller.hasAttribute('data-more-below')).toBe(false)
    layOut(scroller, { height: 200, content: 600 })
    act(() => { scroller.dispatchEvent(new Event('scroll')) })
    expect(scroller.hasAttribute('data-more-below')).toBe(true)
    scroller.scrollTop = 400
    act(() => { scroller.dispatchEvent(new Event('scroll')) })
    expect(scroller.hasAttribute('data-more-below')).toBe(false)
  })

  it('scrolls a project the person opens under a tall "Needs me" until its first rows show', async () => {
    show(tall(), { projects: [project('p1', 'Mousse'), project('p2', 'Payments')] })
    // A thread that starts waiting joins Needs me once the read of who answers its wait comes back (#1558).
    await act(async () => { useAppStore.setState({ threadActivity: waiting }) })
    expect(host.querySelector('.threads-sidebar-needs-me')?.textContent).toContain('Needs me · 2')
    const scroller = host.querySelector<HTMLElement>('.threads-sidebar-scroll')!
    layOut(scroller, { height: 200, content: 700 })
    const payments = host.querySelector<HTMLElement>('[data-project-id="p2"]')!
    // Payments' row sits at 180px in a 200px list; open, its rows reach 400px.
    payments.getBoundingClientRect = () => ({ top: 180, bottom: 400 }) as DOMRect
    click(projectRow('Payments'))
    expect(projectRow('Payments').getAttribute('aria-expanded')).toBe('true')
    expect(scroller.scrollTop).toBe(180)

    // Closing it leaves the list where it is.
    click(projectRow('Payments'))
    expect(scroller.scrollTop).toBe(180)
  })
})

describe('sidebarScroll', () => {
  it('knows when rows sit below the fold', () => {
    expect(hasMoreBelow({ scrollHeight: 600, scrollTop: 0, clientHeight: 200 })).toBe(true)
    expect(hasMoreBelow({ scrollHeight: 600, scrollTop: 400, clientHeight: 200 })).toBe(false)
    expect(hasMoreBelow({ scrollHeight: 200, scrollTop: 0, clientHeight: 200 })).toBe(false)
  })

  it('scrolls only as far as needed and never past the project row', () => {
    const view = { top: 0, bottom: 200 }
    expect(revealDelta(view, { top: 20, bottom: 120 })).toBe(0)
    expect(revealDelta(view, { top: 150, bottom: 260 })).toBe(60)
    expect(revealDelta(view, { top: 180, bottom: 600 })).toBe(180)
    expect(revealDelta(view, { top: -40, bottom: 60 })).toBe(-40)
  })
})

describe('the open thread', () => {
  it('is shown when it is past the first 5 rows of its project', () => {
    show(many(7), { active: 't7' })
    expect(host.querySelector('.threads-sidebar-thread-list')!.classList.contains('expanded')).toBe(true)
    expect(row('t7').closest('[inert]')).toBeNull()
    expect(row('t7').classList.contains('active')).toBe(true)
  })

  it('opens No project when it has no project', () => {
    show([thread('a', 'Fix tests'), thread('b', 'Loose', { projectId: undefined })], { active: 'b' })
    expect(row('b').closest('.threads-sidebar-other-threads')).not.toBeNull()
    expect(projectRow('No project').getAttribute('aria-expanded')).toBe('true')
  })

  it('is marked by its background only', () => {
    show([thread('a', 'Fix tests')], { active: 'a' })
    expect(row('a').querySelector('.threads-sidebar-selected-dot')).toBeNull()
  })

  it('stays on the current tab when a new thread starts', async () => {
    const real = await vi.importActual<typeof import('../../src/renderer/lib/threadActions')>('../../src/renderer/lib/threadActions')
    useAppStore.setState({ threads: [], threadsSidebarView: 'projects', activeThreadId: null })
    await real.createAndSelectThread()
    expect(useAppStore.getState().threadsSidebarView).toBe('projects')
    expect(threadsApi.select).toHaveBeenCalledWith('draft')
  })
})

describe('row marks', () => {
  it('a card never names its branch, so one with nothing else for its lower line has none', async () => {
    const heads = vi.fn(async (_request: GitHeadsRequest): Promise<GitHeadsResult> => ({
      projects: { repo: { repo: true, branch: 'main' } },
      threads: { own: { own: true, branch: 'mousse/fix-parser', generation: 0, lifecycle: 'ready' } }
    }))
    Object.assign((window as unknown as { mousse: Record<string, unknown> }).mousse, { git: { heads, status: vi.fn() } })
    const settle = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
    show([
      thread('own', 'Fix parser', { projectId: 'repo', worktreeEnabled: true }),
      thread('folder', 'Docs', { projectId: 'repo', worktreeEnabled: false })
    ], { view: 'threads', active: 'own', projects: [project('repo', 'Repo')] })
    await settle()
    expect(host.querySelector('.threads-sidebar-card[data-thread-id="own"]')).not.toBeNull()
    expect(host.querySelector('.threads-sidebar-card .threads-sidebar-card-sub')).toBeNull()
    expect(host.querySelector('.threads-sidebar-card')?.textContent).not.toContain('mousse/fix-parser')
  })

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

  it("marks a closed project with its threads' state, and drops the mark once it is open", () => {
    show([thread('a', 'Fix tests'), thread('b', 'Ship docs')])
    act(() => useAppStore.setState({ threadActivity: { a: 'awaiting_input', b: 'awaiting_input' } }))
    const mark = () => projectRow().querySelector('[role="img"][aria-label="2 threads need you"]')
    expect(mark()?.textContent).toBe('2')
    click(projectRow())
    expect(projectRow().getAttribute('aria-expanded')).toBe('true')
    expect(mark()).toBeNull()
    // The open project's threads carry their own marks.
    expect(row('a')).not.toBeNull()
    click(projectRow())
    act(() => useAppStore.setState({ threadActivity: { a: 'processing' } }))
    expect(projectRow().querySelector('[role="img"][aria-label="Working"]')).not.toBeNull()
  })

  it("opens and closes a project from its computer badges, which sit after the project's toggle", () => {
    show([thread('a', 'Fix tests')], { projects: [{ ...project('p1', 'Mousse'), node: 'studio' }] })
    const badges = host.querySelector('.threads-sidebar-project-computers')!
    expect(badges.querySelector('.computer-badge')).not.toBeNull()
    expect(projectRow().contains(badges)).toBe(false)
    click(badges)
    expect(projectRow().getAttribute('aria-expanded')).toBe('true')
  })
})

describe('unsent drafts', () => {
  const draft = (drafts: Record<string, string>) => act(() => useAppStore.setState({ composerDrafts: drafts }))
  const rowOf = (id: string) => host.querySelector<HTMLButtonElement>(`[role="tree"] button[data-thread-id="${id}"]`)
  const draftMark = (id: string) => rowOf(id)?.querySelector('[role="img"][aria-label="Unsent draft"]') ?? null
  const chat = thread('n', 'New thread', { startedAt: undefined })

  it('marks a thread whose composer holds text, until the text is sent or cleared; whitespace is not a draft', () => {
    show([thread('a', 'Fix tests'), thread('b', 'Release notes')], { active: 'a' })
    expect(draftMark('a')).toBeNull()
    draft({ a: 'half a thought', b: '  \n ' })
    expect(draftMark('a')?.getAttribute('title')).toBe('Unsent draft')
    expect(draftMark('b')).toBeNull()
    draft({})
    expect(draftMark('a')).toBeNull()
  })

  it('marks a started thread\'s draft by redrawing its mark only, not the sidebar or its rows', () => {
    show(many(40), { active: 't1' })
    const counts = startRenderCounts()
    try {
      // t10 sorts second (by id), so it is one of the 5 rows shown.
      draft({ t10: 'x' })
      expect(draftMark('t10')).not.toBeNull()
      expect(counts.ThreadsSidebar ?? 0).toBe(0)
      expect(Object.keys(counts).filter((name) => name.startsWith('SidebarRow:'))).toEqual([])
    } finally {
      stopRenderCounts()
    }
  })

  it('lists a new chat in its project once it has a draft, titled by the draft, below pinned threads; a click opens it', () => {
    show([thread('a', 'Fix tests', { pinnedAt: at }), thread('b', 'Release notes'), chat], { active: 'b' })
    expect(rowOf('n')).toBeNull()
    draft({ n: 'Why does the\nrefund   fail?' })
    const rows = [...host.querySelectorAll<HTMLElement>('[role="tree"] button[data-thread-id]')]
    expect(rows.map((item) => item.dataset.threadId)).toEqual(['a', 'n', 'b'])
    expect(rowOf('n')!.querySelector('.threads-sidebar-thread-name')?.textContent).toBe('Why does the refund fail?')
    expect(draftMark('n')).not.toBeNull()
    click(rowOf('n')!)
    expect(actions.selectThread).toHaveBeenCalledWith('n')
    draft({ n: ' ' })
    expect(rowOf('n')).toBeNull()
  })

  it('moves an unsent draft to the project picked in its composer and back when the project is cleared', () => {
    show([{ ...chat, projectId: undefined }], { active: chat.id })
    for (const group of [projectRow(), projectRow('No project')]) {
      if (group.getAttribute('aria-expanded') === 'false') click(group)
    }
    draft({ n: 'A draft question' })
    const groupOfDraft = () => rowOf('n')?.closest('[role="group"]')?.id
    expect(groupOfDraft()).toBe(projectRow('No project').getAttribute('aria-owns'))

    act(() => useAppStore.getState().setComposerWorkspaceDraft(chat.id, { projectId: 'p1', worktreeEnabled: true }))
    expect(groupOfDraft()).toBe(projectRow().getAttribute('aria-owns'))
    expect(rowOf('n')?.textContent).toContain('A draft question')

    act(() => useThreadFilterStore.getState().setProject('p1'))
    expect(groupOfDraft()).toBe(projectRow().getAttribute('aria-owns'))
    act(() => useAppStore.getState().setComposerWorkspaceDraft(chat.id, { worktreeEnabled: false }))
    expect(rowOf('n')).toBeNull()
    act(() => useThreadFilterStore.getState().setProject(null))
    expect(groupOfDraft()).toBe(projectRow('No project').getAttribute('aria-owns'))
  })

  it('uses the saved draft workspace on a Threads card, including a project on another computer', () => {
    const node = 'nod_studio'
    const remote = { ...project(`${node}:p2`, 'Studio project'), node }
    useAppStore.setState({
      composerDrafts: { n: 'A draft question' },
      composerWorkspaceDrafts: { n: { projectId: remote.id, node, worktreeEnabled: false } }
    })
    show([chat], { view: 'threads', projects: [project('p1', 'Mousse'), remote] })
    expect(row('n').textContent).toContain('Studio project')

    act(() => useAppStore.getState().setComposerWorkspaceDraft(chat.id, { worktreeEnabled: false }))
    expect(row('n').textContent).toContain('No project')
  })

  it('gives a new chat nothing to rename, pin, archive or drag; its menu only discards the draft', () => {
    show([thread('a', 'Fix tests'), chat], { active: 'a' })
    draft({ n: 'a question' })
    const item = rowOf('n')!
    expect(item.closest('.threads-sidebar-thread-container')!.querySelector('.threads-sidebar-thread-actions')).toBeNull()
    expect(item.draggable).toBe(false)
    key(item, { key: 'F2' })
    act(() => { item.querySelector('.threads-sidebar-thread-name')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(host.querySelector('input:not(.thread-filter-field)')).toBeNull()
    act(() => { item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items.map((entry) => entry.textContent)).toEqual(['Discard draft'])
    click(items[0])
    expect(rowOf('n')).toBeNull()
    expect(document.querySelector('[role="menuitem"]')).toBeNull()
    expect(useAppStore.getState().composerDrafts.n).toBeUndefined()
  })

  it('opens the draft menu from the keyboard too', () => {
    show([thread('a', 'Fix tests'), chat], { active: 'a' })
    draft({ n: 'a question' })
    key(rowOf('n')!, { key: 'ContextMenu' })
    expect([...document.querySelectorAll('[role="menuitem"]')].map((entry) => entry.textContent)).toEqual(['Discard draft'])
  })

  it('lists a new chat in the Threads tab too, below pinned threads and titled by the draft; Discard draft removes it', () => {
    show([thread('a', 'Fix tests', { pinnedAt: at }), thread('b', 'Release notes'), chat], { view: 'threads' })
    expect(host.querySelector('[data-thread-id="n"]')).toBeNull()
    draft({ n: 'Why does the\nrefund   fail?' })
    const cards = [...host.querySelectorAll<HTMLElement>('button[data-thread-id]')]
    expect(cards.map((item) => item.dataset.threadId)).toEqual(['a', 'n', 'b'])
    const card = host.querySelector<HTMLElement>('button[data-thread-id="n"]')!
    expect(card.textContent).toContain('Why does the refund fail?')
    expect(card.querySelector('[role="img"][aria-label="Unsent draft"]')).not.toBeNull()
    click(card)
    expect(actions.selectThread).toHaveBeenCalledWith('n')
    act(() => { card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
    click(document.querySelector<HTMLElement>('[role="menuitem"]')!)
    expect(host.querySelector('[data-thread-id="n"]')).toBeNull()
  })
})

describe('the Projects tree', () => {
  const projects = [project('p1', 'Mousse'), project('p2', 'Notes')]

  it('is one Tab stop, on the open thread', () => {
    show([thread('a', 'Fix tests'), thread('b', 'Docs')], { projects, active: 'b' })
    const tree = host.querySelector('[role="tree"]')!
    const stops = [...tree.querySelectorAll('[tabindex="0"]')]
    expect(stops).toEqual([row('b')])
    expect(row('b').getAttribute('role')).toBe('treeitem')
    expect(row('b').getAttribute('aria-selected')).toBe('true')
    expect(projectRow('Mousse').getAttribute('aria-level')).toBe('1')
    expect(tree.querySelectorAll('.threads-sidebar-thread-action[tabindex="0"], .threads-sidebar-icon-btn:not([tabindex="-1"])')).toHaveLength(0)
  })

  it('moves with Up and Down, opens with Right and goes back to the project with Left', () => {
    show([thread('a', 'Fix tests'), thread('b', 'Docs'), thread('n', 'Note', { projectId: 'p2' })], { projects })
    projectRow('Mousse').focus()
    key(projectRow('Mousse'), { key: 'ArrowRight' })
    expect(projectRow('Mousse').getAttribute('aria-expanded')).toBe('true')
    key(projectRow('Mousse'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(row('a'))
    key(row('a'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(row('b'))
    expect(row('b').tabIndex).toBe(0)
    expect(row('a').tabIndex).toBe(-1)
    key(row('b'), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(projectRow('Notes'))
    key(projectRow('Notes'), { key: 'ArrowUp' })
    key(row('b'), { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(projectRow('Mousse'))
    key(projectRow('Mousse'), { key: 'ArrowLeft' })
    expect(projectRow('Mousse').getAttribute('aria-expanded')).toBe('false')
    key(projectRow('Mousse'), { key: 'End' })
    expect(document.activeElement).toBe(projectRow('No project'))
    key(projectRow('No project'), { key: 'Home' })
    expect(document.activeElement).toBe(projectRow('Mousse'))
  })

  it('shows the rest of a project when Down goes past its first 5 threads', () => {
    show(many(7), { active: 't1' })
    // Folded rows are not drawn until they show.
    expect(row('t6')).toBeNull()
    row('t5').focus()
    key(row('t5'), { key: 'ArrowDown' })
    expect(host.querySelector('.threads-sidebar-thread-list')!.classList.contains('expanded')).toBe(true)
    expect(document.activeElement).toBe(row('t6'))
  })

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

  it('removes a project on Delete, with no dialog', () => {
    show([thread('a', 'Fix tests')])
    projectRow().focus()
    key(projectRow(), { key: 'Delete' })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(projectsApi.remove).toHaveBeenCalledWith('p1')
  })
})
