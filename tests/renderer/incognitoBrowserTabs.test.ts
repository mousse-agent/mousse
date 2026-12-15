// @vitest-environment jsdom
/**
 * An incognito chat's browser tabs (issue #3164): a tab opened while one is on screen is its own, in its own in-memory
 * session, carried to the chat a new chat's send makes and cleared with the chat; tabs kept in every thread are neither
 * shown nor offered there; no tab crosses the chat's boundary; only tabs made under Incognito move or go with it. An
 * ordinary chat's tabs and the tabs kept in every thread work as before.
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
const { browserTabPartition, clearedPartition, guestPartition } = await import('../../src/shared/browser/remoteTabs')

const at = '2026-12-15T10:00:00.000Z'
const thread = (id: string, over: Partial<Thread> = {}): Thread => ({ id, name: id, createdAt: at, updatedAt: at, order: 0, startedAt: at, ...over })
const incognito = thread('inc', { name: 'Secret plan', localOnly: true, incognito: true })
const second = thread('inc2', { name: 'Another secret', localOnly: true, incognito: true })
const plain = thread('plain', { name: 'Fix the build' })
const tab = (id: string, ownerThreadId: string | null, url: string, over: Partial<BrowserTabState> = {}): BrowserTabState =>
  ({ id, ownerThreadId, url, title: url, zoomFactor: 1, deviceToolbarOpen: false, devicePreset: 'responsive', ...over })
const PINNED = tab('pinned', null, 'https://docs.example/start')
const original = useAppStore.getState()
let clearIncognito: ReturnType<typeof vi.fn>
const last = () => useAppStore.getState().browserTabs.at(-1)!
const ids = () => useAppStore.getState().browserTabs.map((entry) => entry.id)

beforeEach(() => {
  clearIncognito = vi.fn(async () => undefined)
  const browser = { clearIncognito }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({ browser } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? new Proxy({}, { get: (_t, name) => (String(name).startsWith('on') ? () => () => undefined : async () => undefined) })
  })
  useAppStore.setState({
    profileId: 'prf_tabs', threads: [incognito, second, plain], activeThreadId: 'inc', sidebarMode: 'projects',
    browserTabs: [PINNED], browserActiveTabByThread: {}, composerWorkspaceDrafts: {}, composerDrafts: {}, openedSurfaceKinds: [], incognitoSessions: {}
  })
})

afterEach(() => {
  useAppStore.setState(original, true)
})

describe('an incognito chat\'s tabs browse in a session of their own', () => {
  it('in memory, apart from an ordinary tab\'s and from another incognito chat\'s', () => {
    act(() => { openSurface('browser') })
    const own = last()
    expect(own.ownerThreadId).toBe('inc')
    act(() => { useAppStore.setState({ activeThreadId: 'inc2' }) })
    act(() => { openSurface('browser') })
    const other = last()
    act(() => { useAppStore.setState({ activeThreadId: 'plain' }) })
    act(() => { openSurface('browser', true) })
    const ordinary = last()
    const partitions = [own, other, ordinary, PINNED].map((entry) => browserTabPartition('prf_tabs', entry))
    expect(partitions[0]).toMatch(/^mousse-incognito-/)
    expect(partitions[1]).toMatch(/^mousse-incognito-/)
    expect(new Set(partitions).size).toBe(3)
    expect(partitions[2]).toBe(partitions[3])
    expect(partitions[2]).toMatch(/^persist:/)
    // Main takes only this profile's incognito sessions, and never widens a malformed one to the saved session.
    expect(guestPartition('prf_tabs', partitions[0])).toEqual({ partition: partitions[0], incognitoKey: own.incognitoKey })
    expect(guestPartition('prf_tabs', 'mousse-incognito-prf_other--inc')).toBeUndefined()
    expect(guestPartition('prf_tabs', 'mousse-incognito-prf_tabs--../x')).toBeUndefined()
    // Clear cookies in an incognito tab clears its own session, never the profile's.
    expect(clearedPartition('prf_tabs', undefined, own.incognitoKey)).toBe(partitions[0])
  })

  it('carried from the blank new chat to the chat its send makes, and cleared when the chat is discarded', async () => {
    act(() => {
      useAppStore.setState({ activeThreadId: null, composerWorkspaceDrafts: { __blank__: workspaceWithIncognito({ worktreeEnabled: false }, true) } })
    })
    act(() => { openSurface('browser') })
    const drafted = last()
    expect(drafted.ownerThreadId).toBe(BLANK_INCOGNITO_OWNER)
    expect(drafted.incognitoKey).toMatch(/^draft-/)
    act(() => { useAppStore.getState().moveOwnedBrowserTabs(BLANK_INCOGNITO_OWNER, 'made-inc') })
    expect(useAppStore.getState().browserTabs.find((entry) => entry.id === drafted.id)?.ownerThreadId).toBe('made-inc')
    // A tab the chat opens later browses in the same session: a sign-in before the send stays.
    act(() => { useAppStore.setState({ activeThreadId: 'made-inc', threads: [incognito, plain, thread('made-inc', { incognito: true, localOnly: true })], composerWorkspaceDrafts: {} }) })
    act(() => { openSurface('browser', true) })
    expect(last().incognitoKey).toBe(drafted.incognitoKey)
    const { discardIncognitoContents } = await import('../../src/renderer/lib/incognitoDrafts')
    act(() => { discardIncognitoContents('made-inc') })
    expect(ids()).toEqual(['pinned'])
    expect(clearIncognito).toHaveBeenCalledWith(drafted.incognitoKey)
  })
})

describe('tabs kept in every thread', () => {
  it('are neither shown nor taken while an incognito chat is on screen; elsewhere they are, as before', () => {
    act(() => { useAppStore.getState().setActiveBrowserTab('inc', 'pinned') })
    act(() => { openSurface('browser') })
    // None of the chat's own to show, and the kept one is not: the chat opens its own.
    expect(useAppStore.getState().browserTabs.map((entry) => entry.ownerThreadId)).toEqual([null, 'inc'])
    act(() => { useAppStore.setState({ activeThreadId: 'plain', browserTabs: [PINNED] }) })
    act(() => { openSurface('browser') })
    expect(ids()).toEqual(['pinned'])
  })

  it('open a page\'s new tab in every thread, as before, even while an incognito chat is on screen', () => {
    act(() => { useAppStore.getState().openTabBeside('pinned', { url: 'https://docs.example/next', activate: false }) })
    expect(last()).toMatchObject({ url: 'https://docs.example/next', ownerThreadId: null })
    expect(last().incognitoKey).toBeUndefined()
  })
})

describe('the incognito boundary', () => {
  it('lets no tab cross it: an incognito tab is never kept in every thread or given away, and no ordinary tab comes in', () => {
    act(() => { openSurface('browser') })
    const own = last()
    act(() => { useAppStore.getState().updateBrowserTab(own.id, { ownerThreadId: null }) })
    act(() => { useAppStore.getState().updateBrowserTab(own.id, { ownerThreadId: 'plain' }) })
    act(() => { useAppStore.getState().updateBrowserTab('pinned', { ownerThreadId: 'inc' }) })
    const tabs = useAppStore.getState().browserTabs
    expect(tabs.find((entry) => entry.id === own.id)?.ownerThreadId).toBe('inc')
    expect(tabs.find((entry) => entry.id === 'pinned')?.ownerThreadId).toBeNull()
    // An ordinary thread's tab is kept in every thread, as before.
    act(() => { useAppStore.setState({ activeThreadId: 'plain' }) })
    act(() => { openSurface('browser', true) })
    const ordinary = last()
    act(() => { useAppStore.getState().updateBrowserTab(ordinary.id, { ownerThreadId: null }) })
    expect(useAppStore.getState().browserTabs.find((entry) => entry.id === ordinary.id)?.ownerThreadId).toBeNull()
  })

  it('moves and drops only the tabs made under Incognito: an ordinary tab of the same new chat stays with it', async () => {
    const draft = thread('empty', { name: 'New Chat', startedAt: undefined })
    act(() => { useAppStore.setState({ threads: [incognito, plain, draft], activeThreadId: 'empty', browserTabs: [PINNED] }) })
    act(() => { openSurface('browser', true) })
    const before = last()
    expect(before.incognitoKey).toBeUndefined()
    act(() => { useAppStore.setState({ composerWorkspaceDrafts: { empty: workspaceWithIncognito({ worktreeEnabled: false }, true) } }) })
    act(() => { openSurface('browser', true) })
    const under = last()
    expect(under.incognitoKey).toBeTruthy()
    act(() => { useAppStore.getState().moveOwnedBrowserTabs('empty', 'made-inc') })
    const owners = Object.fromEntries(useAppStore.getState().browserTabs.map((entry) => [entry.id, entry.ownerThreadId]))
    expect(owners[before.id]).toBe('empty')
    expect(owners[under.id]).toBe('made-inc')

    act(() => { openSurface('browser', true) })
    const again = last()
    const { turnIncognitoOff } = await import('../../src/renderer/lib/incognitoDrafts')
    act(() => { turnIncognitoOff('empty') })
    expect(ids()).toContain(before.id)
    expect(ids()).not.toContain(again.id)
  })
})

describe('the browser panel in an incognito chat', () => {
  let root: Root
  let host: HTMLElement
  let registerTab: ReturnType<typeof vi.fn>

  beforeEach(() => {
    registerTab = vi.fn(async () => ({ uiTabId: 'ui' }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      platformRequest: { request: vi.fn(async () => ({ allowed: false, pending: [] })) },
      browser: { clearIncognito },
      inAppBrowser: { registerTab, onState: () => () => {}, onTabCommand: () => () => {}, setTabOwner: vi.fn(async () => undefined) }
    }
    useAppStore.setState({ mainView: 'browser', mainAreaOpen: true, openedSurfaceKinds: ['browser'], turnStates: {} })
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
  }
  const shownTabs = () => [...host.querySelectorAll('webview')].map((webview) => webview.getAttribute('data-browser-tab-id'))

  it('shows no tab kept in every thread, nor offers keeping its own in every thread; an ordinary chat shows the kept one', async () => {
    useAppStore.setState({
      browserTabs: [PINNED, tab('own', 'inc', 'https://bank.example/statement', { incognitoKey: 'inc' })],
      browserActiveTabByThread: { inc: 'own', plain: 'pinned' }
    })
    await mount()
    expect(shownTabs()).not.toContain('pinned')
    expect(host.querySelector('webview[data-browser-tab-id="own"]')?.getAttribute('partition')).toMatch(/^mousse-incognito-/)
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Browser menu"]')?.click() })
    expect(host.textContent).not.toContain('Keep tab in every thread')

    act(() => { root.unmount() })
    root = createRoot(host)
    act(() => { useAppStore.setState({ activeThreadId: 'plain' }) })
    await mount()
    expect(shownTabs()).toContain('pinned')
  })

  it('registers the blank new chat\'s tab only once its send gives it a chat, without loading it again', async () => {
    useAppStore.setState({
      activeThreadId: null, composerWorkspaceDrafts: { __blank__: workspaceWithIncognito({ worktreeEnabled: false }, true) },
      browserTabs: [tab('drafted', BLANK_INCOGNITO_OWNER, 'https://bank.example/login', { incognitoKey: 'draft-1' })],
      browserActiveTabByThread: { __standalone__: 'drafted' }
    })
    await mount()
    const webview = host.querySelector('webview[data-browser-tab-id="drafted"]') as HTMLElement & Record<string, unknown>
    Object.assign(webview, { getWebContentsId: () => 7, getURL: () => 'https://bank.example/login', getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {} })
    act(() => { webview.dispatchEvent(new Event('dom-ready')) })
    await act(async () => { await Promise.resolve() })
    expect(registerTab).not.toHaveBeenCalled()
    act(() => {
      useAppStore.setState({ threads: [incognito, plain, thread('made-inc', { incognito: true, localOnly: true })] })
      useAppStore.getState().moveOwnedBrowserTabs(BLANK_INCOGNITO_OWNER, 'made-inc')
    })
    await act(async () => { await Promise.resolve() })
    expect(registerTab).toHaveBeenCalledWith(expect.objectContaining({ localTabId: 'drafted', threadId: 'made-inc' }))
    expect(host.querySelector('webview[data-browser-tab-id="drafted"]')).toBe(webview)
  })
})
