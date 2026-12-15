// @vitest-environment jsdom
/**
 * Nothing of an incognito chat (issue #3164) outlives it in this window: the workspace never writes what is kept for
 * one, even once its row is gone; its deletion drops what memory holds; a search answered before it was deleted shows
 * no hit for it; New chat starts with Incognito off; and New incognito chat says why it makes nothing with a service
 * too old for it, from the menu too.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Thread, ThreadSearchResult } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const toasts = vi.hoisted(() => [] as Array<{ message: string }>)
vi.mock('../../src/renderer/components/ui/Toast', async (actual) => ({
  ...(await actual<object>()),
  showToast: (input: { message: string }) => { toasts.push(input); return toasts.length }
}))

const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { workspaceWithIncognito } = await import('../../src/renderer/lib/newThread')

const at = '2026-12-15T10:00:00.000Z'
const thread = (id: string, over: Partial<Thread> = {}): Thread => ({ id, name: id, createdAt: at, updatedAt: at, order: 0, startedAt: at, ...over })
const incognito = thread('inc', { name: 'Secret plan', localOnly: true, incognito: true })
const other = thread('other', { name: 'Fix the build' })
const original = useAppStore.getState()

afterEach(() => {
  useAppStore.setState(original, true)
  toasts.length = 0
})

describe('the workspace an incognito chat leaves', () => {
  let profile = 0
  const saved = (profileId: string) => JSON.parse(window.localStorage.getItem(`mousse-profile-${profileId}-workspace`) ?? '{}') as Record<string, unknown>

  it('never holds its drafts, queued edits or browser chips, and its deletion drops them from memory too', () => {
    const profileId = `incognito-workspace-${++profile}`
    act(() => { useAppStore.getState().activateProfile(profileId) })
    const element = { id: 'e1', url: 'https://bank.example', tagName: 'div', selector: '#balance', text: 'Balance 1,234', outerHTML: '<div id="balance">Balance 1,234</div>' }
    act(() => {
      useAppStore.setState({
        threads: [incognito, other],
        composerDrafts: { inc: 'a secret follow-up', other: 'kept draft' },
        queueEditDrafts: { inc: { itemId: 'q1', width: null, base: 'secret queued', draft: 'secret queued, edited' } },
        browserElementAttachmentsByThread: { inc: [element as never], other: [] },
        panelByThread: { inc: { kind: 'files' } as never }
      })
    })
    const text = () => JSON.stringify(saved(profileId))
    expect(text()).toContain('kept draft')
    for (const secret of ['a secret follow-up', 'secret queued', 'Balance 1,234', '"inc"']) expect(text()).not.toContain(secret)

    // Deleted: the row goes, and what memory held for it goes too.
    act(() => { useAppStore.setState({ threads: [other] }) })
    const state = useAppStore.getState()
    expect(state.composerDrafts.inc).toBeUndefined()
    expect(state.queueEditDrafts.inc).toBeUndefined()
    expect(state.browserElementAttachmentsByThread.inc).toBeUndefined()
    // A late draft under its id (the composer giving back what was typed) is still known as incognito, and never written.
    act(() => { useAppStore.getState().setComposerDraft('inc', 'typed just before it went') })
    act(() => { useAppStore.getState().setLastNewThreadProjectId(null) })
    expect(text()).not.toContain('typed just before it went')
    expect(text()).toContain('kept draft')
  })
})

describe('a search answered before an incognito chat was deleted', () => {
  it('shows no hit for it in the palette', async () => {
    const { noteIncognitoThreads } = await import('../../src/renderer/lib/incognitoIds')
    const { buildPaletteGroups } = await import('../../src/renderer/commands/paletteItems')
    noteIncognitoThreads([{ id: 'gone-inc', incognito: true }])
    const hit = (threadId: string, threadName: string): ThreadSearchResult =>
      ({ threadId, threadName, matchType: 'message', messageId: `m-${threadId}`, snippet: 'the quarterly numbers', score: 2 }) as ThreadSearchResult
    const groups = buildPaletteGroups({ query: 'quarterly', commands: [], threads: [other], projects: [], messages: [hit('gone-inc', 'Secret plan'), hit('other', 'Fix the build')] })
    const items = groups.flatMap((group) => group.items)
    expect(items.some((item) => 'id' in item && item.id === 'other')).toBe(true)
    expect(JSON.stringify(items)).not.toContain('gone-inc')
    expect(JSON.stringify(items)).not.toContain('Secret plan')
  })
})

describe('New chat', () => {
  const empty = thread('empty', { name: 'New Chat', projectId: 'p1', startedAt: undefined })
  const project = { id: 'p1', name: 'Mousse', path: '/work/mousse', createdAt: '', order: 0 }

  beforeEach(() => {
    const made = thread('made', { name: 'New Chat', startedAt: undefined })
    const call = (key: string) => (key.startsWith('on') ? () => () => undefined : key === 'create' ? async () => made : async () => undefined)
    ;(window as unknown as { mousse: unknown }).mousse = new Proxy({}, {
      get: () => new Proxy({}, { get: (_target, key) => call(String(key)) })
    })
  })

  it('in a project, from a new chat with Incognito on turned on in its empty thread, shows that thread as it was', async () => {
    const { createAndSelectProjectThread, turnIncognitoOn } = await import('../../src/renderer/lib/threadActions')
    useAppStore.setState({
      projects: [project], threads: [empty], activeThreadId: 'empty', composerDrafts: {}, incognitoDraft: null,
      composerWorkspaceDrafts: { empty: { projectId: 'p1', worktreeEnabled: false } }
    })
    act(() => { turnIncognitoOn('empty') })
    expect(useAppStore.getState().incognitoDraft).not.toBeNull()
    await act(async () => { await createAndSelectProjectThread('p1') })
    expect(useAppStore.getState().activeThreadId).toBe('empty')
    expect(useAppStore.getState().incognitoDraft).toBeNull()
    expect(useAppStore.getState().composerWorkspaceDrafts.empty).toEqual({ projectId: 'p1', worktreeEnabled: false })
  })

  it('from a new chat with Incognito on in the blank composer, starts with it off', async () => {
    const { createAndSelectNoProjectThread, turnIncognitoOn } = await import('../../src/renderer/lib/threadActions')
    useAppStore.setState({ projects: [], threads: [], activeThreadId: null, composerDrafts: {}, composerWorkspaceDrafts: {}, incognitoDraft: null })
    act(() => { turnIncognitoOn(null) })
    await act(async () => { await createAndSelectNoProjectThread() })
    // The draft the window shows now (the blank one, or the empty thread made for it, which takes it).
    const state = useAppStore.getState()
    expect(state.incognitoDraft).toBeNull()
    const shown = state.composerWorkspaceDrafts[state.activeThreadId ?? '__blank__']
    expect(shown).toBeDefined()
    expect(shown?.incognito).toBeFalsy()
  })
})

describe('a new chat with Incognito on, on disk', () => {
  let profile = 0
  const element = { id: 'e1', url: 'https://bank.example', tagName: 'div', selector: '#balance', text: 'Balance 1,234', outerHTML: '<div id="balance">Balance 1,234</div>' }
  const project = { id: 'p1', name: 'Mousse', path: '/work/mousse', createdAt: '', order: 0 }
  const empty = thread('empty', { name: 'New Chat', projectId: 'p1', startedAt: undefined })
  const activate = () => {
    const profileId = `incognito-draft-${++profile}`
    act(() => { useAppStore.getState().activateProfile(profileId) })
    return () => window.localStorage.getItem(`mousse-profile-${profileId}-workspace`) ?? ''
  }

  beforeEach(() => {
    const made = thread('made', { name: 'New Chat', startedAt: undefined })
    const call = (key: string) => (key.startsWith('on') ? () => () => undefined : key === 'create' ? async () => made : async () => undefined)
    ;(window as unknown as { mousse: unknown }).mousse = new Proxy({}, {
      get: () => new Proxy({}, { get: (_target, key) => call(String(key)) })
    })
  })

  /** Shows a new chat with Incognito on, from the chat on screen; returns its key. */
  const turnOn = async (from: string | null): Promise<string> => {
    const { turnIncognitoOn } = await import('../../src/renderer/lib/threadActions')
    act(() => { turnIncognitoOn(from) })
    return useAppStore.getState().incognitoDraft!.key
  }

  // A new chat with Incognito on keeps its browser chips under its own key; the blank composer's (`__standalone__`) stay its own.
  it("never holds a new chat's browser chips, and keeps the blank composer's", async () => {
    const saved = activate()
    act(() => { useAppStore.setState({ threads: [other], activeThreadId: null, incognitoDraft: null, browserElementAttachmentsByThread: { __standalone__: [{ ...element, id: 'e0', url: 'https://docs.example', text: 'Release notes', outerHTML: '<h1>Release notes</h1>' } as never] } }) })
    const key = await turnOn(null)
    act(() => { useAppStore.getState().addBrowserElementAttachment(key, element as never) })
    expect(saved()).not.toBe('')
    expect(saved()).not.toContain('Balance 1,234')
    expect(saved()).toContain('Release notes')
  })

  // What it held goes before it ends: nothing is ever written under an ordinary key.
  it('loses what it held when New chat ends it, and shows its empty thread as it was', async () => {
    const saved = activate()
    const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
    act(() => {
      useAppStore.setState({
        projects: [project], threads: [empty], activeThreadId: 'empty', composerDrafts: {}, incognitoDraft: null,
        composerWorkspaceDrafts: { empty: { projectId: 'p1', worktreeEnabled: false } }
      })
    })
    const key = await turnOn('empty')
    act(() => {
      useAppStore.getState().addBrowserElementAttachment(key, element as never)
      useAppStore.setState({ queueEditDrafts: { [key]: { itemId: 'q1', width: null, base: 'secret queued', draft: 'secret queued, edited' } } })
    })
    await act(async () => { await createAndSelectProjectThread('p1') })
    const state = useAppStore.getState()
    expect(state.composerWorkspaceDrafts.empty).toEqual({ projectId: 'p1', worktreeEnabled: false })
    expect(state.browserElementAttachmentsByThread[key]).toBeUndefined()
    expect(state.queueEditDrafts[key]).toBeUndefined()
    expect(saved()).not.toContain('Balance 1,234')
    expect(saved()).not.toContain('secret queued')
  })

  it('loses a reference it held when New chat with no project ends it', async () => {
    const saved = activate()
    const { createAndSelectNoProjectThread } = await import('../../src/renderer/lib/threadActions')
    const bare = thread('bare', { name: 'New Chat', startedAt: undefined })
    act(() => { useAppStore.setState({ projects: [], threads: [bare], activeThreadId: 'bare', composerDrafts: {}, composerWorkspaceDrafts: {}, incognitoDraft: null }) })
    const key = await turnOn('bare')
    act(() => { useAppStore.getState().addComposerReference(key, { id: 'r1', kind: 'file', title: 'salary-review.pdf', path: '/home/me/salary-review.pdf' } as never) })
    await act(async () => { await createAndSelectNoProjectThread() })
    expect(useAppStore.getState().composerReferences[key]).toBeUndefined()
    expect(useAppStore.getState().incognitoDraft).toBeNull()
    expect(saved()).not.toContain('salary-review')
  })

  it("loses the browser tabs made under Incognito in the same change that ends it; the thread's ordinary and pinned tabs stay", async () => {
    const saved = activate()
    const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
    const tab = (id: string, ownerThreadId: string | null, url: string, incognitoKey?: string) =>
      ({ id, ownerThreadId, url, title: url, zoomFactor: 1, deviceToolbarOpen: false, devicePreset: '', ...(incognitoKey ? { incognitoKey } : {}) })
    act(() => {
      useAppStore.setState({
        projects: [project], threads: [empty], activeThreadId: 'empty', composerDrafts: {}, incognitoDraft: null,
        composerWorkspaceDrafts: { empty: { projectId: 'p1', worktreeEnabled: false } },
        browserTabs: [tab('b2', null, 'https://docs.example') as never, tab('b3', 'empty', 'https://ci.example/run') as never],
        browserActiveTabByThread: { empty: 'b3' }
      })
    })
    const key = await turnOn('empty')
    act(() => {
      useAppStore.setState((state) => ({
        browserTabs: [...state.browserTabs, tab('b1', key, 'https://bank.example/statement', `${key}.0123456789abcdef`) as never],
        browserActiveTabByThread: { ...state.browserActiveTabByThread, [key]: 'b1' }
      }))
    })
    await act(async () => { await createAndSelectProjectThread('p1') })
    const state = useAppStore.getState()
    expect(state.browserTabs.map((entry) => entry.id)).toEqual(['b2', 'b3'])
    expect(state.browserActiveTabByThread[key]).toBeUndefined()
    expect(state.browserActiveTabByThread.empty).toBe('b3')
    expect(saved()).not.toContain('bank.example')
    expect(saved()).toContain('docs.example')
    expect(saved()).toContain('ci.example')
  })

  // The panel fields at the top level are the chat on screen's: a pull request it views names its repository.
  it('writes the panel of an incognito chat on screen as closed, with nothing it viewed', () => {
    const saved = activate()
    act(() => {
      useAppStore.setState({
        threads: [incognito, other], activeThreadId: 'inc',
        mainAreaOpen: true, mainView: 'git' as never,
        viewedPullRequest: { owner: 'acme', repo: 'secret-project', number: 42 } as never
      })
    })
    const written = JSON.parse(saved()) as Record<string, unknown>
    expect(written.viewedPullRequest).toBeNull()
    expect(written.mainAreaOpen).toBe(false)
    expect(saved()).not.toContain('secret-project')
    // An ordinary thread's panel is written as before.
    act(() => { useAppStore.setState({ activeThreadId: 'other', viewedPullRequest: { owner: 'acme', repo: 'open-project', number: 7 } as never, mainAreaOpen: true }) })
    expect(saved()).toContain('open-project')
  })

  // The blank composer it was turned on in is written as it was, its own text included; nothing of the new chat is.
  it('keeps the blank composer it was turned on in exactly as it was, and nothing typed in it', async () => {
    const saved = activate()
    const before = { projectId: 'p1', worktreeEnabled: true }
    act(() => {
      useAppStore.setState({
        projects: [project], threads: [], activeThreadId: null, incognitoDraft: null,
        composerDrafts: { __blank__: 'ordinary words' },
        composerWorkspaceDrafts: { __blank__: before }
      })
    })
    const key = await turnOn(null)
    act(() => { useAppStore.getState().setComposerDraft(key, 'a secret question') })
    act(() => { useAppStore.getState().setLastNewThreadProjectId(null) })
    const written = JSON.parse(saved()) as { composerWorkspaceDrafts?: Record<string, unknown>; composerDrafts?: Record<string, unknown> }
    expect(written.composerWorkspaceDrafts?.__blank__).toEqual(before)
    expect(written.composerDrafts?.__blank__).toBe('ordinary words')
    expect(saved()).not.toContain('a secret question')
    expect(saved()).not.toContain(key)
  })
})

describe('New incognito chat with a service too old for it', () => {
  let root: Root
  let host: HTMLElement

  it('says why it makes nothing when chosen from the menu', async () => {
    const { useAppCommands } = await import('../../src/renderer/commands/useAppCommands')
    const { runCommand, useCommandRegistry } = await import('../../src/renderer/commands/commandRegistry')
    const { useIncognitoSupport } = await import('../../src/renderer/lib/incognitoList')
    useIncognitoSupport.setState({ supported: false })
    useCommandRegistry.setState({ handlers: new Map(), recording: false, overlays: [] })
    useAppStore.setState({ settingsOpen: false, shortcuts: {}, appInfo: { platform: 'linux', repoRoot: '', llmProvider: '' } })
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => root.render(createElement(function Commands() { useAppCommands(); return null })))
    let ran = false
    await act(async () => { ran = runCommand('thread.newPrivate', 'menu') })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(ran).toBe(true)
    expect(toasts.map((toast) => toast.message).join('\n')).toContain('Incognito chats need an updated Mousse service')
    act(() => root.unmount())
    host.remove()
  })
})
