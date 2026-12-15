// @vitest-environment jsdom
/**
 * Leaving an incognito chat (issue #3164): the sidebar lists it only while the window shows it, so its row goes the
 * moment another thread is clicked, while the service still waits about 6 s before deleting it. A toast says it was
 * deleted, with Undo, which shows it again (and so cancels the delete). Back and forward forget it. The toast goes when
 * the service has deleted it. Private threads made before Incognito keep their row and lock.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useThreadHistoryStore, trackThreadHistory } = await import('../../src/renderer/lib/threadHistory')
const { watchIncognitoLeaves } = await import('../../src/renderer/lib/incognitoChats')

const at = '2026-12-14T10:00:00.000Z'
const thread = (id: string, name: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name, createdAt: at, updatedAt: at, order: 0, startedAt: at, ...over })
const incognito = thread('inc', 'Quick question', { localOnly: true, incognito: true })
const other = thread('other', 'Fix the build')
const oldPrivate = thread('priv', 'Kept private', { localOnly: true })

const appKeys = ['projects', 'threads', 'threadActivity', 'activeThreadId', 'openingThreadId', 'threadsSidebarView', 'sidebarMode', 'messages', 'transcriptPending', 'composerWorkspaceDrafts', 'composerDrafts', 'composerReferences', 'queueEditDrafts', 'browserElementAttachmentsByThread', 'incognitoDraft'] as const
const appOriginal = Object.fromEntries(appKeys.map((key) => [key, useAppStore.getInitialState()[key]]))

let root: Root
let host: HTMLElement
let select: ReturnType<typeof vi.fn>
/** The service's answer to Undo's take-back (`threads.focus`): `deleted` once the chat's delete has begun. */
let reopen: ReturnType<typeof vi.fn>
const stops: Array<() => void> = []

beforeEach(() => {
  select = vi.fn(async () => undefined)
  reopen = vi.fn(async () => ({ deleted: false }))
  const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => undefined)
  const group = (own: Record<string, unknown> = {}) => new Proxy(own, { get: (target, key: string) => target[key] ?? call(key) })
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy({ platform: 'linux', threads: group({ select, reopen }) } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? group()
  })
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  useAppStore.setState({
    projects: [], threads: [incognito, other, oldPrivate], threadActivity: {}, activeThreadId: 'inc', openingThreadId: null,
    threadsSidebarView: 'threads', sidebarMode: 'projects', messages: [], transcriptPending: false
  })
  useThreadHistoryStore.getState().reset()
  stops.push(trackThreadHistory(), watchIncognitoLeaves())
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost))))
})

afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  act(() => dismissToast())
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(appOriginal)
})

