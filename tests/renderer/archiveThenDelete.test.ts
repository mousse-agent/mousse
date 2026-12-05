// @vitest-environment jsdom
/**
 * Thread → Archive → Delete in the sidebar: a thread in use offers Archive and no Delete; an archived thread offers
 * Unarchive and Delete, and its menu Delete all archived. Every delete asks first, names what goes, and is for good.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadsContextMenu, type ThreadsContextMenuTarget } from '../../src/renderer/components/ThreadsContextMenu'
import { ThreadsSidebar } from '../../src/renderer/components/ThreadsSidebar'
import { ToastHost } from '../../src/renderer/components/ui/Toast'
import { usePendingDeletes } from '../../src/renderer/lib/pendingDeletes'
import { DELETE_TIME_LIMIT_MS, DELETE_TOO_LONG, deleteDialogCopy, deleteThreads } from '../../src/renderer/lib/archivedThreads'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const LAPTOP = 'nod_laptop'
vi.mock('../../src/renderer/lib/computers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/renderer/lib/computers')>()),
  useComputers: () => ({ loaded: true, routed: true, byNode: { [LAPTOP]: { node: LAPTOP, name: 'Laptop', online: true } }, devices: [] })
}))

const at = '2026-10-25T10:00:00.000Z'
const thread = (id: string, over: Partial<Thread> = {}): Thread => ({ id, name: `Thread ${id}`, createdAt: at, updatedAt: at, startedAt: at, order: 0, ...over })

const appKeys = ['projects', 'threads', 'activeThreadId', 'threadsSidebarView', 'threadFeedOrder', 'panelByThread'] as const
const appOriginal = Object.fromEntries(appKeys.map((key) => [key, useAppStore.getState()[key]]))

let host: HTMLDivElement
let root: Root
let deleted: string[]
let refuse: Record<string, string>
let deleteReturned: ((returned: { threadId: string; name?: string; reason: string }) => void) | undefined

const render = async (element: ReturnType<typeof createElement>) => { await act(async () => root.render(element)) }
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
const byLabel = (label: string) => buttons().find((button) => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === label)
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const click = async (element: HTMLElement | undefined | null) => {
  if (!element) throw new Error('nothing to click')
  await act(async () => { element.click() })
}

beforeEach(() => {
  deleted = []
  refuse = {}
  ;(window as unknown as { mousse: object }).mousse = {
    threads: {
      delete: vi.fn(async (threadId: string) => {
        if (refuse[threadId]) throw { code: 'thread_delete_blocked', message: refuse[threadId] }
        deleted.push(threadId)
      }),
      archive: vi.fn(async () => undefined),
      pin: vi.fn(async () => undefined),
      onDeleteReturned: (cb: typeof deleteReturned) => { deleteReturned = cb; return () => { deleteReturned = undefined } }
    }
  }
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(appOriginal)
})

describe('the thread menu', () => {
  const menu = (target: Partial<ThreadsContextMenuTarget>, onRemove = vi.fn()) => render(createElement(ThreadsContextMenu, {
    x: 0, y: 0, target: { type: 'thread', id: 't', name: 'Fix login', pinned: false, ...target },
    onClose: () => undefined, onPin: () => undefined, onArchive: () => undefined, onRegenerateTitle: () => undefined, onRename: () => undefined, onRemove
  }))
  const items = () => [...document.querySelectorAll<HTMLButtonElement>('.threads-context-menu button')].map((button) => button.textContent?.trim())

  it('offers Archive and no Delete for a thread that is not archived', async () => {
    await menu({ archived: false })
    expect(items()).toContain('Archive')
    expect(items().some((item) => /delete|remove/i.test(item ?? ''))).toBe(false)
  })

  it('offers Unarchive and Delete for an archived thread', async () => {
    const onRemove = vi.fn()
    await menu({ archived: true }, onRemove)
    expect(items()).toEqual(expect.arrayContaining(['Unarchive', 'Delete…']))
    expect(items()).not.toContain('Settle')
    await click(buttons().find((button) => button.textContent?.trim() === 'Delete…'))
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('offers Delete for an archived thread of another computer too', async () => {
    const onRemove = vi.fn()
    await menu({ archived: true, node: LAPTOP, computerName: 'Laptop' }, onRemove)
    await click(buttons().find((button) => button.textContent?.trim() === 'Delete…'))
    expect(onRemove).toHaveBeenCalledTimes(1)
  })
})

describe('the Archived section', () => {
  beforeEach(async () => {
    useAppStore.setState({
      projects: [],
      threads: [
        thread('live', { name: 'In use' }),
        thread('old1', { name: 'Old one', archivedAt: at }),
        thread('old2', { name: 'Old two', archivedAt: at }),
        thread(`${LAPTOP}:far`, { name: 'Far away', archivedAt: at, node: LAPTOP })
      ],
      activeThreadId: null,
      threadsSidebarView: 'threads',
      threadFeedOrder: []
    })
    await render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost)))
  })
  afterEach(() => usePendingDeletes.setState({ pending: new Map() }))
  const toastWith = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="status"], [role="alert"]')].find((element) => element.textContent?.includes(text))

  const row = (id: string) => host.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(id)}"]`)?.closest<HTMLElement>('.threads-sidebar-thread-container')
  const open = async () => {
    const toggle = host.querySelector<HTMLButtonElement>('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')
    if (toggle?.getAttribute('aria-expanded') === 'false') await click(toggle)
  }

  it('is called Archived, and a thread in use has no Delete', async () => {
    expect(host.textContent).toContain('Archived')
    expect(host.textContent).not.toContain('Settled')
    expect(host.textContent).not.toContain('Recently deleted')
    expect(row('live')?.querySelector('[data-action="delete"]')).toBeNull()
    expect(byLabel('Archive In use')).toBeTruthy()
  })

  it('asks before deleting an archived thread, names it and its subagent threads, and deletes it for good', async () => {
    await open()
    const remove = row('old1')!.querySelector<HTMLButtonElement>('[data-action="delete"]')!
    expect(remove.getAttribute('aria-label')).toBe('Delete Old one…')
    await click(remove)
    expect(dialog()?.textContent).toContain('Delete “Old one”?')
    expect(dialog()?.textContent).toContain('attachments and subagent chats')
    // Focus is in the dialog, never on Delete: a stray Enter deletes nothing.
    expect(dialog()?.contains(document.activeElement)).toBe(true)
    expect(document.activeElement?.getAttribute('data-testid')).not.toBe('archived-delete-confirm')
    expect(deleted).toEqual([])
    await click(document.querySelector<HTMLElement>('[data-testid="archived-delete-confirm"]'))
    expect(deleted).toEqual(['old1'])
    expect(dialog()).toBeNull()
  })

  it('deletes nothing when the confirmation is cancelled', async () => {
    await open()
    await click(row('old2')!.querySelector<HTMLButtonElement>('[data-action="delete"]'))
    await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(dialog()).toBeNull()
    expect(deleted).toEqual([])
  })

  it('deletes an archived thread of another computer after the same confirmation', async () => {
    await open()
    await click(row(`${LAPTOP}:far`)!.querySelector<HTMLButtonElement>('[data-action="delete"]'))
    expect(dialog()?.textContent).toContain('Delete “Far away”?')
    await click(document.querySelector<HTMLElement>('[data-testid="archived-delete-confirm"]'))
    expect(deleted).toEqual([`${LAPTOP}:far`])
  })

  const deleteAllFromMenu = async () => {
    await open()
    await click(byLabel('More actions for Old one'))
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === 'Delete all archived…'))
  }

  it('deletes all archived threads, other computers’ included, from an archived row’s menu, after a confirmation that names how many', async () => {
    expect(host.querySelector('[data-testid="archived-clear-all"]')).toBeNull()
    await deleteAllFromMenu()
    expect(dialog()?.textContent).toContain('Delete 3 archived threads?')
    expect(deleted).toEqual([])
    await click(document.querySelector<HTMLElement>('[data-testid="archived-delete-confirm"]'))
    expect(deleted.sort()).toEqual(['old1', 'old2', `${LAPTOP}:far`].sort())
    expect(dialog()).toBeNull()
  })

  it('closes the dialog and hides the row the moment Delete is confirmed, before the service answers', async () => {
    const remove = (window as unknown as { mousse: { threads: { delete: ReturnType<typeof vi.fn> } } }).mousse.threads.delete
    let answer!: () => void
    remove.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve }))
    await open()
    await click(row('old1')!.querySelector<HTMLButtonElement>('[data-action="delete"]'))
    await click(document.querySelector<HTMLElement>('[data-testid="archived-delete-confirm"]'))
    // The service has not answered yet, and still lists the thread.
    expect(remove).toHaveBeenCalledWith('old1')
    expect(dialog()).toBeNull()
    expect(row('old1')).toBeUndefined()
    expect(useAppStore.getState().threads.some((listed) => listed.id === 'old1')).toBe(true)
    await act(async () => { answer() })
    // Answered: it stays hidden until the service's list drops it.
    expect(row('old1')).toBeUndefined()
    await act(async () => { useAppStore.setState({ threads: useAppStore.getState().threads.filter((listed) => listed.id !== 'old1') }) })
    expect(row('old1')).toBeUndefined()
    expect(usePendingDeletes.getState().pending.size).toBe(0)
    expect(row('old2')).toBeTruthy()
  })

  it('brings back what a refused delete kept and says why in a toast, whose Retry asks again for just those', async () => {
    const panel = { open: true, view: 'pullRequest' as const, viewedPullRequest: { host: 'github.com', nameWithOwner: 'org/repo', number: 1 } }
    useAppStore.setState({ panelByThread: { old1: panel, old2: panel, [`${LAPTOP}:far`]: panel } })
    refuse.old1 = 'A run is still stopping.'
    await deleteAllFromMenu()
    await click(document.querySelector<HTMLElement>('[data-testid="archived-delete-confirm"]'))
    expect(dialog()).toBeNull()
    expect(deleted).not.toContain('old1')
    expect(deleted).toContain('old2')
    expect(useAppStore.getState().panelByThread).toEqual({ old1: panel })
    // The refused one is back; the deleted ones stay hidden.
    expect(row('old1')).toBeTruthy()
    expect(row('old2')).toBeUndefined()
    expect(toastWith('was not deleted')?.textContent).toContain('“Old one” was not deleted: A run is still stopping.')
    await click([...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Retry'))
    expect(dialog()?.textContent).toContain('Delete “Old one”?')
  })

  it('shows the row again when the service gives the deleted thread back to Archived', async () => {
    await open()
    await click(row('old1')!.querySelector<HTMLButtonElement>('[data-action="delete"]'))
    await click(document.querySelector<HTMLElement>('[data-testid="archived-delete-confirm"]'))
    // Answered, and still listed for a moment: the row stays hidden.
    expect(deleted).toEqual(['old1'])
    expect(row('old1')).toBeUndefined()
    await act(async () => { deleteReturned!({ threadId: 'old1', name: 'Old one', reason: '3 tries could not delete it: a file is in use' }) })
    expect(row('old1')).toBeTruthy()
    expect(toastWith('back in Archived')?.textContent).toContain('a file is in use')
  })

  it('brings the row back and says so when a delete never answers', async () => {
    const remove = (window as unknown as { mousse: { threads: { delete: ReturnType<typeof vi.fn> } } }).mousse.threads.delete
    remove.mockImplementationOnce(() => new Promise(() => {}))
    await open()
    await click(row('old1')!.querySelector<HTMLButtonElement>('[data-action="delete"]'))
    vi.useFakeTimers()
    try {
      await click(document.querySelector<HTMLElement>('[data-testid="archived-delete-confirm"]'))
      expect(row('old1')).toBeUndefined()
      await act(async () => { await vi.advanceTimersByTimeAsync(DELETE_TIME_LIMIT_MS) })
      expect(row('old1')).toBeTruthy()
      expect(toastWith(DELETE_TOO_LONG)?.textContent).toContain('Old one')
    } finally { vi.useRealTimers() }
  })
})

describe('a delete storage cleanup could not finish', () => {
  it('shows the thread back in Archived and says why', async () => {
    useAppStore.setState({ projects: [], threads: [], activeThreadId: null, threadsSidebarView: 'threads', threadFeedOrder: [] })
    await render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost)))
    expect(deleteReturned).toBeTypeOf('function')
    // The service lists it in Archived again, and tells every window why.
    await act(async () => {
      useAppStore.setState({ threads: [thread('back', { name: 'Fix login', archivedAt: at })] })
      deleteReturned!({ threadId: 'back', name: 'Fix login', reason: '3 tries could not delete it: a file is in use' })
    })
    const toast = [...document.querySelectorAll<HTMLElement>('[role="status"], [role="alert"]')].find((element) => element.textContent?.includes("Couldn't delete"))
    expect(toast?.textContent).toContain('Fix login')
    expect(toast?.textContent).toContain('back in Archived')
    expect(toast?.textContent).toContain('a file is in use')
    expect(host.querySelector('[data-thread-id="back"]')).toBeTruthy()
  })
})

describe('the words and the loop', () => {
  it('names one thread, or how many, and says the subagent threads go too and the worktrees stay', () => {
    expect(deleteDialogCopy({ kind: 'one', thread: { id: 'a', name: 'Fix login' } })).toEqual({
      title: 'Delete “Fix login”?',
      body: 'Deletes this chat, its attachments and subagent chats. Worktrees stay.',
      confirm: 'Delete'
    })
    const all = deleteDialogCopy({ kind: 'all', threads: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] })
    expect(all.title).toBe('Delete 2 archived threads?')
    expect(all.confirm).toBe('Delete 2')
    expect(all.body).toBe('Deletes these chats, their attachments and subagent chats. Worktrees stay.')
  })

  it('goes on after a failure and says which thread stayed', async () => {
    const remove = vi.fn(async (id: string) => { if (id === 'b') throw new Error('busy') })
    const result = await deleteThreads([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }], remove)
    expect(remove).toHaveBeenCalledTimes(3)
    expect(result).toEqual({ deleted: ['a', 'c'], error: '“B” was not deleted: busy' })
  })
})
