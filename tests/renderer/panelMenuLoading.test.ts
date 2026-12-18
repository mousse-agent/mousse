// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MainViewTabs } from '../../src/renderer/components/MainViewTabs'
import { ProfileSwitcher } from '../../src/renderer/components/profiles/ProfileSwitcher'
import { useAppStore } from '../../src/renderer/stores/appStore'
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
      openedSurfaceKinds: ['git'], projectTerminalTabs: [], browserTabs: [], mainView: 'git', mainAreaOpen: true, documentTabs: []
    })
    act(() => root.render(createElement(MainViewTabs)))
    act(() => host.querySelector<HTMLButtonElement>('.main-view-tab-add')!.click())
  }
  afterEach(() => useComputersStore.setState(initialComputers, true))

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