const row = (id: string) => host.querySelector<HTMLButtonElement>(`.threads-sidebar-section:not([hidden]) button[data-thread-id="${id}"]`)
// A toast on its way out stays drawn a moment, hidden from assistive technology: only the live one counts.
const toast = () => [...document.querySelectorAll<HTMLElement>('[role="status"]')].find((element) => element.textContent?.includes('Incognito chat deleted'))
const undo = () => [...(toast()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((button) => button.textContent?.trim() === 'Undo')
/** The other thread's view arrives: the window shows it (it was held, `openingThreadId`, until then). */
const viewArrives = (id: string) => act(() => useAppStore.setState({ activeThreadId: id, openingThreadId: null }))
const click = async (element: HTMLElement | null | undefined) => {
  if (!element) throw new Error('nothing to click')
  await act(async () => { element.click() })
}

describe('an incognito chat in the sidebar', () => {
  it('is one row with the glasses while it is open; a private thread keeps its lock', () => {
    expect(row('inc')!.querySelector('[aria-label="Incognito"]')).not.toBeNull()
    expect(row('inc')!.querySelector('[aria-label="Private"]')).toBeNull()
    expect(row('priv')!.querySelector('[aria-label="Private"]')).not.toBeNull()
  })

  it('loses its row the moment another thread is clicked, and the toast offers Undo', async () => {
    await click(row('other'))
    expect(row('inc')).toBeNull()
    // The service has not deleted it yet: it is still listed, only not shown.
    expect(useAppStore.getState().threads.some((entry) => entry.id === 'inc')).toBe(true)
    expect(toast()).toBeDefined()
    expect(undo()).toBeDefined()
    // An old private thread left the same way is not incognito: it stays.
    await click(row('priv'))
    await click(row('other'))
    expect(row('priv')).not.toBeNull()
  })

  it('comes back with Undo, which shows it again in this window', async () => {
    await click(row('other'))
    select.mockClear()
    await click(undo())
    // Taken back before it is shown, so the service cancels its delete.
    expect(reopen).toHaveBeenCalledWith('inc')
    expect(select).toHaveBeenCalledWith('inc')
    expect(useAppStore.getState().openingThreadId ?? useAppStore.getState().activeThreadId).toBe('inc')
    expect(row('inc')).not.toBeNull()
    expect(toast()).toBeUndefined()
  })

  it('says it is already gone when Undo comes after its delete began, and opens nothing', async () => {
    await click(row('other'))
    viewArrives('other')
    reopen.mockImplementation(async () => ({ deleted: true }))
    select.mockClear()
    await click(undo())
    expect(select).not.toHaveBeenCalled()
    expect(useAppStore.getState().activeThreadId).toBe('other')
    expect(row('inc')).toBeNull()
    const gone = [...document.querySelectorAll<HTMLElement>('[role="status"]')].find((element) => element.textContent?.includes('That incognito chat is already gone'))
    expect(gone).toBeDefined()
    expect(document.querySelector('[role="alert"]')).toBeNull()
    // The service's delete then reaches the list: the message stays until its time is up.
    await act(async () => { useAppStore.getState().setThreads([other, oldPrivate]) })
    expect([...document.querySelectorAll('[role="status"]')].some((element) => element.textContent?.includes('already gone'))).toBe(true)
  })

  it('loses what it held unsent the moment it is left, before any delete', async () => {
    const element = { id: 'e1', url: 'https://bank.example', tagName: 'div', selector: '#b', text: 'Balance 1,234' }
    act(() => {
      useAppStore.setState({
        composerDrafts: { inc: 'an unsent follow-up', other: 'kept draft' },
        browserElementAttachmentsByThread: { inc: [element as never] },
        queueEditDrafts: { inc: { itemId: 'q1', width: null, base: 'secret', draft: 'secret, edited' } }
      })
    })
    await click(row('other'))
    const state = useAppStore.getState()
    expect(state.threads.some((entry) => entry.id === 'inc')).toBe(true)
    expect(state.composerDrafts.inc).toBeUndefined()
    expect(state.browserElementAttachmentsByThread.inc).toBeUndefined()
    expect(state.queueEditDrafts.inc).toBeUndefined()
    expect(state.composerDrafts.other).toBe('kept draft')
  })

  // Leaving, the composer gives back what was typed since typing last rested once it has drawn the next thread.
  it('loses text the composer gives back just after it is left, too', async () => {
    act(() => {
      useAppStore.setState({ activeThreadId: 'other' })
      useAppStore.getState().setComposerDraft('inc', 'typed just before leaving')
    })
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(useAppStore.getState().composerDrafts.inc).toBeUndefined()
  })

  it('loses its row when the blank new chat is shown, too', async () => {
    await act(async () => { useAppStore.setState({ activeThreadId: null }) })
    expect(row('inc')).toBeNull()
    expect(toast()).toBeDefined()
  })

  it('is gone from back and forward once left', async () => {
    await click(row('other'))
    viewArrives('other')
    const { entries } = useThreadHistoryStore.getState()
    expect(entries).not.toContain('inc')
    expect(entries.at(-1)).toBe('other')
  })

  it('keeps its toast after the service deleted it; Undo then says it is gone and opens nothing', async () => {
    await click(row('other'))
    viewArrives('other')
    await act(async () => { useAppStore.getState().setThreads([other, oldPrivate]) })
    expect(toast()).toBeDefined()
    // A chat purged for good: the service no longer knows it, so its take-back does not say deleted.
    select.mockClear()
    await click(undo())
    expect(select).not.toHaveBeenCalled()
    expect(useAppStore.getState().activeThreadId).toBe('other')
    expect([...document.querySelectorAll('[role="status"]')].some((element) => element.textContent?.includes('That incognito chat is already gone'))).toBe(true)
  })
})

describe('an incognito chat that stops being incognito while shown (kept)', () => {
  it('is not taken for a left chat: no toast, and it stays in back and forward', async () => {
    await act(async () => { useAppStore.getState().setThreads([{ ...incognito, localOnly: undefined, incognito: undefined }, other, oldPrivate]) })
    expect(toast()).toBeUndefined()
    expect(row('inc')).not.toBeNull()
    expect(useThreadHistoryStore.getState().entries).toContain('inc')
  })
})

/** Turns Incognito on in the new chat on screen (an empty thread, or the blank composer); returns the draft's key. */
const turnOn = async (from: string | null): Promise<string> => {
  const { turnIncognitoOn } = await import('../../src/renderer/lib/threadActions')
  await act(async () => { turnIncognitoOn(from) })
  return useAppStore.getState().incognitoDraft!.key
}

describe('a new chat left with Incognito on and nothing sent', () => {
  it('starts without it next time, and the blank composer it was turned on in is as it was', async () => {
    const blank = { projectId: 'p1', worktreeEnabled: true }
    await act(async () => { useAppStore.setState({ activeThreadId: null, composerWorkspaceDrafts: { __blank__: blank }, composerDrafts: { __blank__: 'ordinary words' } }) })
    await turnOn(null)
    await click(row('other'))
    expect(useAppStore.getState().incognitoDraft).toBeNull()
    expect(useAppStore.getState().composerWorkspaceDrafts.__blank__).toEqual(blank)
    expect(useAppStore.getState().composerDrafts.__blank__).toBe('ordinary words')
  })

  // A new chat made by New chat is an empty thread: its unsent text titles a row of its own. With Incognito on, what is
  // typed is the incognito draft's, under its own key: no row shows it.
  const empty = thread('empty', 'New Chat', { startedAt: undefined })
  const typeInto = async (incognitoOn: boolean): Promise<string> => {
    await act(async () => {
      useAppStore.setState({
        threads: [incognito, other, oldPrivate, empty], activeThreadId: 'empty',
        composerDrafts: incognitoOn ? {} : { empty: 'secret plans' }, composerReferences: {}, composerWorkspaceDrafts: {}
      })
    })
    if (!incognitoOn) return 'empty'
    const key = await turnOn('empty')
    await act(async () => { useAppStore.getState().setComposerDraft(key, 'secret plans') })
    return key
  }

  it('is not listed by what is typed in it; an ordinary new chat is', async () => {
    await typeInto(false)
    expect(row('empty')?.textContent).toContain('secret plans')
    await typeInto(true)
    expect(row('empty')).toBeNull()
    expect(host.textContent).not.toContain('secret plans')
  })

  it('loses what was typed when it is left', async () => {
    const key = await typeInto(true)
    await click(row('other'))
    expect(useAppStore.getState().composerDrafts[key]).toBeUndefined()
    expect(useAppStore.getState().incognitoDraft).toBeNull()
    expect(row('empty')).toBeNull()
  })

  it('loses text the composer gives back just after the switch, too', async () => {
    const key = await typeInto(true)
    act(() => {
      useAppStore.setState({ activeThreadId: 'other' })
      // A switch by keyboard: the composer gives back what was typed since typing last rested, once it has drawn, to the
      // key it was typed under.
      useAppStore.getState().setComposerDraft(key, 'secret plans, more')
    })
    expect(useAppStore.getState().composerDrafts[key]).toBe('secret plans, more')
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(useAppStore.getState().composerDrafts[key]).toBeUndefined()
    expect(useAppStore.getState().composerDrafts.empty).toBeUndefined()
    expect(row('empty')).toBeNull()
  })
})

describe('files staged for a new chat left unsent', () => {
  const stage = async (incognitoOn: boolean) => {
    const { composerFilePaths } = await import('../../src/renderer/lib/composerFilePaths')
    const discard = vi.fn(async (_paths: string[]) => undefined)
    const threads = (window as unknown as { mousse: { threads: Record<string, unknown> } }).mousse.threads
    threads.attachmentPath = vi.fn(async (file: File, threadId: string | null) => `/tmp/mousse-attachments/${threadId ?? 'new'}/1a2b3c4d-${file.name}`)
    threads.discardStagedFiles = discard
    await act(async () => { useAppStore.setState({ activeThreadId: null, composerWorkspaceDrafts: {} }) })
    const key = incognitoOn ? await turnOn(null) : null
    // A file pasted into the new chat is staged under `new` (here, at its send's first step), kept by the draft's key.
    await composerFilePaths([{ id: 'f1', file: new File(['secret'], 'notes.pdf', { type: 'application/pdf' }) }], key)
    return { discard, key }
  }

  it('are removed at once when the draft had Incognito on', async () => {
    const { discard } = await stage(true)
    await click(row('other'))
    await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(['/tmp/mousse-attachments/new/1a2b3c4d-notes.pdf']))
  })

  // The send moves them into the chat's folder; one that could not be moved stays the chat's to remove.
  it('that could not be moved into the chat made on send are removed when that incognito chat goes', async () => {
    const { discard, key } = await stage(true)
    const threads = (window as unknown as { mousse: { threads: Record<string, unknown> } }).mousse.threads
    threads.moveStagedFiles = vi.fn(async (paths: string[]) => paths)
    const { adoptStagedFiles } = await import('../../src/renderer/lib/composerFilePaths')
    expect(await adoptStagedFiles(key, 'made-inc')).toEqual(new Map())
    const { incognitoGone } = await import('../../src/renderer/lib/incognitoIds')
    act(() => { incognitoGone('made-inc') })
    await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(['/tmp/mousse-attachments/new/1a2b3c4d-notes.pdf']))
  })

  it('are kept for an ordinary draft', async () => {
    const { discard } = await stage(false)
    await click(row('other'))
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(discard).not.toHaveBeenCalled()
  })
})

