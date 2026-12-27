// @vitest-environment jsdom
/**
 * What a person can do to a sidebar row: open an archived thread, rename by F2 or double-click, open the
 * row menu from a "…" button or the keyboard and move through it, archive with Undo, delete an archived thread after
 * its confirmation (a thread in use has no Delete), remove a project in one click, and see every failure.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import type { Level } from '../../src/shared/people'
import type { Project, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const actions = vi.hoisted(() => ({
  selectThread: vi.fn(async () => undefined),
  createAndSelectThread: vi.fn(async () => undefined),
  createAndSelectProjectThread: vi.fn(async () => undefined)
}))
// Archive runs the real archiveThread, so the test still sees the archive call it makes.
vi.mock('../../src/renderer/lib/threadActions', async (importOriginal) => ({
  ...actions,
  archiveThread: (await importOriginal<typeof import('../../src/renderer/lib/threadActions')>()).archiveThread,
  openStartedThread: (await importOriginal<typeof import('../../src/renderer/lib/threadActions')>()).openStartedThread
}))
// Neighbours that read the daemon and are not what these tests are about.
vi.mock('../../src/renderer/components/profiles/ProfileSwitcher', () => ({ ProfileSwitcher: () => null }))
vi.mock('../../src/renderer/components/chats/ChatsSidebar', () => ({ ChatsSidebar: () => null }))

const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
const { TitleBar } = await import('../../src/renderer/components/TitleBar')
const { ToastHost, TOAST_MS, dismissToast } = await import('../../src/renderer/components/ui/Toast')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { NO_COMPUTERS, useComputersStore } = await import('../../src/renderer/lib/computers')
const { useSidebarOpenStore } = await import('../../src/renderer/lib/sidebarOpen')
const { archiveTime } = await import('../../src/renderer/lib/archiveBlockers')
const { takePendingSettingsProject, takePendingSettingsRequest } = await import('../../src/renderer/lib/settingsNavigation')
const { regenerateOpenThreadTitle } = await import('../../src/renderer/lib/titleRegeneration')

const at = '2026-11-05T10:00:00.000Z'
const project = (id: string, name: string): Project => ({ id, name, path: `/p/${name}`, createdAt: at, order: 0 })
const thread = (id: string, name: string, over: Partial<Thread> = {}): Thread =>
  ({ id, name, createdAt: at, updatedAt: at, order: 0, startedAt: at, projectId: 'p1', ...over })

const threadsApi = {
  pin: vi.fn(async () => undefined),
  archive: vi.fn(async () => undefined),
  rename: vi.fn(async () => undefined),
  delete: vi.fn(async () => undefined),
  regenerateTitle: vi.fn(async () => undefined),
  setExpiry: vi.fn(async () => undefined)
}
const projectsApi = {
  pin: vi.fn(async () => undefined),
  rename: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
  changeFolder: vi.fn(async (): Promise<unknown> => null),
  trustGitSettings: vi.fn(async () => undefined),
  open: vi.fn(async () => null)
}

/** Every other preload call the sidebar's neighbours make: subscriptions return an unsubscribe, the rest resolve empty. */
function preload(groups: Record<string, Record<string, unknown>> = {}): unknown {
  const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => undefined)
  const group = (known: Record<string, unknown> = {}) => new Proxy(known, { get: (target, key: string) => target[key] ?? call(key) })
  const known = Object.fromEntries(Object.entries(groups).map(([name, calls]) => [name, group(calls)]))
  return new Proxy({ platform: 'win32', threads: group(threadsApi), projects: group(projectsApi), git: {}, ...known } as Record<string, unknown>, {
    get: (target, key: string) => target[key] ?? group()
  })
}

const appKeys = ['projects', 'threads', 'threadActivity', 'activeThreadId', 'threadsSidebarView', 'sidebarMode', 'settingsOpen'] as const
const appInitial = useAppStore.getInitialState()
const appOriginal = Object.fromEntries(appKeys.map((key) => [key, appInitial[key]]))

let root: Root
let host: HTMLElement

