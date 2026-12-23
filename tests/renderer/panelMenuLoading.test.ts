// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MainViewTabs } from '../../src/renderer/components/MainViewTabs'
import { ProfileSwitcher } from '../../src/renderer/components/profiles/ProfileSwitcher'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { openNativeTab, useNativeBrowserStore } from '../../src/renderer/stores/nativeBrowserStore'
import type { NativeBrowserApi, NativeBrowserState } from '../../src/shared/nativeBrowser'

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

const text = (node: Element | null | undefined) => node?.textContent?.trim()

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
      openedSurfaceKinds: ['git'], projectTerminalTabs: [], mainView: 'git', mainAreaOpen: true, documentTabs: []
    })
    act(() => root.render(createElement(MainViewTabs)))
    act(() => host.querySelector<HTMLButtonElement>('.main-view-tab-add')!.click())
  }
  afterEach(() => useComputersStore.setState(initialComputers, true))

  it.each([
    ['Local terminal', 'projectTerminalTabs', { ownerThreadId: REMOTE, local: true }],
    ['New terminal', 'projectTerminalTabs', { ownerThreadId: REMOTE }]
  ] as const)('"%s" adds a tab of the thread that runs where it says', (label, list, expected) => {
    openMenu(REMOTE)
    act(() => row(label).click())
    const tabs = useAppStore.getState()[list] as Array<{ local?: true }>
    expect(tabs).toEqual([expect.objectContaining(expected)])
    if (!('local' in expected)) expect(tabs[0]).not.toHaveProperty('local')
  })

  it('offers that computer\'s Browser, never a new browser tab here', () => {
    openMenu(REMOTE)
    const labels = rows().map((item) => text(item.querySelector('.surface-menu-row-label')))
    expect(labels).not.toContain('New browser tab')
    expect(row('Browser').title).toBe('Browser on Mac mini')
    act(() => row('Browser').click())
    expect(useAppStore.getState()).toMatchObject({ mainView: 'browser' })
    expect(useAppStore.getState().openedSurfaceKinds).toContain('browser')
  })
})

describe('the native browser tabs of a thread of this computer', () => {
  const THREAD = 'thread-local'
  // Main's side, as far as the strip sees it: tabs live there, the window mirrors what main answers.
  let state: NativeBrowserState
  let calls: string[]
  beforeEach(() => {
    state = { profileId: useAppStore.getState().profileId, threadId: THREAD, tabs: [], selectedId: null }
    calls = []
    const tab = (id: string) => ({ id, url: '', title: '', loading: false, canGoBack: false, canGoForward: false })
    const api: NativeBrowserApi = {
      state: async () => state,
      open: async () => {
        const id = `tab-${state.tabs.length + 1}`
        calls.push(`open ${id}`)
        state = { ...state, tabs: [...state.tabs, tab(id)], selectedId: id }
        return state
      },
      select: async (_thread, id) => { calls.push(`select ${id}`); state = { ...state, selectedId: id }; return state },
      close: async (_thread, id) => {
        calls.push(`close ${id}`)
        const tabs = state.tabs.filter((entry) => entry.id !== id)
        state = { ...state, tabs, selectedId: tabs[0]?.id ?? null }
        return state
      },
      navigate: async () => {},
      history: async () => {},
      place: async () => {},
      onState: () => () => {}
    }
    ;(window as unknown as { mousse: unknown }).mousse = { nativeBrowser: api }
    useNativeBrowserStore.setState({ profileId: null, byThread: {} })
    useAppStore.setState({
      activeThreadId: THREAD,
      threads: [{ id: THREAD, projectId: null, name: 'T', startedAt: '2026-12-01T00:00:00.000Z' }] as never,
      openedSurfaceKinds: ['git'], projectTerminalTabs: [], mainView: 'git', mainAreaOpen: true, documentTabs: []
    })
  })
  afterEach(() => { delete (window as unknown as { mousse?: unknown }).mousse })

  it('drops a late answer from the previous profile even for the same thread id', async () => {
    const opening = openNativeTab(THREAD)
    useAppStore.setState({ profileId: 'other-profile' })
    expect(await opening).toBeUndefined()
    expect(useNativeBrowserStore.getState().byThread).toEqual({})
    useAppStore.setState({ profileId: state.profileId })
  })

  const stripTabs = () => [...host.querySelectorAll<HTMLElement>('.main-view-tab')]
  const label = (tab: HTMLElement) => text(tab.querySelector('.main-view-tab-label'))
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

  it('opens each "New browser tab" in main, selects the strip tab main selected, and closes it there', async () => {
    act(() => root.render(createElement(MainViewTabs)))
    for (let i = 0; i < 2; i++) {
      act(() => host.querySelector<HTMLButtonElement>('.main-view-tab-add')!.click())
      const add = [...document.querySelectorAll<HTMLButtonElement>('.surface-menu-popover [role="menuitem"]')].find((item) => text(item.querySelector('.surface-menu-row-label')) === 'New browser tab')!
      act(() => add.click())
      await settle()
    }
    expect(calls).toEqual(['open tab-1', 'open tab-2'])
    expect(useAppStore.getState().mainView).toBe('browser')
    expect(stripTabs().map((tab) => [label(tab), tab.classList.contains('active')])).toEqual([
      ['New tab', false], ['New tab', true], ['Changes', false]
    ])
    await act(async () => stripTabs()[0].querySelector<HTMLButtonElement>('.main-view-tab-select')!.click())
    await settle()
    expect(calls.at(-1)).toBe('select tab-1')
    expect(stripTabs()[0].classList.contains('active')).toBe(true)
    await act(async () => stripTabs()[0].querySelector<HTMLButtonElement>('.main-view-tab-close')!.click())
    await settle()
    expect(calls.at(-1)).toBe('close tab-1')
    expect(stripTabs().map(label)).toEqual(['New tab', 'Changes'])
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
