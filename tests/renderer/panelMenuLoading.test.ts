// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MainViewTabs } from '../../src/renderer/components/MainViewTabs'
import { OpenSurfacePicker } from '../../src/renderer/components/OpenSurfaceMenu'
import { WorkspaceLoading, WORKSPACE_SKELETON_DELAY_MS } from '../../src/renderer/components/WorkspaceLoading'
import { ProfileSwitcher } from '../../src/renderer/components/profiles/ProfileSwitcher'
import { surfaceTabItems } from '../../src/renderer/lib/surfaces'
import { resizerKeyTarget } from '../../src/renderer/lib/resizerKeys'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ProjectTerminalTab } from '../../src/shared/types'
import { useComputersStore } from '../../src/renderer/lib/computers'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
const initialState = useAppStore.getState()
const initialComputers = useComputersStore.getState()

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState(initialState, true)
  vi.useRealTimers()
})

const terminal = (id: string, title: string): ProjectTerminalTab => ({ id, ownerThreadId: null, ptyId: null, title, exited: false })
const text = (node: Element | null | undefined) => node?.textContent?.trim()

describe('terminal tab labels', () => {
  it('numbers plain terminals from the second and keeps quick action names', () => {
    const items = surfaceTabItems({
      opened: ['terminal'],
      // "Terminal 4" is a title older builds stored; it is renumbered by position.
      terminals: [terminal('a', 'Terminal'), terminal('b', 'npm test'), terminal('c', 'Terminal 4'), terminal('d', 'Terminal')],
      browsers: [],
      documents: []
    })
    expect(items.map((item) => item.label)).toEqual(['Terminal', 'npm test', 'Terminal 2', 'Terminal 3'])
  })

  it('reads "Terminal" when it is the only one', () => {
    const items = surfaceTabItems({ opened: ['terminal'], terminals: [terminal('a', 'Terminal 1')], browsers: [], documents: [] })
    expect(items.map((item) => item.label)).toEqual(['Terminal'])
  })

  it('gives a new terminal the plain title', () => {
    useAppStore.getState().addProjectTerminalTab(null)
    useAppStore.getState().addProjectTerminalTab(null)
    expect(useAppStore.getState().projectTerminalTabs.map((tab) => tab.title)).toEqual(['Terminal', 'Terminal'])
  })
})

describe('Sidebar tabs by thread', () => {
  const docs = [
    { id: 'a-diff', title: 'a.ts', markdown: '', turnFile: { threadId: 'A', profileId: null, path: '/repo/a.ts' } },
    { id: 'b-applet', title: 'Chart', markdown: '', applet: { threadId: 'B', profileId: null, reference: { title: 'Chart' } } },
  ]
  const labels = () => [...host.querySelectorAll('.main-view-tab-label')].map((node) => text(node))
  const front = () => text(host.querySelector('[aria-current="page"] .main-view-tab-label'))
  const show = (threadId: string) => act(() => useAppStore.setState({ activeThreadId: threadId }))

  it("shows only the active thread's documents and keeps each thread's front tab", async () => {
    useAppStore.setState({
      activeThreadId: 'A', openedSurfaceKinds: [], projectTerminalTabs: [], browserTabs: [],
      mainView: 'documents', mainAreaOpen: true, documentTabs: docs as never, activeDocumentTabByThread: {}
    })
    act(() => root.render(createElement(MainViewTabs)))
    expect(labels()).toEqual(['a.ts'])
    expect(front()).toBe('a.ts')

    show('B')
    expect(labels()).toEqual(['Chart'])
    act(() => { useAppStore.getState().openDocument('Notes', '# notes') })
    expect(labels()).toEqual(['Chart', 'Notes'])
    expect(front()).toBe('Notes')

    show('A')
    expect(labels()).toEqual(['a.ts'])
    expect(front()).toBe('a.ts')
    show('B')
    expect(front()).toBe('Notes')
  })

  it('keeps browser and terminal tabs with their thread, including tabs opened in the background', () => {
    const app = useAppStore.getState()
    useAppStore.setState({ activeThreadId: 'A', mainAreaOpen: true, openedSurfaceKinds: [], browserTabs: [], projectTerminalTabs: [] })
    app.addProjectTerminalTab('A')
    const pinned = app.addBrowserTab(null)
    const background = app.addBrowserTab('B')
    app.updateBrowserTab(pinned, { title: 'Shared browser' })
    app.updateBrowserTab(background, { title: 'B browser' })

    act(() => root.render(createElement(MainViewTabs)))
    expect(labels()).toEqual(['Shared browser', 'Terminal'])
    show('B')
    expect(labels()).toEqual(['Shared browser', 'B browser'])
    show('A')
    expect(labels()).toEqual(['Shared browser', 'Terminal'])
  })

  it("closing a thread's last document leaves Documents even while another thread keeps its own", () => {
    useAppStore.setState({
      activeThreadId: 'A', openedSurfaceKinds: ['git'], mainView: 'documents',
      documentTabs: docs.slice(0, 2) as never, activeDocumentTabByThread: { A: 'a-diff', B: 'b-applet' }
    })
    useAppStore.getState().closeDocumentTab('a-diff')
    expect(useAppStore.getState()).toMatchObject({ mainView: 'git', activeDocumentTabByThread: { B: 'b-applet' } })
    expect(useAppStore.getState().documentTabs.map((tab) => tab.id)).toEqual(['b-applet'])
  })
})

