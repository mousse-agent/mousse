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
const { adoptIncognitoDraft, discardIncognitoContents, leaveIncognitoDraft } = await import('../../src/renderer/lib/incognitoDrafts')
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
let discardIncognito: ReturnType<typeof vi.fn>
const last = () => useAppStore.getState().browserTabs.at(-1)!
const ids = () => useAppStore.getState().browserTabs.map((entry) => entry.id)
/** Shows a new chat with Incognito on (`showIncognitoDraft`) and returns its key. */
const showDraft = (): string => {
  const workspace = workspaceWithIncognito({ worktreeEnabled: false }, true)
  act(() => { useAppStore.setState({ activeThreadId: null }) })
  act(() => { useAppStore.getState().showIncognitoDraft({ key: workspace.incognitoDraft! }, workspace) })
  return workspace.incognitoDraft!
}

beforeEach(() => {
  discardIncognito = vi.fn(async () => undefined)
  const browser = { discardIncognito }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({ browser } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? new Proxy({}, { get: (_t, name) => (String(name).startsWith('on') ? () => () => undefined : async () => undefined) })
  })
  useAppStore.setState({
    profileId: 'prf_tabs', threads: [incognito, second, plain], activeThreadId: 'inc', sidebarMode: 'projects',
    browserTabs: [PINNED], browserActiveTabByThread: {}, composerWorkspaceDrafts: {}, composerDrafts: {}, openedSurfaceKinds: [], incognitoSessions: {},
    incognitoDraft: null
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

  it('carried from the new chat to the chat its send makes, and cleared when the chat is discarded', async () => {
    const draftKey = showDraft()
    act(() => { openSurface('browser') })
    const drafted = last()
    // Owned and named by the new chat's own draft key (and a random part), never by a thread's id or the blank's key.
    expect(draftKey).toMatch(/^incognito-draft-[0-9a-f-]{36}$/)
    expect(drafted.ownerThreadId).toBe(draftKey)
    expect(drafted.incognitoKey).toMatch(new RegExp(`^${draftKey}\\.[0-9a-f]{24}$`))
    act(() => { adoptIncognitoDraft(draftKey, { id: 'made-inc', incognito: true }) })
    expect(useAppStore.getState().browserTabs.find((entry) => entry.id === drafted.id)?.ownerThreadId).toBe('made-inc')
    expect(useAppStore.getState().incognitoDraft).toBeNull()
    // A tab the chat opens later browses in the same session: a sign-in before the send stays.
    act(() => { useAppStore.setState({ activeThreadId: 'made-inc', threads: [incognito, plain, thread('made-inc', { incognito: true, localOnly: true })], composerWorkspaceDrafts: {} }) })
    act(() => { openSurface('browser', true) })
    expect(last().incognitoKey).toBe(drafted.incognitoKey)
    act(() => { discardIncognitoContents('made-inc') })
    expect(ids()).toEqual(['pinned'])
    expect(discardIncognito).toHaveBeenCalledWith([drafted.incognitoKey])
  })
})

// A new chat's browser session is its key's: it goes with the key (to the chat its send makes, or cleared), even with no
// tab left, and the next new chat starts with a session of its own.
describe("a new incognito chat's browser session", () => {
  it('is cleared when the draft ends, though its last tab was closed', () => {
    const key = showDraft()
    act(() => { openSurface('browser') })
    const signedIn = last()
    act(() => { useAppStore.getState().closeBrowserTab(signedIn.id) })
    expect(ids()).toEqual(['pinned'])
    act(() => { leaveIncognitoDraft() })
    expect(discardIncognito).toHaveBeenCalledWith([signedIn.incognitoKey])
    expect(useAppStore.getState().incognitoSessions[key]).toBeUndefined()
  })

  it('goes to the chat its send makes, though its last tab was closed; the next new chat starts with a new one', () => {
    const key = showDraft()
    act(() => { openSurface('browser') })
    const signedIn = last()
    act(() => { useAppStore.getState().closeBrowserTab(signedIn.id) })
    act(() => { adoptIncognitoDraft(key, { id: 'made-inc', incognito: true }) })
    expect(useAppStore.getState().incognitoSessions).toEqual({ 'made-inc': signedIn.incognitoKey })
    const next = showDraft()
    act(() => { openSurface('browser') })
    expect(last().ownerThreadId).toBe(next)
    expect(last().incognitoKey?.startsWith(`${next}.`)).toBe(true)
    expect(last().incognitoKey).not.toBe(signedIn.incognitoKey)
    expect(discardIncognito).not.toHaveBeenCalled()
  })
})

describe('an incognito chat taken back by Undo', () => {
  it('browses in a new session: the one discarded with it is never used again', async () => {
    act(() => { openSurface('browser') })
    const first = last()
    act(() => { discardIncognitoContents('inc') })
    expect(discardIncognito).toHaveBeenCalledWith([first.incognitoKey])
    act(() => { openSurface('browser') })
    const again = last()
    expect(again.ownerThreadId).toBe('inc')
    expect(again.incognitoKey).toMatch(/^inc\.[0-9a-f]{24}$/)
    expect(again.incognitoKey).not.toBe(first.incognitoKey)
    expect(browserTabPartition('prf_tabs', again)).not.toBe(browserTabPartition('prf_tabs', first))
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

  it('moves and drops only the tabs made under Incognito: an ordinary tab of the window stays', () => {
    const draftKey = showDraft()
    act(() => { openSurface('browser', true) })
    const under = last()
    expect(under.incognitoKey).toBeTruthy()
    act(() => { adoptIncognitoDraft(draftKey, { id: 'made-inc', incognito: true }) })
    const owners = Object.fromEntries(useAppStore.getState().browserTabs.map((entry) => [entry.id, entry.ownerThreadId]))
    expect(owners.pinned).toBeNull()
    expect(owners[under.id]).toBe('made-inc')

    const next = showDraft()
    act(() => { openSurface('browser', true) })
    const again = last()
    act(() => { leaveIncognitoDraft() })
    expect(useAppStore.getState().incognitoDraft).toBeNull()
    expect(ids()).toContain('pinned')
    expect(ids()).not.toContain(again.id)
    expect(again.incognitoKey?.startsWith(`${next}.`)).toBe(true)
    expect(discardIncognito).toHaveBeenCalledWith([again.incognitoKey])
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
      browser: { discardIncognito },
      threads: { showNone: vi.fn(async () => undefined), select: vi.fn(async () => undefined), focus: vi.fn(async () => undefined) },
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
      browserTabs: [PINNED, tab('own', 'inc', 'https://bank.example/statement', { incognitoKey: 'inc.0123456789abcdef' })],
      browserActiveTabByThread: { inc: 'own', plain: 'pinned' }
    })
    await mount()
    expect(shownTabs()).not.toContain('pinned')
    expect(host.querySelector('webview[data-browser-tab-id="own"]')?.getAttribute('partition')).toMatch(/^mousse-incognito-/)
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Browser menu"]')?.click() })
    expect(host.textContent).not.toContain('Keep tab in every thread')
    // DevTools keeps its settings in a file on disk, even for an in-memory session: an incognito tab never offers it.
    expect(document.body.textContent).toContain('Hard reload')
    expect(document.body.textContent).not.toContain('DevTools')

    act(() => { root.unmount() })
    root = createRoot(host)
    act(() => { useAppStore.setState({ activeThreadId: 'plain' }) })
    await mount()
    expect(shownTabs()).toContain('pinned')
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Browser menu"]')?.click() })
    expect(document.body.textContent).toContain('DevTools')
  })

  // Incognito turned on in an existing empty thread: the composer moves to a draft key of its own, and the thread, its
  // ordinary tab, its draft and what the window saves of them stay as they were (hidden meanwhile, back after).
  it('turned on in an empty ordinary thread, browses apart from it and leaves its tab, draft and saved records as they were', async () => {
    const { turnIncognitoOn, turnIncognitoOffHere } = await import('../../src/renderer/lib/threadActions')
    const { incognitoTabOwner, tabShownIn } = await import('../../src/renderer/lib/incognitoTabs')
    const profileId = 'prf_empty_flow'
    act(() => { useAppStore.getState().activateProfile(profileId) })
    const empty = thread('empty', { name: 'New Chat', startedAt: undefined })
    const ordinary = tab('ordinary', 'empty', 'https://mail.example/inbox')
    const emptyWorkspace = { projectId: 'p1', worktreeEnabled: false }
    act(() => {
      useAppStore.setState({
        threads: [plain, empty], activeThreadId: 'empty', browserTabs: [PINNED, ordinary], browserActiveTabByThread: { empty: 'ordinary' },
        composerDrafts: { empty: 'an ordinary draft' }, composerWorkspaceDrafts: { empty: emptyWorkspace },
        mainView: 'browser', mainAreaOpen: true, openedSurfaceKinds: ['browser']
      })
    })
    const saved = () => JSON.parse(window.localStorage.getItem(`mousse-profile-${profileId}-workspace`) ?? '{}') as {
      browserTabs?: BrowserTabState[]; composerDrafts?: Record<string, string>; browserActiveTabByThread?: Record<string, string>; composerWorkspaceDrafts?: Record<string, unknown>
    }
    const ordinaryPartition = browserTabPartition(profileId, ordinary)
    expect(ordinaryPartition).toMatch(/^persist:/)

    // On: a new chat under its own draft key; the empty thread keeps its id, draft and tab.
    act(() => { turnIncognitoOn('empty') })
    const state = useAppStore.getState()
    expect(state.activeThreadId).toBeNull()
    expect(state.incognitoDraft).toMatchObject({ from: 'empty' })
    const blank = state.composerWorkspaceDrafts[state.incognitoDraft!.key]!
    expect(blank).toMatchObject({ incognito: true, incognitoDraft: state.incognitoDraft!.key })
    expect(blank.incognitoDraft).toMatch(/^incognito-draft-/)
    expect(state.composerWorkspaceDrafts.__blank__).toBeUndefined()
    expect(state.composerWorkspaceDrafts.empty).toEqual(emptyWorkspace)
    expect(state.composerDrafts.empty).toBe('an ordinary draft')
    expect(state.browserTabs.find((entry) => entry.id === 'ordinary')).toEqual(ordinary)

    // Browse: the ordinary tab is neither shown nor taken; a tab of the draft's own session opens instead.
    act(() => { openSurface('browser') })
    const own = last()
    expect(own.id).not.toBe('ordinary')
    expect(own.incognitoKey?.startsWith(`${blank.incognitoDraft}.`)).toBe(true)
    const shown = useAppStore.getState().browserTabs.filter((entry) => tabShownIn(entry, null, incognitoTabOwner(useAppStore.getState())))
    expect(shown.map((entry) => entry.id)).toEqual([own.id])
    await mount()
    // No page of the profile's saved session is drawn: nothing can browse there while Incognito is on.
    const partitions = [...host.querySelectorAll('webview')].map((webview) => webview.getAttribute('partition'))
    expect(partitions).toEqual([browserTabPartition(profileId, own)])
    expect(partitions[0]).toMatch(/^mousse-incognito-prf_empty_flow--incognito-draft-/)
    // Meanwhile the window still saves the thread's tab, selection and draft, and nothing of Incognito.
    expect(saved().browserTabs?.map((entry) => entry.id)).toEqual(['pinned', 'ordinary'])
    expect(saved().browserActiveTabByThread?.empty).toBe('ordinary')
    expect(saved().composerDrafts?.empty).toBe('an ordinary draft')
    expect(JSON.stringify(saved())).not.toContain('mousse-incognito')
    expect(JSON.stringify(saved())).not.toContain(blank.incognitoDraft!)

    // Off: what it held goes first, its page at once with its session; the thread comes back as it was.
    await act(async () => { await turnIncognitoOffHere() })
    expect(host.querySelector(`webview[data-browser-tab-id="${own.id}"]`)).toBeNull()
    expect(discardIncognito).toHaveBeenCalledWith([own.incognitoKey])
    const after = useAppStore.getState()
    expect(after.activeThreadId).toBe('empty')
    expect(after.browserTabs.map((entry) => entry.id)).toEqual(['pinned', 'ordinary'])
    expect(after.composerDrafts.empty).toBe('an ordinary draft')
    expect(after.composerWorkspaceDrafts.empty).toEqual(emptyWorkspace)
    expect(after.incognitoDraft).toBeNull()
    expect(after.composerWorkspaceDrafts[blank.incognitoDraft!]).toBeUndefined()
    expect(saved().browserTabs?.find((entry) => entry.id === 'ordinary')).toEqual(ordinary)
    expect(JSON.stringify(saved())).not.toContain(own.id)
  })

  it('registers the new chat\'s tab only once its send gives it a chat, without loading it again', async () => {
    const draftKey = showDraft()
    useAppStore.setState({
      browserTabs: [tab('drafted', draftKey, 'https://bank.example/login', { incognitoKey: `${draftKey}.0123456789abcdef` })],
      browserActiveTabByThread: { [draftKey]: 'drafted' }
    })
    await mount()
    const webview = host.querySelector('webview[data-browser-tab-id="drafted"]') as HTMLElement & Record<string, unknown>
    Object.assign(webview, { getWebContentsId: () => 7, getURL: () => 'https://bank.example/login', getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false, setZoomFactor: () => {} })
    act(() => { webview.dispatchEvent(new Event('dom-ready')) })
    await act(async () => { await Promise.resolve() })
    expect(registerTab).not.toHaveBeenCalled()
    act(() => {
      useAppStore.setState({ threads: [incognito, plain, thread('made-inc', { incognito: true, localOnly: true })] })
      adoptIncognitoDraft(draftKey, { id: 'made-inc', incognito: true })
    })
    await act(async () => { await Promise.resolve() })
    expect(registerTab).toHaveBeenCalledWith(expect.objectContaining({ localTabId: 'drafted', threadId: 'made-inc' }))
    expect(host.querySelector('webview[data-browser-tab-id="drafted"]')).toBe(webview)
  })
})