beforeEach(() => {
  ;(window as unknown as { mousse: unknown }).mousse = preload()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

/** Server rendering reads the store's initial state, so patch both it and the live state. */
function setStore(patch: Partial<ReturnType<typeof useAppStore.getState>>) {
  useAppStore.setState(patch)
  Object.assign(appInitial, patch)
}

afterEach(() => {
  useSidebarOpenStore.setState({ groups: new Set(), archived: false })
  act(() => root.unmount())
  useComputersStore.setState(NO_COMPUTERS)
  host.remove()
  act(() => dismissToast())
  document.body.innerHTML = ''
  useAppStore.setState(appOriginal)
  Object.assign(appInitial, appOriginal)
  vi.clearAllMocks()
  vi.useRealTimers()
})

function show(threads: Thread[], view: 'projects' | 'threads' = 'projects') {
  useAppStore.setState({ projects: [project('p1', 'Mousse')], threads, threadActivity: {}, activeThreadId: null, threadsSidebarView: view, sidebarMode: 'projects' })
  act(() => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost))))
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const row = (id: string) => host.querySelector<HTMLButtonElement>(`button[data-thread-id="${id}"]`)!
const projectToggle = () => host.querySelector<HTMLButtonElement>('.threads-sidebar-project-toggle')!
const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
const menuLabels = () => [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)
const menuItem = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!
const toast = () => document.querySelector<HTMLElement>('.ui-toast')
const toastButton = (action: string) => document.querySelector<HTMLButtonElement>(`.ui-toast [data-action="${action}"]`)!
const key = (target: Element, init: KeyboardEventInit) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
const click = (target: Element) => act(() => { (target as HTMLElement).click() })
const openProject = () => click(projectToggle())

describe('naming', () => {
  it('says thread, Chats and Archived', () => {
    setStore({ projects: [project('p1', 'Mousse')], threads: [thread('a', 'Fix tests')], threadsSidebarView: 'threads', sidebarMode: 'projects' })
    const html = renderToStaticMarkup(createElement(ThreadsSidebar))
    // New thread may live in the sidebar header or in the title bar; either way it says "thread".
    const shell = renderToStaticMarkup(createElement(TitleBar)) + html
    expect(shell).toContain('aria-label="New thread"')
    expect(html).toContain('aria-label="Chats"')
    expect(html).toContain('<span>Archived</span>')
    expect(html).not.toContain('threads-sidebar-archived-count')
    expect(html).toContain('aria-label="New thread in Mousse"')
    expect(html).not.toMatch(/Settle|Recent chats|New chat/)
  })

  it('lists a thread whose project was removed under No project', () => {
    setStore({ projects: [project('p1', 'Mousse')], threads: [thread('a', 'Fix tests', { projectId: 'gone' })], threadsSidebarView: 'projects', sidebarMode: 'projects' })
    const html = renderToStaticMarkup(createElement(ThreadsSidebar))
    expect(html).toContain('<span class="threads-sidebar-project-name">No project</span>')
    expect(html).not.toContain('No project ·')
  })
})

describe('an archived thread', () => {
  it('opens on click', () => {
    show([thread('a', 'Old work', { archivedAt: at }), thread('b', 'Other')], 'threads')
    click(host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!)
    click(row('a'))
    expect(actions.selectThread).toHaveBeenCalledWith('a')
  })
})

