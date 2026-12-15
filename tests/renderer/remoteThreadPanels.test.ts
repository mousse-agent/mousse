// @vitest-environment jsdom
// The Files and Terminal tabs of a thread that runs on another computer. `files.root` is answered for a window of the
// thread's own computer only (the router refuses it from another), so the bridge here refuses it the same way.
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileEntry } from '../../src/shared/types'
import { qualifyId } from '../../src/shared/threadRef'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useFileWorkspaceStore } from '../../src/renderer/stores/filesStore'
import { LOADER_DELAY_MS } from '../../src/renderer/components/ui/DelayedLoader'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { openFileInPanel } from '../../src/renderer/utils/chatLinks'

/** What the code editor was last given: its text, whether it is read-only, and how it reports typing. */
const editor = vi.hoisted(() => ({ props: null as null | { value?: string; onChange?: (value: string) => void; options?: { readOnly?: boolean } } }))
vi.mock('@monaco-editor/react', () => ({ default: (props: typeof editor.props) => { editor.props = props; return null } }))
vi.mock('../../src/renderer/components/editors/MarkdownDocumentEditor', () => ({ MarkdownDocumentEditor: () => null }))
/** What each terminal shown was given to print, and how it reports typing, by its wrapper's terminal id. */
const xterm = vi.hoisted(() => ({ written: new Map<string, string[]>(), typing: new Map<string, (data: string) => void>() }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    private id = ''
    private typing: ((data: string) => void) | undefined
    loadAddon() {}
    // The view listens for typing before it opens in the wrapper that names its terminal.
    open(parent: HTMLElement) {
      this.id = parent.dataset.ptyId ?? ''
      if (this.typing) xterm.typing.set(this.id, this.typing)
      parent.appendChild(document.createElement('div')).className = 'xterm'
    }
    onData(handler: (data: string) => void) {
      this.typing = handler
      if (this.id) xterm.typing.set(this.id, handler)
      return { dispose() {} }
    }
    focus() {}
    write(data: string) { xterm.written.set(this.id, [...(xterm.written.get(this.id) ?? []), data]) }
    dispose() {}
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return { cols: 80, rows: 24 } } } }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
const { ProjectTerminalPanel } = await import('../../src/renderer/components/ProjectTerminalPanel')
const { MainViewTabs } = await import('../../src/renderer/components/MainViewTabs')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = qualifyId(NODE, 'thread-1')
const initialApp = useAppStore.getState()
const initialFiles = useFileWorkspaceStore.getState()
const initialComputers = useComputersStore.getState()
let host: HTMLElement
let root: Root

function bridge(getStatus: () => Promise<unknown>, extra: Record<string, unknown> = {}) {
  const listDir = vi.fn(async (): Promise<FileEntry[]> => [{ name: 'README.md', path: 'README.md', kind: 'file' } as FileEntry])
  const create = vi.fn(async (_request: Record<string, unknown>) => ({ ptyId: 'pty-remote' }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: {
      getFilesRoot: async () => { throw new Error("Error invoking remote method 'app:getFilesRoot': files.root is not available from another computer") },
      getActiveProjectPath: async () => null
    },
    workspace: { getStatus },
    git: { onHeadsChanged: () => () => undefined },
    fs: { listDir, listDrives: async () => ({ home: '/home/me', drives: [] }) },
    pty: { list: async () => [], isAlive: async () => true, create, resize: async () => undefined, kill: async () => undefined, detach: async () => undefined, onData: () => () => undefined, onExit: () => () => undefined },
    ...extra
  }
  return { listDir, create }
}

function showRemoteThread(projectId: string | null) {
  useAppStore.setState({
    profileId: 'default',
    activeThreadId: REMOTE,
    threads: [{ id: REMOTE, node: NODE, projectId, name: 'Remote', startedAt: '2026-11-08T00:00:00.000Z' }] as never,
    openedSurfaceKinds: ['files'],
    mainView: 'files',
    mainAreaOpen: true
  })
}

beforeEach(() => {
  window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialApp, true)
  useFileWorkspaceStore.setState(initialFiles, true)
  useComputersStore.setState(initialComputers, true)
  act(() => dismissToast())
  editor.props = null
  xterm.written.clear()
  xterm.typing.clear()
  vi.useRealTimers()
})