describe('resizer keys', () => {
  it('moves 16px with Left and Right and stops at the bounds', () => {
    expect(resizerKeyTarget('ArrowLeft', 260, 180, 480)).toBe(244)
    expect(resizerKeyTarget('ArrowRight', 260, 180, 480)).toBe(276)
    expect(resizerKeyTarget('ArrowLeft', 190, 180, 480)).toBe(180)
    expect(resizerKeyTarget('ArrowRight', 470, 180, 480)).toBe(480)
  })

  it('jumps to the minimum and maximum with Home and End and ignores other keys', () => {
    expect(resizerKeyTarget('Home', 260, 180, 480)).toBe(180)
    expect(resizerKeyTarget('End', 260, 180, 480)).toBe(480)
    expect(resizerKeyTarget('ArrowUp', 260, 180, 480)).toBeUndefined()
    expect(resizerKeyTarget('Enter', 260, 180, 480)).toBeUndefined()
  })
})

describe('the "+" panel menu', () => {
  const openPanels = () => useAppStore.setState({
    activeThreadId: null,
    openedSurfaceKinds: ['browser', 'git', 'terminal'],
    projectTerminalTabs: [terminal('t1', 'Terminal')],
    browserTabs: [{ id: 'b1', ownerThreadId: null, url: 'about:blank', title: 'New tab', zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' }],
    mainView: 'browser',
    mainAreaOpen: true,
    documentTabs: []
  })
  const addButton = () => host.querySelector<HTMLButtonElement>('.main-view-tab-add')!
  const menu = () => document.querySelector<HTMLElement>('.surface-menu-popover')
  const rows = () => [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
  const row = (label: string) => rows().find((item) => text(item.querySelector('.surface-menu-row-label')) === label)!
  const press = (key: string) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  const render = () => {
    openPanels()
    act(() => root.render(createElement(MainViewTabs)))
    act(() => addButton().click())
  }

  it('is labelled "Add panel" and opens a keyboard menu on its first row', () => {
    render()
    expect(addButton().getAttribute('aria-label')).toBe('Add panel')
    expect(addButton().title).toBe('Add panel')
    expect(addButton().getAttribute('aria-haspopup')).toBe('menu')
    expect(menu()!.getAttribute('role')).toBe('menu')
    expect(menu()!.getAttribute('aria-label')).toBe('Add panel')
    expect(rows()).toHaveLength(6)
    expect(document.activeElement).toBe(rows()[0])
    press('ArrowDown')
    expect(document.activeElement).toBe(rows()[1])
    press('End')
    expect(document.activeElement).toBe(rows()[5])
    press('Escape')
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(addButton())
  })

  it('marks single-instance panels "Open" and labels actions that add tabs', () => {
    render()
    expect(rows().map((item) => text(item.querySelector('.surface-menu-row-label')))).toEqual(['New browser tab', 'New terminal', 'Files', 'Changes', 'Pull request', 'Side chats'])
    expect(rows().map((item) => text(item.querySelector('.surface-menu-state')) ?? null)).toEqual([null, null, null, 'Open', null, null])
    expect(menu()!.querySelector('kbd')).toBeNull()
  })

  it('focuses the tab of an open single-instance panel', async () => {
    render()
    await act(async () => { row('Changes').click() })
    const state = useAppStore.getState()
    expect(state.mainView).toBe('git')
    expect(state.openedSurfaceKinds).toEqual(['browser', 'git', 'terminal'])
    expect(menu()).toBeNull()
  })

  it.each([null, 'thread-a'])('adds and selects another browser tab for %s', async (threadId) => {
    render()
    act(() => useAppStore.setState({ activeThreadId: threadId, mainView: 'git' }))
    const existing = useAppStore.getState().browserTabs[0]
    await act(async () => { row('New browser tab').click() })
    const state = useAppStore.getState()
    expect(state.browserTabs).toHaveLength(2)
    expect(state.browserTabs[0]).toEqual(existing)
    const added = state.browserTabs[1]
    expect(added.ownerThreadId).toBe(threadId)
    expect(added.url).toBe('about:blank')
    expect(state.browserActiveTabByThread[threadId ?? '__standalone__']).toBe(added.id)
    expect(state.mainView).toBe('browser')
    expect(menu()).toBeNull()
    const selected = host.querySelector<HTMLButtonElement>('[aria-current="page"]')!
    expect(selected.textContent).toContain('Browser 2')
    // The original tab remains selectable.
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].find((item) => item.textContent === 'Browser 1')!.click() })
    expect(useAppStore.getState().browserActiveTabByThread[threadId ?? '__standalone__']).toBe(existing.id)
  })

  it('opens the first browser tab from the menu', () => {
    render()
    act(() => useAppStore.setState({ browserTabs: [], openedSurfaceKinds: ['git'], mainView: 'git' }))
    act(() => row('New browser tab').click())
    expect(useAppStore.getState().browserTabs).toHaveLength(1)
    expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('Browser')
  })

  it('adds another terminal from "New terminal"', () => {
    render()
    act(() => row('New terminal').click())
    expect(useAppStore.getState().projectTerminalTabs).toHaveLength(2)
    expect([...host.querySelectorAll('.main-view-tab-label')].map(text)).toEqual(['Browser', 'Changes', 'Terminal', 'Terminal 2'])
  })

  it('closes a tab on middle-click', () => {
    render()
    const diff = [...host.querySelectorAll('.main-view-tab')].find((tab) => text(tab.querySelector('.main-view-tab-label')) === 'Changes')!
    act(() => { diff.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true })) })
    expect(useAppStore.getState().openedSurfaceKinds).toEqual(['browser', 'terminal'])
  })
})