describe('rename', () => {
  it('starts with F2 on a focused row, saves on Enter and gives focus back to the row', async () => {
    show([thread('a', 'Fix tests')])
    openProject()
    row('a').focus()
    key(row('a'), { key: 'F2' })
    const input = host.querySelector<HTMLInputElement>('.threads-sidebar-rename-input')!
    expect(input.value).toBe('Fix tests')
    expect(document.activeElement).toBe(input)
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Fix flaky tests')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    key(input, { key: 'Enter' })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(threadsApi.rename).toHaveBeenCalledTimes(1)
    expect(threadsApi.rename).toHaveBeenCalledWith('a', 'Fix flaky tests')
    expect(document.activeElement).toBe(row('a'))
  })

  it('starts with a double-click on a thread title', () => {
    show([thread('a', 'Fix tests')])
    openProject()
    act(() => { host.querySelector('.threads-sidebar-thread-name')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(host.querySelector<HTMLInputElement>('.threads-sidebar-rename-input')?.value).toBe('Fix tests')
  })

  it('leaves a project as it is on a double-click, which opens and closes it, and starts from its menu', () => {
    show([thread('a', 'Fix tests')])
    // A double-click is two clicks and a dblclick: the project opens and closes, and no rename starts.
    click(projectToggle())
    click(projectToggle())
    act(() => { host.querySelector('.threads-sidebar-project-name')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(host.querySelector('.threads-sidebar-project-rename')).toBeNull()
    expect(projectToggle().getAttribute('aria-expanded')).toBe('false')

    act(() => { projectToggle().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })) })
    click(menuItem('Rename'))
    expect(host.querySelector<HTMLInputElement>('.threads-sidebar-project-rename')?.value).toBe('Mousse')
  })
})

describe('a title being generated', () => {
  it('shows the title taken from the message shimmering until the generated title replaces it, and still when shimmer is off', () => {
    show([thread('a', 'Fix the OAuth callback loop', { titleSource: 'provisional' })])
    openProject()
    const title = () => host.querySelector('.threads-sidebar-thread-name')!
    expect(title().textContent).toBe('Fix the OAuth callback loop')
    expect(title().classList.contains('provisional')).toBe(true)
    expect(title().classList.contains('an-text-shimmer--active')).toBe(true)
    act(() => useAppStore.setState({ shimmerAnimations: false }))
    expect(title().classList.contains('provisional')).toBe(true)
    expect(title().classList.contains('an-text-shimmer--active')).toBe(false)
    act(() => useAppStore.setState({ shimmerAnimations: true }))
    show([thread('a', 'OAuth callback loop', { titleSource: 'auto' })])
    expect(title().textContent).toBe('OAuth callback loop')
    expect(title().classList.contains('provisional')).toBe(false)
    expect(title().classList.contains('an-text-shimmer--active')).toBe(false)
  })
})

describe('a title being generated, when the first reply keeps it', () => {
  it('stops dimming a title that becomes final with the same name and time, as a pushed list says', () => {
    show([thread('a', 'Fix the OAuth callback loop', { titleSource: 'provisional' })])
    openProject()
    const title = () => host.querySelector('.threads-sidebar-thread-name')!
    expect(title().classList.contains('provisional')).toBe(true)
    act(() => useAppStore.getState().setThreads([thread('a', 'Fix the OAuth callback loop', { titleSource: 'auto' })]))
    expect(title().classList.contains('provisional')).toBe(false)
  })
})

describe('regenerating a title', () => {
  const progress = () => row('a').querySelector('[role="status"][aria-label="Regenerating title"]')
  const openMenu = () => key(row('a'), { key: 'F10', shiftKey: true })

  it.each(['projects', 'threads'] as const)('keeps the title visible and shows progress in %s', async (view) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    threadsApi.regenerateTitle.mockReturnValueOnce(promise)
    show([thread('a', 'Fix the OAuth callback loop', { titleSource: 'provisional' })], view)
    if (view === 'projects') openProject()

    openMenu()
    click(menuItem('Regenerate title'))
    expect(row('a').textContent).toContain('Fix the OAuth callback loop')
    expect(progress()).not.toBeNull()

    openMenu()
    expect(menuItem('Regenerate title').getAttribute('aria-disabled')).toBe('true')
    click(menuItem('Regenerate title'))
    expect(threadsApi.regenerateTitle).toHaveBeenCalledTimes(1)
    key(menu()!, { key: 'Escape' })

    await act(async () => {
      useAppStore.getState().setThreads([thread('a', 'OAuth callback loop', { titleSource: 'final' })])
      resolve()
    })
    expect(row('a').textContent).toContain('OAuth callback loop')
    expect(row('a').textContent).not.toContain('Fix the OAuth callback loop')
    expect(progress()).toBeNull()
  })

  it('shows progress and disables the menu item while the Regenerate title command runs for the open thread', async () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    threadsApi.regenerateTitle.mockReturnValueOnce(promise)
    show([thread('a', 'Existing title')], 'threads')
    act(() => useAppStore.setState({ activeThreadId: 'a' }))

    act(() => void regenerateOpenThreadTitle())
    expect(threadsApi.regenerateTitle.mock.calls).toEqual([['a']])
    expect(progress()).not.toBeNull()
    openMenu()
    expect(menuItem('Regenerate title').getAttribute('aria-disabled')).toBe('true')
    click(menuItem('Regenerate title'))
    expect(threadsApi.regenerateTitle).toHaveBeenCalledTimes(1)

    await act(async () => resolve())
    expect(progress()).toBeNull()
  })

  it('shows the unchanged-title message when a retry follows a generic failure', async () => {
    const first = Promise.withResolvers<void>()
    const retry = Promise.withResolvers<void>()
    threadsApi.regenerateTitle.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise)
    show([thread('a', 'Existing title')], 'threads')

    openMenu()
    click(menuItem('Regenerate title'))
    await act(async () => first.reject(new Error('Title request failed')))
    expect(progress()).toBeNull()
    expect(toast()?.textContent).toContain('Title request failed')

    click(toastButton('retry'))
    expect(progress()).not.toBeNull()
    await act(async () => retry.reject({ code: 'title_unchanged', message: 'No different title was generated. Kept the current title.' }))
    expect(progress()).toBeNull()
    expect(row('a').textContent).toContain('Existing title')
    expect(toast()?.getAttribute('role')).toBe('status')
    expect(toast()?.textContent).toContain('No different title was generated.')
  })

  it('preserves the current title and shows a clear message when no different title is generated', async () => {
    const first = Promise.withResolvers<void>()
    const retry = Promise.withResolvers<void>()
    threadsApi.regenerateTitle.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise)
    show([thread('a', 'Existing title')], 'threads')

    openMenu()
    click(menuItem('Regenerate title'))
    await act(async () => first.reject({ code: 'title_unchanged', message: 'No different title was generated. Kept the current title.' }))
    expect(progress()).toBeNull()
    expect(row('a').textContent).toContain('Existing title')
    expect(toast()?.getAttribute('role')).toBe('status')
    expect(toast()?.textContent).toContain('No different title was generated. Kept the current title.')
    expect(toast()?.textContent).not.toContain('Could not regenerate the title')

    click(toastButton('retry'))
    expect(progress()).not.toBeNull()
    await act(async () => retry.resolve())
    expect(progress()).toBeNull()
  })
})