const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const rows = () => [...host.querySelectorAll('.file-tree-row')].map((row) => row.textContent)

describe('Files of a thread on another computer', () => {
  // What that computer's workspace lookup can answer, and where the tree then lists.
  it.each([
    ['its ready worktree', { metadata: { lifecycle: 'ready', generation: 1 }, execution: { projectPath: '/remote/worktree', primaryPath: '/remote/project', lifecycle: 'ready' } }],
    ['its project folder, before its worktree is made', { metadata: null, execution: { projectPath: '/remote/project', primaryPath: '/remote/project', lifecycle: 'unprovisioned' } }]
  ])('lists %s through the thread', async (_case, status) => {
    const { listDir } = bridge(async () => status)
    showRemoteThread(qualifyId(NODE, 'p1'))
    await act(async () => root.render(createElement(FilesPanel)))
    await flush()
    expect(rows()).toEqual(['README.md'])
    // Listed by the thread on its own computer, not by a folder named from here.
    expect(listDir).toHaveBeenCalledWith('', undefined, REMOTE, undefined)
  })

  it.each([
    ['that computer does not answer', qualifyId(NODE, 'p1'), async () => { throw new Error('The computer is offline') }],
    ['the thread has no folder', null, async () => ({ metadata: null, execution: { projectPath: '', primaryPath: '', lifecycle: 'unprovisioned' } })]
  ])('says the folder is unavailable when %s, instead of loading forever', async (_case, projectId, getStatus) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { listDir } = bridge(getStatus)
    showRemoteThread(projectId)
    await act(async () => root.render(createElement(FilesPanel)))
    await flush()
    await act(async () => { vi.advanceTimersByTime(LOADER_DELAY_MS) })
    expect(host.querySelector('[aria-label="Loading files"]')).toBeNull()
    expect(host.textContent).toContain('The thread’s folder is unavailable.')
    expect(listDir).not.toHaveBeenCalled()
  })
})

/**
 * That computer's workspace lookup for a worktree a storage rule retired there: it only reads, so it says so (naming
 * the folder the worktree comes back at) until a call that restores the worktree there (`files.list` by the thread)
 * has run; then it names the ready worktree. `restores` counts those calls.
 */
function retiredThere() {
  const state = { restored: false, freshLookups: 0, restores: 0 }
  const getStatus = vi.fn(async (_threadId: string, fresh?: boolean) => {
    if (fresh) state.freshLookups++
    return state.restored
      ? { metadata: { lifecycle: 'ready', generation: 2 }, execution: { projectPath: '/remote/worktree', primaryPath: '/remote/project', lifecycle: 'ready' } }
      : { metadata: { lifecycle: 'missing', generation: 1 }, execution: { projectPath: '/remote/worktree', primaryPath: '/remote/project', lifecycle: 'missing' }, retiredByCleanup: { at: '2026-12-01T00:00:00.000Z', rule: 'idle' } }
  })
  const restoringListDir = async (): Promise<FileEntry[]> => {
    if (!state.restored) state.restores++
    state.restored = true
    return [{ name: 'README.md', path: 'README.md', kind: 'file' } as FileEntry]
  }
  return { state, getStatus, restoringListDir }
}

