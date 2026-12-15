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

  it('in a project, reusing the empty thread left with Incognito on and nothing typed, starts with it off', async () => {
    const { createAndSelectProjectThread } = await import('../../src/renderer/lib/threadActions')
    useAppStore.setState({
      projects: [project], threads: [empty], activeThreadId: 'empty', composerDrafts: {},
      composerWorkspaceDrafts: { empty: workspaceWithIncognito({ projectId: 'p1', worktreeEnabled: false }, true) }
    })
    await act(async () => { await createAndSelectProjectThread('p1') })
    expect(useAppStore.getState().activeThreadId).toBe('empty')
    expect(useAppStore.getState().composerWorkspaceDrafts.empty).toEqual({ projectId: 'p1', worktreeEnabled: false })
  })

  it('from the blank new chat left with Incognito on, starts with it off', async () => {
    const { createAndSelectNoProjectThread } = await import('../../src/renderer/lib/threadActions')
    useAppStore.setState({
      projects: [], threads: [], activeThreadId: null, composerDrafts: {},
      composerWorkspaceDrafts: { __blank__: workspaceWithIncognito({ worktreeEnabled: false }, true) }
    })
    await act(async () => { await createAndSelectNoProjectThread() })
    // The draft the window shows now (the blank one, or the empty thread made for it, which takes it).
    const state = useAppStore.getState()
    const shown = state.composerWorkspaceDrafts[state.activeThreadId ?? '__blank__']
    expect(shown).toBeDefined()
    expect(shown?.incognito).toBeFalsy()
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