describe('the row menu', () => {
  it('opens from the "…" button with the same items as a right-click, and focuses the first', () => {
    show([thread('a', 'Fix tests')])
    openProject()
    act(() => { row('a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })) })
    const fromRightClick = menuLabels()
    key(menu()!, { key: 'Escape' })
    expect(menu()).toBeNull()

    const more = host.querySelector<HTMLButtonElement>('[aria-label="More actions for Fix tests"]')!
    click(more)
    expect(menuLabels()).toEqual(fromRightClick)
    // A thread in use is archived first: no Delete.
    expect(menuLabels()).toEqual(['Pin', 'Archive', 'Mute', 'Hide', 'Regenerate title', 'Rename', 'Copy reference', 'Archive after'])
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(menuItem('Pin'))
  })

  it('moves with arrows, Home and End, and gives focus back to the row on Escape', () => {
    show([thread('a', 'Fix tests')])
    openProject()
    row('a').focus()
    key(row('a'), { key: 'F10', shiftKey: true })
    expect(document.activeElement).toBe(menuItem('Pin'))
    key(document.activeElement!, { key: 'ArrowDown' })
    key(document.activeElement!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(menuItem('Mute'))
    key(document.activeElement!, { key: 'End' })
    expect(document.activeElement).toBe(menuItem('Archive after'))
    key(document.activeElement!, { key: 'Home' })
    expect(document.activeElement).toBe(menuItem('Pin'))
    key(document.activeElement!, { key: 'Escape' })
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(row('a'))
  })

  it('offers Archive after on a thread of another computer, and sets it on that thread', async () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const there = { ...project(`${node}:p2`, 'Mousse'), node }
    const remote = thread(`${node}:t9`, 'Remote work', { node, projectId: there.id })
    useAppStore.setState({ projects: [there], threads: [remote], threadActivity: {}, activeThreadId: null, threadsSidebarView: 'projects', sidebarMode: 'projects' })
    act(() => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost))))
    openProject()
    click(host.querySelector('[aria-label="More actions for Remote work"]')!)
    expect(menuLabels()).toContain('Archive after')
    click(menuItem('Archive after'))
    click(menuItem('After 1 hour'))
    await flush()
    expect(threadsApi.setExpiry).toHaveBeenCalledWith(remote.id, expect.any(String), false)
    const expiresAt = Date.parse((threadsApi.setExpiry.mock.calls[0] as unknown as [string, string])[1])
    expect(expiresAt - Date.now()).toBeGreaterThan(59 * 60 * 1000)
  })

  it('says Approval on a thread of another computer that waits on one, read from that computer', async () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const there = { ...project(`${node}:p2`, 'Mousse'), node }
    const approving = thread(`${node}:t1`, 'Needs a yes', { node, projectId: there.id })
    const asking = thread(`${node}:t2`, 'Has a question', { node, projectId: there.id })
    const options = (approval: boolean) => approval
      ? [{ id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' }, { id: 'reject', label: 'Reject', decision: 'reject' }]
      : [{ id: 'a', label: 'Blue' }, { id: 'b', label: 'Green' }]
    const pendingQuestions = vi.fn(async (threadId?: string) =>
      threadId ? [{ requestId: 'r-' + threadId, threadId, questions: [{ id: 'q', prompt: '?', options: options(threadId === approving.id) }] }] : [])
    ;(window as unknown as { mousse: unknown }).mousse = preload({ orchestrator: { pendingQuestions } })
    useAppStore.setState({
      projects: [there], threads: [approving, asking], activeThreadId: null, threadsSidebarView: 'projects', sidebarMode: 'projects',
      threadActivity: { [approving.id]: 'awaiting_input', [asking.id]: 'awaiting_input' }
    })
    act(() => root.render(createElement(ThreadsSidebar)))
    openProject()
    await flush()
    // This computer holds none of their requests: each is read from the computer that runs it.
    expect(pendingQuestions).toHaveBeenCalledWith(approving.id)
    expect(pendingQuestions).toHaveBeenCalledWith(asking.id)
    expect(row(approving.id).textContent).toContain('Approval')
    expect(row(asking.id).textContent).not.toContain('Approval')
    expect(row(asking.id).textContent).toContain('Input')
  })

  it("says Approval on this computer's threads at once while another computer is slow to answer, and keeps that computer's once read", async () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const there = { ...project(`${node}:p2`, 'There'), node }
    const here = thread('a', 'Here')
    const remote = thread(`${node}:t1`, 'There work', { node, projectId: there.id })
    const approval = (threadId: string) =>
      [{ requestId: 'r-' + threadId, threadId, questions: [{ id: 'q', prompt: '?', options: [{ id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' }, { id: 'reject', label: 'Reject', decision: 'reject' }] }] }]
    let answerThere: (pending: unknown) => void = () => undefined
    const askedListeners = new Set<() => void>()
    const asked = () => { for (const listener of askedListeners) listener() }
    // This computer answers at once; the other computer only when the test says.
    const pendingQuestions = vi.fn((threadId?: string) => (threadId ? new Promise((resolve) => { answerThere = resolve }) : Promise.resolve(approval(here.id))))
    ;(window as unknown as { mousse: unknown }).mousse = preload({
      orchestrator: { pendingQuestions, onQuestionsPending: (listener: () => void) => { askedListeners.add(listener); return () => askedListeners.delete(listener) }, onQuestionsCleared: () => () => undefined }
    })
    useAppStore.setState({
      projects: [project('p1', 'Mousse'), there], threads: [here, remote], activeThreadId: null, threadsSidebarView: 'projects', sidebarMode: 'projects',
      threadActivity: { [here.id]: 'awaiting_input', [remote.id]: 'awaiting_input' }
    })
    act(() => root.render(createElement(ThreadsSidebar)))
    for (const toggle of host.querySelectorAll<HTMLButtonElement>('.threads-sidebar-project-toggle')) if (toggle.getAttribute('aria-expanded') !== 'true') click(toggle)
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    await settle()
    expect(row(here.id).textContent).toContain('Approval')
    expect(row(remote.id).textContent).toContain('Input')

    await act(async () => answerThere(approval(remote.id)))
    await settle()
    expect(row(remote.id).textContent).toContain('Approval')

    // A request asked again reads both again: the other computer's thread says Approval until its new answer comes.
    act(() => asked())
    await settle()
    expect(pendingQuestions.mock.calls.filter(([threadId]) => threadId === remote.id)).toHaveLength(2)
    expect(row(here.id).textContent).toContain('Approval')
    expect(row(remote.id).textContent).toContain('Approval')
  })

  it('opens on a project row from its "…" button, with Remove project', () => {
    show([thread('a', 'Fix tests')])
    click(host.querySelector('[aria-label="More actions for Mousse"]')!)
    expect(menuLabels()).toEqual(['New thread', 'Pin', 'Copy path', 'Git', 'Rename', 'Project settings', 'Remove project'])
    expect(menu()?.querySelectorAll('[role="separator"]')).toHaveLength(3)
  })

  it('Copy reference puts the thread\'s link on the clipboard and closes the menu', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    show([thread('a', 'Fix tests')])
    openProject()
    click(host.querySelector('[aria-label="More actions for Fix tests"]')!)
    click(menuItem('Copy reference'))
    await flush()
    expect(writeText).toHaveBeenCalledWith('mousse://thread/a')
    expect(menu()).toBeNull()
    expect(toast()).toBeNull()
  })
})

describe('archive and delete', () => {
  it('archives without a toast', async () => {
    show([thread('a', 'Fix tests')])
    openProject()
    click(host.querySelector('[aria-label="More actions for Fix tests"]')!)
    click(menuItem('Archive'))
    await flush()
    expect(threadsApi.archive).toHaveBeenCalledWith('a', true)
    expect(toast()).toBeNull()
  })

  it('does not archive a thread that still runs something: the row stays, a toast says what, and Stop and archive archives it', async () => {
    const wakeAt = '2026-11-28T15:00:00.000Z'
    let answer!: (value: unknown) => void
    threadsApi.archive.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }) as never)
    // Its own id: an archive an earlier test made still shows as moving for a few seconds.
    show([thread('busy', 'Run the suite')])
    // Its background command keeps it Waiting.
    act(() => useAppStore.setState({ threadActivity: { busy: 'waiting' } }))
    openProject()
    click(host.querySelector('[aria-label="More actions for Run the suite"]')!)
    click(menuItem('Archive'))
    await flush()
    expect(threadsApi.archive).toHaveBeenCalledWith('busy', true)
    // While the service answers, the row stays where it is: it may well be refused.
    expect(row('busy').closest('[inert]')).toBeNull()
    await act(async () => answer({
      ok: false,
      code: 'thread_busy',
      message: 'Not archived: npm run dev is still running, and 4 more',
      blockers: [
        { kind: 'command', label: 'npm run dev' },
        { kind: 'wake', label: 'Wake-up', at: wakeAt },
        { kind: 'subagent', label: 'Reviewer' },
        { kind: 'queued', label: '1 queued message', count: 1 },
        { kind: 'question', label: 'A question waits for you' }
      ]
    }))
    await flush()
    expect(row('busy').closest('[inert]')).toBeNull()
    expect(toast()?.querySelector('.ui-toast-title')?.textContent).toBe('Not archived: still running')
    expect(toast()?.textContent).not.toContain('Could not archive')
    // Three lines, then the rest counted.
    expect([...toast()!.querySelectorAll('li')].map((item) => item.textContent)).toEqual(['npm run dev', `Wake-up at ${archiveTime(wakeAt)}`, 'Reviewer', '+2 more'])
    click(toastButton('stop and archive'))
    await flush()
    expect(threadsApi.archive).toHaveBeenLastCalledWith('busy', true, { force: true })
    expect(toast()).toBeNull()
  })

  it('a thread whose agent\'s archive was kept marks its tree row, and its second line says what still runs', () => {
    show([thread('kept', 'Run the suite', { archiveKept: { at, blockers: [{ kind: 'command', label: 'npm test' }] } })])
    openProject()
    const container = row('kept').closest<HTMLElement>('.threads-sidebar-thread-container')!
    expect(container.querySelector('[aria-label="Not archived: npm test is still running"]')).not.toBeNull()
    expect(container.textContent).toContain('Not archived · npm test running')
  })

  it('a second Archive of the same thread replaces its toast', async () => {
    const refusal = { ok: false, code: 'thread_busy', message: 'Not archived: npm run dev is still running', blockers: [{ kind: 'command', label: 'npm run dev' }] }
    threadsApi.archive.mockResolvedValueOnce(refusal as never).mockResolvedValueOnce(refusal as never)
    show([thread('busy-again', 'Serve the app')])
    openProject()
    for (let press = 0; press < 2; press += 1) {
      click(host.querySelector('[aria-label="More actions for Serve the app"]')!)
      click(menuItem('Archive'))
      await flush()
    }
    expect(document.querySelectorAll('.ui-toast')).toHaveLength(1)
  })

  it('deletes an archived thread from its "…" menu only after the confirmation, with no Undo toast', async () => {
    show([thread('a', 'Old work', { archivedAt: at }), thread('b', 'Other')], 'threads')
    click(host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!)
    click(host.querySelector('[aria-label="More actions for Old work"]')!)
    expect(menuLabels()).toEqual(['Unarchive', 'Regenerate title', 'Rename', 'Copy reference', 'Delete…', 'Delete all archived…'])
    click(menuItem('Delete…'))
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.textContent).toContain('Delete “Old work”?')
    // Outside the sidebar: a size container pins a fixed overlay inside itself, where the main view covers it.
    expect(dialog.closest('.threads-sidebar')).toBeNull()
    expect(threadsApi.delete).not.toHaveBeenCalled()
    click(dialog.querySelector('[data-testid="archived-delete-confirm"]')!)
    await flush()
    expect(threadsApi.delete).toHaveBeenCalledWith('a')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(toast()).toBeNull()
  })

  it('removes a project in one click, with no dialog', async () => {
    show([thread('a', 'Fix tests')])
    click(host.querySelector('[aria-label="More actions for Mousse"]')!)
    click(menuItem('Remove project'))
    await flush()
    expect(projectsApi.remove).toHaveBeenCalledWith('p1')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})

describe('Project settings → Checkouts', () => {
  it('opens the composer directly in the last used checkout of a grouped project', async () => {
    const first = project('652b2863-7759-4529-ab46-8dba0579d866', 'Mousse')
    const second = { ...project('a654fff4-0c08-4e30-afaf-98db0ac2964f', 'Mousse'), path: '/p/mousse-next', order: 1, checkoutOf: first.id }
    show([thread('latest', 'Work from the second folder', { projectId: second.id })])
    act(() => useAppStore.setState({ projects: [first, second] }))
    click(host.querySelector('[aria-label="New thread in Mousse"]')!)
    await flush()
    expect(actions.createAndSelectProjectThread).toHaveBeenCalledWith(second.id)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('finds an available checkout on Retry after all checkouts were offline', async () => {
    const checkout = project('p1', 'Mousse')
    show([])
    act(() => useAppStore.setState({ projects: [{ ...checkout, offline: true }] }))
    click(host.querySelector('[aria-label="New thread in Mousse"]')!)
    await flush()
    expect(actions.createAndSelectProjectThread).not.toHaveBeenCalled()

    act(() => useAppStore.setState({ projects: [checkout] }))
    click(toastButton('retry'))
    await flush()
    expect(actions.createAndSelectProjectThread).toHaveBeenCalledWith(checkout.id)
  })

  // Reading its threads is not affected; the reason is the one Run on gives.
  it.each<[string, Level[], boolean]>([
    ['lets this one only read', ['read'], true],
    ['gives this one nothing', ['off'], true],
    ['lets this one work', ['full'], false],
    ['lets this one only read, beside one it may work on', ['read', 'full'], false]
  ])('greys New thread out where a computer %s', async (_name, levels, refused) => {
    const node = (index: number) => `nod_${index}` as NodeId
    show([])
    act(() => {
      useAppStore.setState({ projects: levels.map((_, index) => ({ ...project(`${node(index)}:p1`, 'Mousse'), node: node(index), order: index, checkoutOf: 'same' })) })
      useComputersStore.setState({ loaded: true, routed: true, devices: levels.map((level, index) => ({ node: node(index), name: `Computer ${index}`, state: 'open', kind: 'computer', there: { kind: 'level', level, isMe: false, raise: [], ask: { state: 'none' } } }) as never) })
    })
    const plus = host.querySelector<HTMLElement>('[aria-label="New thread in Mousse"]')!
    const entry = () => menuItem('New thread')
    act(() => { projectToggle().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 })) })
    for (const control of [plus, entry()]) {
      expect(control.getAttribute('aria-disabled')).toBe(refused ? 'true' : null)
      if (refused) expect(control.title).toContain('Computer 0')
      click(control)
    }
    await flush()
    // The menu closes on the press that starts one.
    expect(actions.createAndSelectProjectThread.mock.calls).toEqual(refused ? [] : [[`${node(levels.length - 1)}:p1`], [`${node(levels.length - 1)}:p1`]])
    expect(toast()).toBeNull()
  })

  it('retries the same checkout after a newer chat starts in another checkout', async () => {
    const first = project('652b2863-7759-4529-ab46-8dba0579d866', 'Mousse')
    const second = { ...project('a654fff4-0c08-4e30-afaf-98db0ac2964f', 'Mousse'), path: '/p/mousse-next', order: 1, checkoutOf: first.id }
    actions.createAndSelectProjectThread.mockRejectedValueOnce(new Error('Could not open draft'))
    show([])
    act(() => useAppStore.setState({ projects: [first, second] }))
    click(host.querySelector('[aria-label="New thread in Mousse"]')!)
    await flush()
    expect(actions.createAndSelectProjectThread).toHaveBeenCalledWith(first.id)

    act(() => useAppStore.setState({ threads: [thread('newer', 'Work in another checkout', { projectId: second.id })] }))
    click(toastButton('retry'))
    await flush()
    expect(actions.createAndSelectProjectThread).toHaveBeenLastCalledWith(first.id)
    expect(actions.createAndSelectProjectThread).toHaveBeenCalledTimes(2)
  })

  // Its checkouts, folders and settings are edited there (projectsSettings.test.ts).
  it('Project settings opens Settings → Projects on that project', () => {
    show([thread('a', 'Fix tests')])
    click(host.querySelector('[aria-label="More actions for Mousse"]')!)
    click(menuItem('Project settings'))
    expect(menu()).toBeNull()
    expect(useAppStore.getState().settingsOpen).toBe(true)
    expect(takePendingSettingsRequest()?.section).toBe('projects')
    expect(takePendingSettingsProject()).toBe('p1')
  })

  it("Project settings of another computer's project opens Settings → Projects on it, by its id with the computer", () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const there = { ...project(`${node}:p2`, 'Mousse'), node }
    useAppStore.setState({ projects: [there], threads: [thread(`${node}:t9`, 'Remote work', { node, projectId: there.id })], threadActivity: {}, activeThreadId: null, threadsSidebarView: 'projects', sidebarMode: 'projects' })
    act(() => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost))))
    click(host.querySelector('[aria-label="More actions for Mousse"]')!)
    click(menuItem('Project settings'))
    expect(takePendingSettingsRequest()?.section).toBe('projects')
    expect(takePendingSettingsProject()).toBe(there.id)
  })
})