describe('Files of a thread whose worktree that computer retired', () => {
  it('brings the worktree back there and lists it, as Files does for a thread of this computer', async () => {
    const { state, getStatus, restoringListDir } = retiredThere()
    const { listDir } = bridge(getStatus)
    listDir.mockImplementation(restoringListDir)
    showRemoteThread(qualifyId(NODE, 'p1'))
    await act(async () => root.render(createElement(FilesPanel)))
    await flush()
    expect(rows()).toEqual(['README.md'])
    expect(host.textContent).not.toContain('The thread’s folder is unavailable.')
    // The restoring call went to that computer by the thread; the folder was then looked up again, not from memory.
    expect(listDir).toHaveBeenCalledWith('', undefined, REMOTE)
    expect(state.freshLookups).toBeGreaterThan(0)
  })

  it('leaves it retired while Files is kept hidden, and brings it back when Files is shown', async () => {
    const { state, getStatus, restoringListDir } = retiredThere()
    const { listDir } = bridge(getStatus)
    listDir.mockImplementation(restoringListDir)
    showRemoteThread(qualifyId(NODE, 'p1'))
    useAppStore.setState({ mainView: 'chat' as never })
    await act(async () => root.render(createElement(FilesPanel, { showing: false })))
    await flush()
    expect(state.restores).toBe(0)
    expect(listDir).not.toHaveBeenCalled()
    useAppStore.setState({ mainView: 'files' })
    await act(async () => root.render(createElement(FilesPanel, { showing: true })))
    await flush()
    expect(state.restores).toBe(1)
    expect(rows()).toEqual(['README.md'])
  })

  it('leaves it retired when only the terminal is open, which starts its shell there without a folder from here', async () => {
    const { state, getStatus, restoringListDir } = retiredThere()
    const { listDir } = bridge(getStatus)
    listDir.mockImplementation(restoringListDir)
    showRemoteThread(qualifyId(NODE, 'p1'))
    useAppStore.setState({ mainView: 'terminal', projectTerminalTabs: [] })
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(getStatus).toHaveBeenCalled()
    expect(state.restores).toBe(0)
    expect(listDir).not.toHaveBeenCalled()
  })

  it('says why when the worktree cannot be brought back there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { getStatus } = retiredThere()
    const { listDir } = bridge(getStatus)
    listDir.mockRejectedValue(new Error('The project folder on Mac mini is gone'))
    showRemoteThread(qualifyId(NODE, 'p1'))
    await act(async () => root.render(createElement(FilesPanel)))
    await flush()
    await act(async () => { vi.advanceTimersByTime(LOADER_DELAY_MS) })
    expect(host.querySelector('[aria-label="Loading files"]')).toBeNull()
    expect(host.textContent).toContain('The thread’s folder is unavailable.')
    // The reason is the notice's tooltip.
    expect(host.querySelector('[role="status"]')?.getAttribute('title')).toContain('The project folder on Mac mini is gone')
    expect(rows()).toEqual([])
  })
})

