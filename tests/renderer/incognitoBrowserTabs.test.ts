// @vitest-environment jsdom
/**
 * An incognito chat's browser tabs (issue #3164): a tab opened while one is on screen is its own, never one kept in
 * every thread; its tabs are never saved and close when it is discarded; a tab kept in every thread takes none of its
 * pages. An ordinary chat's tabs and the tabs kept in every thread work as before.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserTabState, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { openSurface } = await import('../../src/renderer/lib/surfaces')
const { workspaceWithIncognito } = await import('../../src/renderer/lib/newThread')
const { BLANK_INCOGNITO_OWNER } = await import('../../src/renderer/lib/incognitoTabs')

const at = '2026-12-15T10:00:00.000Z'
const thread = (id: string, over: Partial<Thread> = {}): Thread => ({ id, name: id, createdAt: at, updatedAt: at, order: 0, startedAt: at, ...over })
const incognito = thread('inc', { name: 'Secret plan', localOnly: true, incognito: true })
const plain = thread('plain', { name: 'Fix the build' })
const tab = (id: string, ownerThreadId: string | null, url: string): BrowserTabState =>
  ({ id, ownerThreadId, url, title: url, zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive' })
const PINNED = tab('pinned', null, 'https://docs.example/start')
const original = useAppStore.getState()
const owners = () => useAppStore.getState().browserTabs.map((entry) => [entry.url, entry.ownerThreadId])

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({}, {
    get: () => new Proxy({}, { get: (_target, key) => (String(key).startsWith('on') ? () => () => undefined : async () => undefined) })
  })
  useAppStore.setState({
    profileId: 'prf_tabs', threads: [incognito, plain], activeThreadId: 'inc', sidebarMode: 'projects',
    browserTabs: [PINNED], browserActiveTabByThread: {}, composerWorkspaceDrafts: {}, composerDrafts: {}, openedSurfaceKinds: []
  })
})

afterEach(() => {
  useAppStore.setState(original, true)
})

describe('a tab opened while an incognito chat is on screen', () => {
  it('is the chat\'s own, by New tab and by a link in it; in an ordinary chat a new tab is that thread\'s, as before', async () => {
    act(() => { openSurface('browser', true) })
    const { routeLink } = await import('../../src/renderer/utils/chatLinks')
    act(() => { routeLink('https://bank.example/statement') })
    expect(owners()).toEqual([['https://docs.example/start', null], ['about:blank', 'inc'], ['https://bank.example/statement', 'inc']])

    act(() => { useAppStore.setState({ activeThreadId: 'plain', browserTabs: [PINNED] }) })
    act(() => { openSurface('browser', true) })
    expect(owners()).toEqual([['https://docs.example/start', null], ['about:blank', 'plain']])
  })

  it('is the blank new chat\'s own while Incognito is on in it, shown there, and the chat its send makes takes it', async () => {
    act(() => {
      useAppStore.setState({ activeThreadId: null, composerWorkspaceDrafts: { __blank__: workspaceWithIncognito({ worktreeEnabled: false }, true) } })
    })
    act(() => { openSurface('browser', true) })
    const opened = useAppStore.getState().browserTabs.at(-1)!
    expect(opened.ownerThreadId).toBe(BLANK_INCOGNITO_OWNER)
    expect(useAppStore.getState().browserActiveTabByThread.__standalone__).toBe(opened.id)
    // A link opened there too, never in a tab kept in every thread.
    const { routeLink } = await import('../../src/renderer/utils/chatLinks')
    act(() => { routeLink('https://bank.example/statement') })
    expect(useAppStore.getState().browserTabs.at(-1)).toMatchObject({ url: 'https://bank.example/statement', ownerThreadId: BLANK_INCOGNITO_OWNER })
    act(() => { useAppStore.getState().moveOwnedBrowserTabs(BLANK_INCOGNITO_OWNER, 'made-inc') })
    expect(useAppStore.getState().browserTabs.filter((entry) => entry.ownerThreadId === 'made-inc').map((entry) => entry.id)).toContain(opened.id)
    // The tab it showed last (the link's) is the one the chat shows.
    const linked = useAppStore.getState().browserTabs.find((entry) => entry.url === 'https://bank.example/statement')!
    expect(useAppStore.getState().browserActiveTabByThread['made-inc']).toBe(linked.id)
  })

  it('opened by a page of a tab kept in every thread is the chat\'s own; elsewhere it is kept in every thread, as before', () => {
    act(() => { useAppStore.getState().setActiveBrowserTab('plain', 'pinned') })
    act(() => { useAppStore.getState().openTabBeside('pinned', { url: 'https://bank.example/login', activate: true }) })
    const fromIncognito = useAppStore.getState().browserTabs.find((entry) => entry.url === 'https://bank.example/login')!
    expect(fromIncognito.ownerThreadId).toBe('inc')
    expect(useAppStore.getState().browserActiveTabByThread.inc).toBe(fromIncognito.id)
    // The ordinary thread still shows the kept tab.
    expect(useAppStore.getState().browserActiveTabByThread.plain).toBe('pinned')

    act(() => { useAppStore.setState({ activeThreadId: 'plain' }) })
    act(() => { useAppStore.getState().openTabBeside('pinned', { url: 'https://docs.example/next', activate: false }) })
    expect(useAppStore.getState().browserTabs.find((entry) => entry.url === 'https://docs.example/next')?.ownerThreadId).toBeNull()
  })
})

describe('an incognito chat\'s tabs', () => {
  let profile = 0
  const activate = () => {
    const profileId = `incognito-tabs-${++profile}`
    act(() => { useAppStore.getState().activateProfile(profileId) })
    return () => window.localStorage.getItem(`mousse-profile-${profileId}-workspace`) ?? ''
  }

  it('are never saved, nor the blank new chat\'s; the kept tabs and an ordinary thread\'s are', () => {
    const saved = activate()
    act(() => {
      useAppStore.setState({
        threads: [incognito, plain], activeThreadId: 'plain',
        composerWorkspaceDrafts: { __blank__: workspaceWithIncognito({ worktreeEnabled: false }, true) },
        browserTabs: [PINNED, tab('own', 'inc', 'https://bank.example/statement'), tab('blank', BLANK_INCOGNITO_OWNER, 'https://bank.example/blank'), tab('work', 'plain', 'https://ci.example/run')]
      })
    })
    expect(saved()).toContain('docs.example/start')
    expect(saved()).toContain('ci.example/run')
    expect(saved()).not.toContain('bank.example')
    // A blank new chat's incognito tab left behind is never written, even once its draft no longer has Incognito on.
    act(() => { useAppStore.setState({ composerWorkspaceDrafts: { __blank__: { worktreeEnabled: false } } }) })
    expect(saved()).toContain('docs.example/start')
    expect(saved()).not.toContain('bank.example/blank')
  })

  it('close when the chat is discarded: left, or a new chat with Incognito turned off; the kept tabs stay', async () => {
    const { discardIncognitoContents, turnIncognitoOff } = await import('../../src/renderer/lib/incognitoDrafts')
    act(() => {
      useAppStore.setState({
        activeThreadId: null,
        composerWorkspaceDrafts: { __blank__: workspaceWithIncognito({ worktreeEnabled: false }, true) },
        browserTabs: [PINNED, tab('own', 'inc', 'https://bank.example/statement'), tab('blank', BLANK_INCOGNITO_OWNER, 'https://bank.example/blank')],
        browserActiveTabByThread: { inc: 'own', __standalone__: 'blank' }
      })
    })
    act(() => { turnIncognitoOff(null) })
    expect(useAppStore.getState().browserTabs.map((entry) => entry.id)).toEqual(['pinned', 'own'])
    expect(useAppStore.getState().browserActiveTabByThread.__standalone__).toBe('pinned')
    act(() => { discardIncognitoContents('inc') })
    expect(useAppStore.getState().browserTabs.map((entry) => entry.id)).toEqual(['pinned'])
  })
})

describe('a tab kept in every thread, shown in an incognito chat', () => {
  it('notes none of the pages it shows there; in an ordinary chat it does, as before', () => {
    act(() => { useAppStore.getState().updateBrowserTab('pinned', { url: 'https://bank.example/statement', title: 'Statement', zoomFactor: 1.2 }) })
    const kept = () => useAppStore.getState().browserTabs.find((entry) => entry.id === 'pinned')!
    expect(kept().url).toBe('https://docs.example/start')
    expect(kept().zoomFactor).toBe(1.2)
    act(() => { useAppStore.setState({ activeThreadId: 'plain' }) })
    act(() => { useAppStore.getState().updateBrowserTab('pinned', { url: 'https://docs.example/next', title: 'Next' }) })
    expect(kept().url).toBe('https://docs.example/next')
  })

  describe('in the browser panel', () => {
    let root: Root
    let host: HTMLElement
    let loadURL: ReturnType<typeof vi.fn>
    let tabCommand: ((command: unknown) => void) | undefined

    beforeEach(() => {
      tabCommand = undefined
      ;(window as unknown as { mousse: unknown }).mousse = {
        platformRequest: { request: vi.fn(async () => ({ allowed: false, pending: [] })) },
        inAppBrowser: {
          registerTab: vi.fn(async () => ({ uiTabId: 'ui' })), onState: () => () => {},
          onTabCommand: (listener: (command: unknown) => void) => { tabCommand = listener; return () => { tabCommand = undefined } }
        }
      }
      useAppStore.setState({ mainView: 'browser', mainAreaOpen: true, openedSurfaceKinds: ['browser'], browserActiveTabByThread: { inc: 'pinned', plain: 'pinned' }, turnStates: {} })
      host = document.body.appendChild(document.createElement('div'))
      root = createRoot(host)
    })

    afterEach(() => {
      act(() => root.unmount())
      host.remove()
    })

    const mount = async () => {
      const { BrowserPanel } = await import('../../src/renderer/components/BrowserPanel')
      act(() => root.render(createElement(BrowserPanel)))
      await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve() })
      const webview = host.querySelector('webview[data-browser-tab-id="pinned"]') as HTMLElement & Record<string, unknown>
      loadURL = vi.fn(async () => undefined)
      Object.assign(webview, { loadURL, getURL: () => PINNED.url, getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {}, getWebContentsId: () => 7 })
      act(() => { webview.dispatchEvent(new Event('dom-ready')) })
      await act(async () => { await Promise.resolve() })
    }
    const goTo = async (address: string) => {
      const input = host.querySelector<HTMLInputElement>('input[aria-label="Browser address"]')!
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, address)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { input.closest('form')!.requestSubmit() })
    }

    it('opens an address typed there in a tab of the chat\'s own, and leaves the kept tab where it was', async () => {
      await mount()
      await goTo('https://bank.example/statement')
      expect(loadURL).not.toHaveBeenCalled()
      expect(owners()).toEqual([['https://docs.example/start', null], ['https://bank.example/statement', 'inc']])
    })

    it('opens a page main stopped in the kept tab in a tab of the chat\'s own', async () => {
      await mount()
      act(() => { tabCommand?.({ kind: 'incognito-open', url: 'https://bank.example/login' }) })
      expect(owners()).toEqual([['https://docs.example/start', null], ['https://bank.example/login', 'inc']])
    })

    it('in an ordinary chat, goes to an address typed there, as before', async () => {
      act(() => { useAppStore.setState({ activeThreadId: 'plain' }) })
      await mount()
      await goTo('https://docs.example/next')
      expect(loadURL).toHaveBeenCalledWith('https://docs.example/next')
      expect(owners()).toEqual([['https://docs.example/start', null]])
    })
  })
})