describe('failures', () => {
  it('shows "Could not pin · <message>" with Retry, and Retry runs the action again', async () => {
    threadsApi.pin.mockRejectedValueOnce(new Error("Error invoking remote method 'threads:pin': Error: The background service is not running"))
    show([thread('a', 'Fix tests')])
    openProject()
    click(host.querySelector('[aria-label="Pin Fix tests"]')!)
    await flush()
    expect(toast()?.getAttribute('role')).toBe('alert')
    expect(toast()?.textContent).toContain('Could not pin · The background service is not running')
    click(toastButton('retry'))
    await flush()
    expect(threadsApi.pin).toHaveBeenCalledTimes(2)
    expect(toast()).toBeNull()
  })

  it('shows why Archive after was refused on a thread of another computer, with Retry', async () => {
    threadsApi.setExpiry.mockRejectedValueOnce(new Error("Error invoking remote method 'threads:setExpiry': Error: Update Mousse on Studio to do this."))
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const there = { ...project(`${node}:p2`, 'Mousse'), node }
    const remote = thread(`${node}:t9`, 'Remote work', { node, projectId: there.id })
    useAppStore.setState({ projects: [there], threads: [remote], threadActivity: {}, activeThreadId: null, threadsSidebarView: 'projects', sidebarMode: 'projects' })
    act(() => root.render(createElement('div', null, createElement(ThreadsSidebar), createElement(ToastHost))))
    openProject()
    click(host.querySelector('[aria-label="More actions for Remote work"]')!)
    click(menuItem('Archive after'))
    click(menuItem('After 1 hour'))
    await flush()
    expect(toast()?.getAttribute('role')).toBe('alert')
    expect(toast()?.textContent).toContain('Could not change when the thread is archived · Update Mousse on Studio to do this.')
    click(toastButton('retry'))
    await flush()
    expect(threadsApi.setExpiry).toHaveBeenCalledTimes(2)
    expect(toast()).toBeNull()
  })

  it('shows a failed delete in a toast without Undo, whose Retry asks again before deleting', async () => {
    threadsApi.delete.mockRejectedValueOnce(new Error('offline'))
    show([thread('a', 'Old work', { archivedAt: at }), thread('b', 'Other')], 'threads')
    click(host.querySelector('.threads-sidebar-section-archived .threads-sidebar-heading-toggle')!)
    click(host.querySelector('[aria-label="Delete Old work…"]')!)
    click(document.querySelector('[data-testid="archived-delete-confirm"]')!)
    await flush()
    expect(toast()?.textContent).toContain(`Couldn't delete "Old work": offline`)
    expect(document.querySelector('.ui-toast [data-action="undo"]')).toBeNull()
    expect(host.querySelector('[aria-label="Delete Old work…"]')).toBeTruthy()
    click(toastButton('retry'))
    await flush()
    // A delete is for good: Retry opens the confirmation again, it deletes nothing by itself.
    expect(threadsApi.delete).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-testid="archived-delete-confirm"]')).toBeTruthy()
  })
})

describe('the toast', () => {
  it('goes away after its time, but waits while the pointer is on it', async () => {
    vi.useFakeTimers()
    const { showToast } = await import('../../src/renderer/components/ui/Toast')
    act(() => root.render(createElement(ToastHost)))
    act(() => { showToast({ message: 'Archived' }) })
    // React reads pointer enter and leave from pointerover and pointerout.
    act(() => { toast()!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, relatedTarget: document.body })) })
    act(() => { vi.advanceTimersByTime(TOAST_MS * 2) })
    expect(toast()).not.toBeNull()
    act(() => { toast()!.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })) })
    act(() => { vi.advanceTimersByTime(TOAST_MS) })
    expect(toast()).toBeNull()
  })
})
