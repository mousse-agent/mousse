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
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    loadAddon() {}
    open(parent: HTMLElement) { parent.appendChild(document.createElement('div')).className = 'xterm' }
    onData() { return { dispose() {} } }
    focus() {}
    write() {}
    dispose() {}
  }
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return { cols: 80, rows: 24 } } } }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
const { ProjectTerminalPanel } = await import('../../src/renderer/components/ProjectTerminalPanel')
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
    pty: { list: async () => [], isAlive: async () => true, create, resize: async () => undefined, kill: async () => undefined, onData: () => () => undefined, onExit: () => () => undefined },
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
    ['is outside the thread’s folder', async () => READY, '/etc/hosts', 'This file is outside the thread’s folder on Mac mini.'],
    ['climbs out of the thread’s folder', async () => READY, '../secrets.txt', 'This file is outside the thread’s folder on Mac mini.'],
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