describe('the "+" panel menu in a thread of another computer', () => {
  const NODE = 'nod_0123456789abcdefghjkmnpqrs'
  const REMOTE = `${NODE}:thread-1`
  const menu = () => document.querySelector<HTMLElement>('.surface-menu-popover')
  const rows = () => [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
  const row = (label: string) => rows().find((item) => text(item.querySelector('.surface-menu-row-label')) === label)!
  const openMenu = (threadId: string) => {
    useComputersStore.setState({ loaded: true, routed: true, byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: true } } })
    useAppStore.setState({
      activeThreadId: threadId,
      threads: [{ id: threadId, ...(threadId === REMOTE ? { node: NODE } : {}), projectId: null, name: 'T', startedAt: '2026-12-01T00:00:00.000Z' }] as never,
      openedSurfaceKinds: ['git'], projectTerminalTabs: [], browserTabs: [], mainView: 'git', mainAreaOpen: true, documentTabs: []
    })
    act(() => root.render(createElement(MainViewTabs)))
    act(() => host.querySelector<HTMLButtonElement>('.main-view-tab-add')!.click())
  }
  afterEach(() => useComputersStore.setState(initialComputers, true))

  it('offers a browser tab and a terminal on that computer, named, and one of each on this computer', () => {
    openMenu(REMOTE)
    expect(rows().map((item) => text(item.querySelector('.surface-menu-row-label'))))
      .toEqual(['New browser tab', 'Local browser', 'New terminal', 'Local terminal', 'Files', 'Changes', 'Pull request', 'Side chats'])
    expect(text(row('New browser tab').querySelector('.surface-menu-state'))).toBe('Mac mini')
    expect(text(row('New terminal').querySelector('.surface-menu-state'))).toBe('Mac mini')
    expect(row('Local browser').querySelector('.surface-menu-state')).toBeNull()
    expect(row('Local terminal').querySelector('.surface-menu-state')).toBeNull()
  })

  it.each([
    ['Local terminal', 'projectTerminalTabs', { ownerThreadId: REMOTE, local: true }],
    ['New terminal', 'projectTerminalTabs', { ownerThreadId: REMOTE }],
    ['Local browser', 'browserTabs', { ownerThreadId: REMOTE, local: true }],
    ['New browser tab', 'browserTabs', { ownerThreadId: REMOTE }]
  ] as const)('"%s" adds a tab of the thread that runs where it says', (label, list, expected) => {
    openMenu(REMOTE)
    act(() => row(label).click())
    const tabs = useAppStore.getState()[list] as Array<{ local?: true }>
    expect(tabs).toEqual([expect.objectContaining(expected)])
    if (!('local' in expected)) expect(tabs[0]).not.toHaveProperty('local')
  })

  it('says nothing of computers in a thread of this computer', () => {
    openMenu('thread-a')
    expect(rows().map((item) => text(item.querySelector('.surface-menu-row-label'))))
      .toEqual(['New browser tab', 'New terminal', 'Files', 'Changes', 'Pull request', 'Side chats'])
    // Only the open Changes panel says anything beside its name.
    expect(rows().map((item) => text(item.querySelector('.surface-menu-state')) ?? null)).toEqual([null, null, null, 'Open', null, null])
  })
})