describe('Opening and saving a file of a thread on another computer', () => {
  const READY = { metadata: { lifecycle: 'ready', generation: 1 }, execution: { projectPath: '/remote/worktree', primaryPath: '/remote/project', lifecycle: 'ready' } }

  function fileBridge(getStatus: () => Promise<unknown>) {
    const getFilesRoot = vi.fn(async () => { throw new Error("Error invoking remote method 'app:getFilesRoot': files.root is not available from another computer") })
    const readFileInWorkspace = vi.fn(async () => ({ content: 'const a = 1\n' }))
    const writeFile = vi.fn(async () => undefined)
    const { listDir } = bridge(getStatus)
    const mousse = (window as unknown as { mousse: { app: Record<string, unknown>; fs: Record<string, unknown> } }).mousse
    Object.assign(mousse.app, { getFilesRoot })
    Object.assign(mousse.fs, { readFileInWorkspace, writeFile, readFile: vi.fn(), readFileDetails: vi.fn() })
    useComputersStore.setState({ loaded: true, routed: true, byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: true } } })
    return { getFilesRoot, readFileInWorkspace, writeFile, listDir, mousse }
  }

  async function showFiles() {
    showRemoteThread(qualifyId(NODE, 'p1'))
    await act(async () => root.render(createElement(Fragment, null, createElement(FilesPanel), createElement(ToastHost))))
    await flush()
  }

  // A chat link, an edit card's Open file, the Changes tab and Files search name the file either way.
  it.each([
    ['its full path on that computer', '/remote/worktree/src/app.ts'],
    ['a path relative to its folder', 'src/app.ts']
  ])('opens a linked file by %s, edits it and saves it there', async (_case, linked) => {
    const { getFilesRoot, readFileInWorkspace, writeFile } = fileBridge(async () => READY)
    await showFiles()
    await act(async () => openFileInPanel({ path: linked, threadId: REMOTE }))
    await flush()
    // The folder came from that computer's workspace lookup; the file is read there, by the thread.
    expect(getFilesRoot).not.toHaveBeenCalled()
    expect(readFileInWorkspace).toHaveBeenCalledWith('src/app.ts', REMOTE, undefined)
    expect(editor.props?.value).toBe('const a = 1\n')
    expect(editor.props?.options?.readOnly).toBe(false)
    expect(host.textContent).not.toContain('Read-only')
    await act(async () => editor.props!.onChange!('const a = 2\n'))
    await vi.waitFor(() => expect(writeFile).toHaveBeenCalledWith('src/app.ts', 'const a = 2\n', undefined, REMOTE, undefined, undefined))
  })

  it('opens a linked file of a worktree that computer retired, bringing the worktree back there first', async () => {
    const { state, getStatus, restoringListDir } = retiredThere()
    const { readFileInWorkspace, listDir } = fileBridge(getStatus)
    listDir.mockImplementation(restoringListDir)
    await showFiles()
    // Retired again after the shown panel brought it back: only the link can restore it now.
    state.restored = false
    state.restores = 0
    listDir.mockClear()
    await act(async () => openFileInPanel({ path: '/remote/worktree/src/app.ts', threadId: REMOTE }))
    await flush()
    expect(state.restores).toBe(1)
    expect(readFileInWorkspace).toHaveBeenCalledWith('src/app.ts', REMOTE, undefined)
    expect(listDir.mock.invocationCallOrder[0]).toBeLessThan(readFileInWorkspace.mock.invocationCallOrder[0]!)
    expect(document.body.textContent).not.toContain('is unavailable')
  })

  it('refuses a linked file outside the folder of a worktree that computer retired, without bringing it back', async () => {
    const { state, getStatus, restoringListDir } = retiredThere()
    const { readFileInWorkspace, listDir } = fileBridge(getStatus)
    listDir.mockImplementation(restoringListDir)
    showRemoteThread(qualifyId(NODE, 'p1'))
    useAppStore.setState({ mainView: 'chat' as never })
    // Files kept hidden, so only the link could restore the worktree.
    await act(async () => root.render(createElement(Fragment, null, createElement(FilesPanel, { showing: false }), createElement(ToastHost))))
    await flush()
    await act(async () => openFileInPanel({ path: '/etc/hosts', threadId: REMOTE }))
    await flush()
    expect(document.body.textContent).toContain('hosts is outside the thread’s folder. Open it on Mac mini.')
    expect(state.restores).toBe(0)
    expect(listDir).not.toHaveBeenCalled()
    expect(readFileInWorkspace).not.toHaveBeenCalled()
  })

  it('says to update Mousse there when that computer cannot save yet, and keeps the edit', async () => {
    const { writeFile } = fileBridge(async () => READY)
    writeFile.mockRejectedValue(new Error("Error invoking remote method 'fs:writeFile': Error: Update Mousse on Mac mini to do this."))
    await showFiles()
    await act(async () => openFileInPanel({ path: 'src/app.ts', threadId: REMOTE }))
    await flush()
    await act(async () => editor.props!.onChange!('const a = 2\n'))
    await vi.waitFor(() => expect(host.textContent).toContain('Autosave failed: Update Mousse on Mac mini to do this.'))
    expect(editor.props?.value).toBe('const a = 2\n')
  })

  it.each([
    ['is outside the thread’s folder', async () => READY, '/etc/hosts', 'hosts is outside the thread’s folder. Open it on Mac mini.'],
    ['climbs out of the thread’s folder', async () => READY, '../secrets.txt', 'secrets.txt is outside the thread’s folder. Open it on Mac mini.'],
    ['is on a computer that does not answer', async () => { throw new Error('Mac mini is offline.') }, 'src/app.ts', 'The thread’s folder on Mac mini is unavailable.']
  ])('says why a linked file that %s does not open, and reads nothing', async (_case, getStatus, linked, said) => {
    const { readFileInWorkspace, mousse } = fileBridge(getStatus)
    await showFiles()
    await act(async () => openFileInPanel({ path: linked, threadId: REMOTE }))
    await flush()
    expect(document.body.textContent).toContain(said)
    expect(readFileInWorkspace).not.toHaveBeenCalled()
    expect(mousse.fs.readFile).not.toHaveBeenCalled()
    expect(mousse.fs.readFileDetails).not.toHaveBeenCalled()
  })
})