describe('what is typed under Incognito', () => {
  it('is never saved with the profile, in a new chat or in an incognito chat; the blank composer\'s own text is', async () => {
    const { workspaceWithIncognito } = await import('../../src/renderer/lib/newThread')
    act(() => { useAppStore.getState().activateProfile('incognito-drafts') })
    const draft = workspaceWithIncognito({ projectId: undefined, worktreeEnabled: false }, true)
    const key = draft.incognitoDraft!
    act(() => {
      useAppStore.setState({
        threads: [incognito, other], activeThreadId: null,
        composerDrafts: { __blank__: 'ordinary words', [key]: 'blank secret', inc: 'follow-up secret', other: 'kept draft' },
        composerReferences: { [key]: [], inc: [], other: [] },
        composerWorkspaceDrafts: { [key]: draft }
      })
      useAppStore.getState().showIncognitoDraft({ key }, draft)
    })
    const saved = JSON.parse(window.localStorage.getItem('mousse-profile-incognito-drafts-workspace') ?? '{}') as { composerDrafts?: Record<string, string>; composerReferences?: Record<string, unknown> }
    expect(saved.composerDrafts).toEqual({ __blank__: 'ordinary words', other: 'kept draft' })
    expect(Object.keys(saved.composerReferences ?? {})).toEqual(['other'])
  })
})