describe('the empty app panel', () => {
  it('says "Add a panel" above a plain list that keeps its shortcut hints', () => {
    act(() => root.render(createElement(OpenSurfacePicker)))
    expect(text(host.querySelector('.surface-picker > .surface-picker-title'))).toBe('Add a panel')
    expect(host.querySelector('.surface-picker-title + .surface-menu-list')).not.toBeNull()
    expect(host.querySelector('[role="menuitem"]')).toBeNull()
    expect(host.querySelectorAll('.surface-menu-row')).toHaveLength(6)
    expect(text(host.querySelectorAll('.surface-menu-row')[1]?.querySelector('.surface-menu-row-label'))).toBe('Terminal')
    expect(host.querySelectorAll('kbd').length).toBeGreaterThan(0)
  })
})

describe('workspace loading', () => {
  it('shows no text, and the skeleton only once loading takes longer than 160ms', () => {
    vi.useFakeTimers()
    act(() => root.render(createElement(WorkspaceLoading, { sidebarWidth: 260 })))
    const loading = host.querySelector('[data-workspace-loading="connection"]')!
    expect(loading.getAttribute('aria-busy')).toBe('true')
    expect(loading.textContent).toBe('')
    expect(host.querySelector('.workspace-loading-sidebar')).toBeNull()
    expect(host.querySelector('.workspace-loading-composer')).toBeNull()
    act(() => { vi.advanceTimersByTime(WORKSPACE_SKELETON_DELAY_MS - 1) })
    expect(host.querySelector('.workspace-loading-composer')).toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(host.querySelector('.workspace-loading-sidebar')).not.toBeNull()
    expect(host.querySelector('.workspace-loading-composer')).not.toBeNull()
    expect(loading.textContent).toBe('')
  })

  it('shows a failure at once as one error block with Retry', () => {
    const onRetry = vi.fn()
    act(() => root.render(createElement(WorkspaceLoading, { conversationOnly: true, error: 'Service unavailable', onRetry })))
    const alert = host.querySelector('[data-workspace-loading="content"] [role="alert"]')!
    expect(text(alert.querySelector('.workspace-loading-error-title'))).toBe('Could not load workspace')
    expect(text(alert.querySelector('.workspace-loading-detail'))).toBe('Service unavailable')
    expect(host.querySelector('[aria-busy="true"]')).toBeNull()
    const retry = alert.querySelector<HTMLButtonElement>('button')!
    expect(text(retry)).toBe('Retry')
    act(() => retry.click())
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})

describe('the profile footer', () => {
  const profile = { id: 'prf_alpha', displayName: 'A very long profile name that does not fit', status: 'active', isDefault: true, revision: 1, color: '#4d6088' }

  beforeEach(() => {
    useAppStore.setState({ profileId: 'prf_alpha' })
    ;(window as unknown as { mousse: unknown }).mousse = {
      profiles: {
        list: async () => ({ profiles: [profile], defaultProfileId: 'prf_alpha' }),
        status: async () => ({ binding: { profileId: 'prf_alpha' } })
      }
    }
  })

  afterEach(() => {
    delete (window as unknown as { mousse?: unknown }).mousse
  })

  it('shows one line with only the profile name, and the row "…" says "Profile options"', async () => {
    await act(async () => root.render(createElement(ProfileSwitcher)))
    const trigger = host.querySelector<HTMLButtonElement>('.profile-sidebar-trigger')!
    expect([...trigger.querySelectorAll('.profile-sidebar-text > *')].map(text)).toEqual([profile.displayName])
    expect(trigger.textContent).not.toContain('Mousse profile')
    await act(async () => trigger.click())
    expect(document.querySelector<HTMLButtonElement>('.profile-menu-kebab')!.title).toBe('Profile options')
  })
})

describe('archiving the profile in use', () => {
  const alpha = { id: 'prf_alpha', displayName: 'Work', status: 'active', isDefault: false, revision: 1, color: '#4d6088' }
  const beta = { id: 'prf_beta', displayName: 'Personal', status: 'active', isDefault: true, revision: 1, color: '#6a4d88' }
  let finishArchive: () => void
  let bind: ReturnType<typeof vi.fn>

  beforeEach(() => {
    useAppStore.setState({ profileId: 'prf_alpha' })
    bind = vi.fn(async (ref: string) => ({ profile: ref === beta.id ? beta : alpha }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      profiles: {
        list: async () => ({ profiles: [alpha, beta], defaultProfileId: 'prf_beta' }),
        status: async () => ({ binding: { profileId: 'prf_alpha' } }),
        bind,
        archive: () => new Promise<void>((resolve) => { finishArchive = resolve })
      }
    }
  })

  afterEach(() => {
    delete (window as unknown as { mousse?: unknown }).mousse
    vi.restoreAllMocks()
  })

  it('keeps the profile rows disabled until the archive is done, after moving to the default profile', async () => {
    await act(async () => root.render(createElement(ProfileSwitcher)))
    const trigger = host.querySelector<HTMLButtonElement>('.profile-sidebar-trigger')!
    await act(async () => trigger.click())
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Work profile actions"]')!.click())
    const archive = [...document.querySelectorAll<HTMLButtonElement>('.profile-row-menu button')].find((button) => button.textContent?.includes('Archive'))!
    await act(async () => archive.click())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(bind).toHaveBeenCalledWith('prf_beta')

    // The window moved to the default profile; the archive itself is still running.
    if (!document.querySelector('.profile-menu-profile')) await act(async () => trigger.click())
    const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.profile-menu-profile')]
    expect(rows().length).toBeGreaterThan(0)
    expect(rows().every((row) => row.disabled)).toBe(true)

    await act(async () => { finishArchive(); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(rows().every((row) => !row.disabled)).toBe(true)
  })
})


describe('documents in the panel strip', () => {
  const documentLabels = () => [...host.querySelectorAll('.main-view-tab-label')].map((label) => text(label))
  const tabButton = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('.main-view-tab-select')].find((button) => text(button.querySelector('.main-view-tab-label')) === name)!
  const press = (target: HTMLElement, key: string) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })) })
  const openDocs = () => {
    const app = useAppStore.getState()
    app.openDocument('Notes', '# Notes')
    app.openDocument('Plan', '# Plan')
    app.openDocument('Recap', '# Recap')
    act(() => root.render(createElement(MainViewTabs)))
  }

  it('moves between documents with the arrow keys, Home and End, showing the one reached', () => {
    openDocs()
    expect(documentLabels()).toEqual(['Notes', 'Plan', 'Recap'])
    const shown = () => text(host.querySelector('.main-view-tab.active .main-view-tab-label'))
    expect(shown()).toBe('Recap')
    press(tabButton('Recap'), 'ArrowRight')
    expect(shown()).toBe('Notes')
    expect(document.activeElement).toBe(tabButton('Notes'))
    press(tabButton('Notes'), 'End')
    expect(shown()).toBe('Recap')
    press(tabButton('Recap'), 'Home')
    expect(shown()).toBe('Notes')
    press(tabButton('Notes'), 'ArrowLeft')
    expect(shown()).toBe('Recap')
  })

  it('closes the focused document with Delete and moves focus to the tab shown next', () => {
    openDocs()
    tabButton('Recap').focus()
    press(tabButton('Recap'), 'Delete')
    expect(documentLabels()).toEqual(['Notes', 'Plan'])
    const shown = host.querySelector<HTMLButtonElement>('.main-view-tab.active .main-view-tab-select')
    expect(shown).not.toBeNull()
    expect(document.activeElement).toBe(shown)
  })

  it('moves focus to the tab shown next when a focused close button closes its document', () => {
    openDocs()
    const closeRecap = host.querySelector<HTMLButtonElement>('[aria-label="Close Recap"]')!
    closeRecap.focus()
    act(() => closeRecap.click())
    expect(documentLabels()).toEqual(['Notes', 'Plan'])
    expect(document.activeElement).toBe(host.querySelector('.main-view-tab.active .main-view-tab-select'))
  })

  it('scrolls the strip to a document shown from elsewhere, without taking focus', () => {
    openDocs()
    const strip = host.querySelector<HTMLElement>('.main-view-tabs')!
    const elsewhere = document.createElement('button')
    document.body.append(elsewhere)
    elsewhere.focus()
    // The strip shows 0–100px; the Notes tab sits at 200–260px, beyond its right edge.
    strip.getBoundingClientRect = () => ({ left: 0, right: 100, top: 0, bottom: 30, width: 100, height: 30, x: 0, y: 0, toJSON: () => ({}) })
    tabButton('Notes').parentElement!.getBoundingClientRect = () => ({ left: 200, right: 260, top: 0, bottom: 30, width: 60, height: 30, x: 200, y: 0, toJSON: () => ({}) })
    const notes = useAppStore.getState().documentTabs.find((tab) => tab.title === 'Notes')!
    act(() => useAppStore.getState().setActiveDocumentTab(notes.id))
    expect(strip.scrollLeft).toBe(160)
    expect(document.activeElement).toBe(elsewhere)
  })
})