describe('Terminal of a thread on another computer', () => {
  it('opens one with no folder named here, without waiting on the folder lookup', async () => {
    // The lookup never answers: the terminal there starts in the thread's own folder and needs none.
    const { create } = bridge(() => new Promise(() => undefined))
    showRemoteThread(qualifyId(NODE, 'p1'))
    useAppStore.setState({ mainView: 'terminal', projectTerminalTabs: [] })
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    const newTerminal = [...host.querySelectorAll('button')].find((button) => button.textContent === 'New terminal')
    expect(newTerminal).toBeDefined()
    await act(async () => newTerminal!.click())
    await flush()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ threadId: REMOTE }))
    expect(create.mock.calls[0]![0]).not.toHaveProperty('cwd')
    expect(host.querySelector('.xterm-wrapper[data-pty-id="pty-remote"]')).not.toBeNull()
  })
})

describe('Terminals already running on the thread’s computer', () => {
  const OWNER_SHELL = { ptyId: 'pty-owner', agentId: '__project-shell__:mac-tab' }

  /** The thread's computer lists `listed` (one answer per call, the last repeated); `emit` prints like a terminal there. */
  function ownerBridge(listed: Array<Array<{ ptyId: string; agentId: string }>>, isAlive = async () => true) {
    let output: ((payload: { ptyId: string; data: string }) => void) | undefined
    const answers = [...listed]
    const list = vi.fn(async (_threadId?: string) => (answers.length > 1 ? answers.shift()! : answers[0]!))
    const kill = vi.fn(async () => undefined)
    const detach = vi.fn(async (_ptyId: string, _threadId?: string) => undefined)
    const { create } = bridge(() => new Promise(() => undefined))
    const mousse = (window as unknown as { mousse: { pty: Record<string, unknown> } }).mousse
    Object.assign(mousse.pty, { list, kill, detach, isAlive: vi.fn(isAlive), onData: (cb: typeof output) => { output = cb; return () => undefined } })
    useComputersStore.setState({ loaded: true, routed: true, byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: true } } })
    return { list, kill, detach, create, emit: (ptyId: string, data: string) => act(() => output?.({ ptyId, data })) }
  }

  function showTerminals() {
    showRemoteThread(qualifyId(NODE, 'p1'))
    useAppStore.setState({ mainView: 'terminal', openedSurfaceKinds: ['terminal'], projectTerminalTabs: [] })
  }

  const wrappers = (ptyId: string) => host.querySelectorAll(`.xterm-wrapper[data-pty-id="${ptyId}"]`).length
  const tabsOf = (ptyId: string) => useAppStore.getState().projectTerminalTabs.filter((tab) => tab.ptyId === ptyId)
  const nextList = async () => { await act(async () => { vi.advanceTimersByTime(5000) }); await flush() }

  it('shows each one in its own tab with its output, starting no shell, however often the list is read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { list, create, emit } = ownerBridge([[OWNER_SHELL, { ptyId: 'pty-agent', agentId: 'agent-1' }]])
    showTerminals()
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(list).toHaveBeenCalledWith(REMOTE)
    expect(tabsOf('pty-owner')).toEqual([expect.objectContaining({ ownerThreadId: REMOTE, attached: true })])
    expect(wrappers('pty-owner')).toBe(1)
    // An agent's own terminal is not a person's tab.
    expect(wrappers('pty-agent')).toBe(0)
    emit('pty-owner', 'owner$ ')
    emit('pty-owner', 'next line')
    expect(xterm.written.get('pty-owner')).toEqual(['owner$ ', 'next line'])
    await nextList()
    await nextList()
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(tabsOf('pty-owner')).toHaveLength(1)
    expect(wrappers('pty-owner')).toBe(1)
    expect(create).not.toHaveBeenCalled()
  })

  it('leaves it running there when the panel goes away or its tab is closed, and does not list it again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { kill, detach } = ownerBridge([[OWNER_SHELL]])
    showTerminals()
    // A shell of this computer stays open beside it, so the panel stays on screen and keeps listing.
    useAppStore.getState().addProjectTerminalTab(REMOTE, { local: true })
    const both = () => createElement(Fragment, null, createElement(MainViewTabs), createElement(ProjectTerminalPanel))
    await act(async () => root.render(both()))
    await flush()
    expect(tabsOf('pty-owner')).toHaveLength(1)
    // The panel goes away (another view, a reload) and comes back: nothing is stopped.
    await act(async () => root.render(createElement(MainViewTabs)))
    await act(async () => root.render(both()))
    await flush()
    // Each tab says which computer it runs on, since both are shown in this thread.
    const closeButtons = [...host.querySelectorAll<HTMLButtonElement>('.main-view-tab-close')]
    expect(closeButtons.map((button) => button.getAttribute('aria-label'))).toEqual(['Close Terminal · This computer', 'Close Terminal 2 · Mac mini'])
    // Nothing is let go of until its tab closes; then this computer stops reading it, and nothing is stopped there.
    expect(detach).not.toHaveBeenCalled()
    await act(async () => closeButtons[1]!.click())
    await flush()
    expect(tabsOf('pty-owner')).toHaveLength(0)
    expect(detach.mock.calls).toEqual([['pty-owner', REMOTE]])
    expect(useAppStore.getState().mainView).toBe('terminal')
    await nextList()
    expect(tabsOf('pty-owner')).toHaveLength(0)
    expect(kill).not.toHaveBeenCalled()
  })

  // Why the list failed, as the window's call reports it: the switch for this device's terminals is off there, or that
  // computer is offline, or no answer came in time.
  it.each([
    {
      why: 'its terminals are off for this computer',
      error: new Error("Error invoking remote method 'pty:list': Error: Terminals from this device are off on Mac mini."),
      says: 'Terminals from this computer are off on Mac mini. On Mac mini, open Devices and turn on Terminals for this computer.'
    },
    {
      why: 'that computer is offline',
      error: { code: 'computer_offline', message: 'Mac mini is offline.' },
      says: 'Terminals running there can’t be shown. Mac mini is offline.'
    },
    {
      why: 'no answer came in time',
      error: { code: 'service_timeout', message: 'Request timeout: pty.list' },
      says: 'Terminals running there can’t be shown.'
    }
  ])('says why they are not shown when $why, and shows them on Retry', async ({ error, says }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    // A terminal no earlier test closed (a closed one is not listed again).
    const shell = { ptyId: 'pty-unlisted', agentId: OWNER_SHELL.agentId }
    const { list } = ownerBridge([[shell]])
    list.mockRejectedValueOnce(error)
    showTerminals()
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    const notice = () => [...host.querySelectorAll('[role="status"]')].find((row) => row.textContent?.includes('Retry'))
    expect(notice()?.textContent).toContain(says)
    expect(tabsOf('pty-unlisted')).toHaveLength(0)
    // A shell of this window can still be opened meanwhile: the line does not take the panel's place.
    expect([...host.querySelectorAll('button')].some((button) => button.textContent === 'New terminal')).toBe(true)
    const retry = [...notice()!.querySelectorAll('button')].find((button) => button.textContent === 'Retry')!
    await act(async () => retry.click())
    await flush()
    expect(list).toHaveBeenCalledTimes(2)
    expect(notice()).toBeUndefined()
    expect(tabsOf('pty-unlisted')).toHaveLength(1)
  })

  it('keeps what Retry found when an older list fails after it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const shell = { ptyId: 'pty-after-retry', agentId: OWNER_SHELL.agentId }
    const { list } = ownerBridge([[shell]])
    let failPoll: (error: unknown) => void = () => undefined
    list
      .mockRejectedValueOnce(new Error('Mac mini is offline.'))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (failPoll = reject)))
    showTerminals()
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    const notice = () => [...host.querySelectorAll('[role="status"]')].find((row) => row.textContent?.includes('Retry'))
    expect(notice()).toBeDefined()
    // The next poll goes out and is slow; Retry is answered first.
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(list).toHaveBeenCalledTimes(2)
    await act(async () => [...notice()!.querySelectorAll('button')].find((button) => button.textContent === 'Retry')!.click())
    await flush()
    expect(notice()).toBeUndefined()
    expect(tabsOf('pty-after-retry')).toHaveLength(1)
    // The older poll then fails: what Retry found stands.
    await act(async () => failPoll(new Error('Mac mini is offline.')))
    await flush()
    expect(notice()).toBeUndefined()
  })

  it('keeps it in the same tab through a moment its computer does not answer, and shows its output when it is back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const shell = { ptyId: 'pty-outage', agentId: OWNER_SHELL.agentId }
    // The liveness check is lost (offline, a timeout), not answered "gone"; the computer answers again afterwards.
    const isAlive = vi.fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('Mac mini is offline.'))
      .mockResolvedValue(true)
    const { list, create, emit } = ownerBridge([[shell]], isAlive)
    showTerminals()
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(isAlive).toHaveBeenCalled()
    expect(tabsOf('pty-outage')).toEqual([expect.objectContaining({ attached: true, exited: false })])
    const [tab] = tabsOf('pty-outage')
    await nextList()
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2)
    emit('pty-outage', 'still here')
    // The same tab, its terminal and its output: nothing marked exited, no second tab, no new shell.
    expect(useAppStore.getState().projectTerminalTabs).toEqual([expect.objectContaining({ id: tab!.id, ptyId: 'pty-outage', exited: false })])
    expect(wrappers('pty-outage')).toBe(1)
    expect(xterm.written.get('pty-outage')).toEqual(['still here'])
    expect(host.textContent).not.toContain('Shell exited')
    expect(create).not.toHaveBeenCalled()
  })

  it('keeps a shell this window opened there in its tab through a moment its computer does not answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const isAlive = vi.fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('Mac mini is offline.'))
      .mockResolvedValue(true)
    const { list, create, kill, emit } = ownerBridge([[{ ptyId: 'pty-mine', agentId: '__project-shell__:mine' }]], isAlive)
    showTerminals()
    // Opened here before (a reload since): its tab names the shell running there.
    useAppStore.setState({ projectTerminalTabs: [{ id: 'mine', ownerThreadId: REMOTE, ptyId: 'pty-mine', title: 'Terminal', exited: false }] })
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(isAlive).toHaveBeenCalled()
    await nextList()
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2)
    emit('pty-mine', 'still here')
    // The same tab and shell: not stopped, not started again, not listed into a second tab.
    expect(useAppStore.getState().projectTerminalTabs).toEqual([expect.objectContaining({ id: 'mine', ptyId: 'pty-mine', exited: false })])
    expect(useAppStore.getState().projectTerminalTabs[0]).not.toHaveProperty('attached')
    expect(wrappers('pty-mine')).toBe(1)
    expect(xterm.written.get('pty-mine')).toEqual(['still here'])
    expect(create).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it('ignores a "gone" answer about a terminal its tab no longer shows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let answerOld: (alive: boolean) => void = () => undefined
    // The first check (about the found terminal) waits; later checks (the replacement) say it runs.
    const isAlive = vi.fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { answerOld = resolve }))
      .mockResolvedValue(true)
    ownerBridge([[{ ptyId: 'pty-found', agentId: OWNER_SHELL.agentId }], []], isAlive)
    showTerminals()
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    const [tab] = tabsOf('pty-found')
    expect(isAlive).toHaveBeenCalled()
    // While that check runs, the terminal ended and its tab got a new one.
    act(() => useAppStore.getState().updateProjectTerminalTab(tab!.id, { ptyId: 'pty-new', attached: false }))
    await act(async () => answerOld(false))
    await flush()
    expect(useAppStore.getState().projectTerminalTabs.find((entry) => entry.id === tab!.id))
      .toEqual(expect.objectContaining({ ptyId: 'pty-new', exited: false }))
  })

  it('does not start one again from here when it has ended there', async () => {
    // Another terminal than the one closed above: a closed one is not listed again in this window.
    const { create } = ownerBridge([[{ ptyId: 'pty-ended', agentId: OWNER_SHELL.agentId }], []], async () => false)
    showTerminals()
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(useAppStore.getState().projectTerminalTabs).toEqual([expect.objectContaining({ ptyId: null, exited: true, attached: true })])
    expect(host.textContent).toContain('Shell exited')
    expect(create).not.toHaveBeenCalled()
  })
})

