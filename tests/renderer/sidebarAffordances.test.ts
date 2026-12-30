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
  // Show and the unticked projects are saved per profile; one test's must not reach the next.
  localStorage.clear()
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

describe('a thread that worked when its computer went offline', () => {
  it.each(['projects', 'threads'] as const)('has no Working mark in the %s tab, unlike one that is still reached', (view) => {
    const running: Partial<Thread> = { node: 'node-far', projectId: 'r1' }
    show([thread('away', 'Far work', { ...running, offline: true }), thread('near', 'Near work', running)], { view, projects: [{ ...project('r1', 'Shared'), node: 'node-far' }], active: 'near' })
    act(() => useAppStore.setState({ threadActivity: { away: 'processing', near: 'processing' } as never, sidebarAnimations: false }))
    const working = (id: string) => row(id).querySelector('.threads-sidebar-status-dot') !== null
    expect(working('near')).toBe(true)
    expect(working('away')).toBe(false)
  })
})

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

describe('the filter\'s projects', () => {
  const projects = [project('p1', 'Mousse'), project('p2', 'Notes')]
  const threads = [thread('one', 'Fix tests'), thread('two', 'Shopping list', { projectId: 'p2' }), thread('loose', 'Loose', { projectId: undefined })]
  const openMenu = () => click(byLabel('Filter threads')!)
  const menuCheckbox = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) => item.textContent === label)
  const chips = () => [...host.querySelectorAll('.thread-filter-chip-label')].map((chip) => chip.textContent)
  const listed = () => ['one', 'two', 'loose'].filter((id) => row(id))
  const type = (text: string) => act(() => {
    const field = byLabel('Search threads') as HTMLInputElement
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })

  it('in the Threads tab ticks several, "All projects" unticks all and ticks all again, and the menu stays open', () => {
    show(threads, { projects, view: 'threads' })
    openMenu()
    click(document.querySelector('[data-sub="project"]')!)
    click(menuCheckbox('All projects')!)
    expect(listed()).toEqual([])
    expect(chips()).toEqual(['No projects'])
    expect(menuCheckbox('All projects')!.getAttribute('aria-checked')).toBe('false')
    click(menuCheckbox('All projects')!)
    expect(listed()).toEqual(['one', 'two', 'loose'])
    expect(chips()).toEqual([])
    // Each group stays until explicitly unticked.
    click(menuCheckbox('Notes')!)
    expect(listed()).toEqual(['one', 'loose'])
    click(menuCheckbox('No project')!)
    expect(listed()).toEqual(['one'])
    expect(chips()).toEqual(['Mousse'])
    click(menuCheckbox('No project')!)
    click(menuCheckbox('Notes')!)
    expect(listed()).toEqual(['one', 'two', 'loose'])
    expect(chips()).toEqual([])
    expect(menuCheckbox('All projects')!.getAttribute('aria-checked')).toBe('true')
    expect(useThreadFilterStore.getState().projectIds).toBeNull()
  })

  it('in the Threads tab unticks and clears a project whose group changed after it was picked', () => {
    // A project of another computer, picked; then this computer opens a checkout of the same repository, which names the group.
    const origin = `origin_${'a'.repeat(64)}`
    const remote = { ...project('r1', 'Shared'), node: 'node-far', repositoryOrigin: origin }
    const local = { ...project('l1', 'Shared'), repositoryOrigin: origin }
    const shared = [thread('one', 'Fix tests'), thread('far', 'Far work', { projectId: 'r1', node: 'node-far' })]
    show(shared, { projects: [project('p1', 'Mousse'), remote], view: 'threads' })
    act(() => useThreadFilterStore.setState({ projectIds: ['r1'] }))
    show(shared, { projects: [project('p1', 'Mousse'), remote, local], view: 'threads' })
    expect(listed()).toEqual([])
    expect(row('far')).not.toBeNull()
    openMenu()
    click(document.querySelector('[data-sub="project"]')!)
    expect([...document.querySelectorAll('[role="menuitemcheckbox"]')].filter((item) => item.textContent === 'Shared')).toHaveLength(1)
    expect(menuCheckbox('Shared')!.getAttribute('aria-checked')).toBe('true')
    click(menuCheckbox('Shared')!)
    expect(menuCheckbox('Shared')!.getAttribute('aria-checked')).toBe('false')
    expect(chips()).toEqual(['No projects'])
    click(menuCheckbox('Shared')!)
    act(() => useThreadFilterStore.setState({ projectIds: ['r1'] }))
    expect(chips()).toEqual(['Shared'])
    click(byLabel('Clear project filter: Shared')!)
    expect(useThreadFilterStore.getState().projectIds).toBeNull()
    expect(row('one')).not.toBeNull()
  })

  it('in the Threads tab keeps a picked project of another computer through a tick while its group changes and changes back', () => {
    const origin = `origin_${'b'.repeat(64)}`
    const remote = { ...project('r1', 'Shared'), node: 'node-far', repositoryOrigin: origin }
    const local = { ...project('l1', 'Shared'), repositoryOrigin: origin }
    const shared = [thread('one', 'Fix tests'), thread('two', 'Shopping list', { projectId: 'p2' }), thread('far', 'Far work', { projectId: 'r1', node: 'node-far' })]
    show(shared, { projects: [...projects, remote], view: 'threads' })
    act(() => useThreadFilterStore.setState({ projectIds: ['r1'] }))
    show(shared, { projects: [...projects, remote, local], view: 'threads' })
    openMenu()
    click(document.querySelector('[data-sub="project"]')!)
    click(menuCheckbox('Notes')!)
    click(byLabel('Filter threads')!)
    // The local checkout goes; the project of the other computer names its group again and is still picked.
    show(shared, { projects: [...projects, remote], view: 'threads' })
    expect(row('far')).not.toBeNull()
    expect(row('two')).not.toBeNull()
    expect(row('one')).toBeNull()
    openMenu()
    click(document.querySelector('[data-sub="project"]')!)
    expect(menuCheckbox('Shared')!.getAttribute('aria-checked')).toBe('true')
    expect(menuCheckbox('Notes')!.getAttribute('aria-checked')).toBe('true')
  })

  it('in the Threads tab never hides the Projects tree, its Archived or its search, and the Projects tab\'s unticked ones never narrow Threads', () => {
    const withArchived = [...threads, thread('old', 'Old notes', { projectId: 'p2', archivedAt: at })]
    show(withArchived, { projects })
    act(() => useThreadFilterStore.setState({ projectIds: [] }))
    const groups = () => [...host.querySelectorAll<HTMLElement>('[data-project-id]')].map((group) => group.dataset.projectId)
    expect(groups()).toEqual(['p1', 'p2', expect.any(String)])
    expect(chips()).toEqual([])
    const toggle = host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!
    if (toggle.getAttribute('aria-expanded') !== 'true') click(toggle)
    expect(row('old')).not.toBeNull()
    // The Projects tab's search does not offer projects; the Threads tab's does.
    type('Not')
    expect(document.querySelector('.thread-filter-suggestion-kind')?.textContent).not.toBe('Project:')
    type('')
    act(() => useThreadFilterStore.setState({ projectIds: null }))
    act(() => useThreadFilterStore.getState().setProjectHidden('p2', true))
    show(withArchived, { projects, view: 'threads' })
    expect(listed()).toEqual(['one', 'two', 'loose'])
    type('Not')
    expect([...document.querySelectorAll('.thread-filter-suggestion-kind')].map((kind) => kind.textContent)).toContain('Project:')
  })

  it('hides No project from search and Archived, including threads whose project was removed', () => {
    show([
      ...threads,
      thread('old', 'Loose archived', { projectId: undefined, archivedAt: at }),
      thread('removed', 'Loose removed', { projectId: 'gone', archivedAt: at }),
      thread('named', 'Loose notes', { projectId: 'p2', archivedAt: at })
    ], { projects })
    type('Loose')
    const toggle = host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!
    if (toggle.getAttribute('aria-expanded') !== 'true') click(toggle)
    const matches = () => ['loose', 'old', 'removed', 'named'].filter((id) => row(id))
    expect(matches()).toEqual(['loose', 'old', 'removed', 'named'])
    openMenu()
    click(menuCheckbox('No project')!)
    expect(matches()).toEqual(['named'])
    click(menuCheckbox('No project')!)
    expect(matches()).toEqual(['loose', 'old', 'removed', 'named'])
  })

  it('in the Projects tab offers "All projects" including No project', () => {
    show(threads, { projects })
    openMenu()
    expect(menuCheckbox('All projects')!.getAttribute('aria-checked')).toBe('true')
    click(menuCheckbox('All projects')!)
    expect(host.querySelector('[data-project-id]')).toBeNull()
    expect(menuCheckbox('All projects')!.getAttribute('aria-checked')).toBe('false')
    click(menuCheckbox('All projects')!)
    expect(useThreadFilterStore.getState().hiddenProjects).toEqual([])
    click(byLabel('Filter threads')!)
    show([thread('loose', 'Loose', { projectId: undefined })], { projects: [] })
    openMenu()
    expect(menuCheckbox('No project')!.getAttribute('aria-checked')).toBe('true')
  })

  it('ticks no Show while a bot is chosen, and the saved Show again once the bot is cleared', () => {
    show(threads, { projects, view: 'threads' })
    act(() => useThreadFilterStore.setState({ show: 'all', botIds: ['bot-1'] }))
    openMenu()
    const radios = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    expect(radios()).toHaveLength(3)
    expect(radios().filter((radio) => radio.getAttribute('aria-checked') === 'true')).toEqual([])
    act(() => useThreadFilterStore.getState().clearBots())
    expect(radios().filter((radio) => radio.getAttribute('aria-checked') === 'true').map((radio) => radio.textContent)).toEqual(['All'])
  })
})