describe('A terminal of this computer in a thread of another computer', () => {
  const REMOTE_PROJECT = qualifyId(NODE, 'p1')
  const ORIGIN = `origin_${'a'.repeat(64)}`

  function showLocalTerminal(localCheckout: string | null) {
    const { create } = bridge(() => new Promise(() => undefined))
    const mousse = (window as unknown as { mousse: { pty: Record<string, unknown> } }).mousse
    const write = vi.fn(async () => undefined)
    const resize = vi.fn(async () => undefined)
    Object.assign(mousse.pty, { write, resize })
    showRemoteThread(REMOTE_PROJECT)
    useAppStore.setState({
      mainView: 'terminal',
      projectTerminalTabs: [],
      projects: [
        { id: REMOTE_PROJECT, node: NODE, name: 'app', path: '/Users/me/app', repositoryOrigin: ORIGIN },
        ...(localCheckout ? [{ id: 'here', name: 'app', path: localCheckout, repositoryOrigin: ORIGIN }] : [])
      ] as never
    })
    useAppStore.getState().addProjectTerminalTab(REMOTE, { local: true })
    return { create, write, resize }
  }

  it.each([
    ['this computer’s checkout of the thread’s repository', 'J:\\work\\app'],
    ['the home folder when there is no checkout here', null]
  ])('starts in %s, as no thread’s, and types and resizes here', async (_case, checkout) => {
    const { create, write, resize } = showLocalTerminal(checkout)
    await act(async () => root.render(createElement(ProjectTerminalPanel)))
    await flush()
    expect(create).toHaveBeenCalledTimes(1)
    // No thread, so the shell is this computer's alone; never the other computer's folder.
    const request = create.mock.calls[0]![0]
    expect(request.threadId).toBeNull()
    // With no folder named, this computer's main process opens it in the home folder (`pty:create`).
    if (checkout) expect(request.cwd).toBe(checkout)
    else expect(request).not.toHaveProperty('cwd')
    expect(useAppStore.getState().projectTerminalTabs[0]).toMatchObject({ ownerThreadId: REMOTE, local: true, ptyId: 'pty-remote' })
    await act(async () => xterm.typing.get('pty-remote')!('ls\r'))
    expect(write).toHaveBeenCalledWith('pty-remote', 'ls\r', undefined)
    await vi.waitFor(() => expect(resize).toHaveBeenCalled())
    expect(resize.mock.calls.every((call) => call[3] === undefined)).toBe(true)
  })
})
