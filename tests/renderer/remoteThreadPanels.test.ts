// @vitest-environment jsdom
// The Files and Terminal tabs of a thread that runs on another computer. `files.root` is answered for a window of the
// thread's own computer only (the router refuses it from another), so the bridge here refuses it the same way.
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileEntry } from '../../src/shared/types'
import { qualifyId } from '../../src/shared/threadRef'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { handedFileTabPath, useFileWorkspaceStore } from '../../src/renderer/stores/filesStore'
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
    ['is outside the thread’s folder', async () => READY, '/etc/hosts', 'hosts is outside the thread’s folder. Open it on Mac mini.'],
    ['uses a home-relative path (~/)', async () => READY, '~/.mousse/brain/writeup.md', 'writeup.md is outside the thread’s folder. Open it on Mac mini.'],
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

  describe('a file a reply handed over', () => {
    const handed = (fileId: string, path: string, name = path.split('/').pop()!) =>
      ({ threadId: REMOTE, messageId: 'message-1', fileId, name, path, size: 5, type: 'text' as const })

    function handedBridge(getStatus: () => Promise<unknown>) {
      const files = fileBridge(getStatus)
      const handedFile = vi.fn(async () => ({ data: new TextEncoder().encode('hello'), mimeType: 'text/plain', size: 5, mtimeMs: 7, changed: true }))
      const handedFileMedia = vi.fn(async () => ({ url: 'mousse-media://clip', mimeType: 'video/mp4', size: 9, mtimeMs: 3 }))
      const saveHandedFile = vi.fn(async () => '/home/me/notes.txt')
      const releaseMediaUrl = vi.fn(async () => undefined)
      const mousse = files.mousse as unknown as { threads?: Record<string, unknown>; fs: Record<string, unknown> }
      mousse.threads = { ...mousse.threads, handedFile, handedFileMedia, saveHandedFile }
      Object.assign(mousse.fs, { releaseMediaUrl })
      return { ...files, handedFile, handedFileMedia, saveHandedFile, releaseMediaUrl }
    }

    const button = (label: string) => [...document.body.querySelectorAll('button')].find((element) => element.textContent?.includes(label) || element.getAttribute('aria-label') === label)

    // Allowed by the reply and the file's id: outside the thread's folder, with that folder unavailable, it still opens.
    it('opens read-only in its own tab, read by the reply and its id, never by its path', async () => {
      const { handedFile, saveHandedFile, readFileInWorkspace, mousse } = handedBridge(async () => { throw new Error('Mac mini is offline.') })
      await showFiles()
      await act(async () => openFileInPanel({ path: '/etc/notes.txt', threadId: REMOTE, handed: handed('hf_1', '/etc/notes.txt') }))
      await act(async () => openFileInPanel({ path: '/tmp/notes.txt', threadId: REMOTE, handed: handed('hf_2', '/tmp/notes.txt') }))
      await flush()
      expect(handedFile).toHaveBeenCalledWith(REMOTE, 'message-1', 'hf_2')
      // Its text shows once the read-only viewer's chunk loads.
      await vi.waitFor(() => expect(editor.props?.value).toBe('hello'))
      expect(editor.props?.options?.readOnly).toBe(true)
      expect(host.textContent).toContain('Changed since it was handed over.')
      expect(document.body.textContent).not.toContain('outside the thread’s folder')
      // Two files of one name are two tabs, each kept with what reads it.
      const workspace = Object.values(useFileWorkspaceStore.getState().workspaces)[0]!
      expect(workspace.openPaths).toHaveLength(2)
      expect(workspace.openPaths.map((path) => workspace.targets?.[path]?.handed?.fileId)).toEqual(['hf_1', 'hf_2'])
      await act(async () => button('Save as…')!.click())
      await flush()
      expect(saveHandedFile).toHaveBeenCalledWith(REMOTE, 'message-1', 'hf_2', 'notes.txt', { size: 5, mtimeMs: 7 }, expect.any(Function))
      expect(readFileInWorkspace).not.toHaveBeenCalled()
      expect(mousse.fs.readFile).not.toHaveBeenCalled()
      expect(mousse.fs.readFileDetails).not.toHaveBeenCalled()
    })

    // Save as… refuses a file that changed since it was shown; opening it again from its reply shows the new version.
    it('reads it again when opened again, and saves the version now shown', async () => {
      const { handedFile, saveHandedFile } = handedBridge(async () => READY)
      await showFiles()
      await act(async () => openFileInPanel({ path: '/etc/notes.txt', threadId: REMOTE, handed: handed('hf_1', '/etc/notes.txt') }))
      await flush()
      handedFile.mockResolvedValue({ data: new TextEncoder().encode('hello!'), mimeType: 'text/plain', size: 6, mtimeMs: 8, changed: true })
      await act(async () => openFileInPanel({ path: '/etc/notes.txt', threadId: REMOTE, handed: handed('hf_1', '/etc/notes.txt') }))
      await flush()
      expect(handedFile).toHaveBeenCalledTimes(2)
      await vi.waitFor(() => expect(editor.props?.value).toBe('hello!'))
      await act(async () => button('Save as…')!.click())
      await flush()
      expect(saveHandedFile).toHaveBeenCalledWith(REMOTE, 'message-1', 'hf_1', 'notes.txt', { size: 6, mtimeMs: 8 }, expect.any(Function))
    })

    // A file of the folder whose name starts like a handed tab's is still a file of the folder.
    it('leaves a file of the folder named handed:… to open from the folder', async () => {
      const { handedFile, readFileInWorkspace } = handedBridge(async () => READY)
      await showFiles()
      await act(async () => openFileInPanel({ path: 'handed:report.md', threadId: REMOTE }))
      await flush()
      expect(readFileInWorkspace).toHaveBeenCalledWith('handed:report.md', REMOTE, undefined)
      expect(handedFile).not.toHaveBeenCalled()
      expect(host.textContent).not.toContain('can’t be opened here any more')
    })

    it('says one too large to show here can be saved, and saves it', async () => {
      const { handedFile, saveHandedFile } = handedBridge(async () => READY)
      handedFile.mockRejectedValue(Object.assign(new Error('too large'), { code: 'file_too_large' }))
      await showFiles()
      await act(async () => openFileInPanel({ path: '/remote/worktree/big.log', threadId: REMOTE, handed: handed('hf_big', '/remote/worktree/big.log') }))
      await flush()
      expect(host.textContent).toContain('big.log is too large to open here. Save a copy, or open it on Mac mini.')
      expect(button('Retry open')).toBeDefined()
      await act(async () => button('Save as…')!.click())
      await flush()
      expect(saveHandedFile).toHaveBeenCalledWith(REMOTE, 'message-1', 'hf_big', 'big.log', undefined, expect.any(Function))
    })

    it('reopens a kept tab by the reply and its id, never by its path', async () => {
      const { handedFile, readFileInWorkspace, mousse } = handedBridge(async () => READY)
      const file = handed('hf_1', '/etc/notes.txt')
      const path = handedFileTabPath(file)
      useFileWorkspaceStore.setState({ workspaces: { [`default::${qualifyId(NODE, 'p1')}::${REMOTE}`]: { openPaths: [path], activePath: path, targets: { [path]: { path: file.path, handed: file } } } } })
      await showFiles()
      expect(handedFile).toHaveBeenCalledWith(REMOTE, 'message-1', 'hf_1')
      await vi.waitFor(() => expect(editor.props?.value).toBe('hello'))
      expect(readFileInWorkspace).not.toHaveBeenCalled()
      expect(mousse.fs.readFile).not.toHaveBeenCalled()
    })

    it('streams a video from there and lets the stream go when the tab closes', async () => {
      const { handedFileMedia, releaseMediaUrl, handedFile } = handedBridge(async () => READY)
      await showFiles()
      await act(async () => openFileInPanel({ path: '/remote/clip.mp4', threadId: REMOTE, handed: { ...handed('hf_clip', '/remote/clip.mp4'), type: 'other' } }))
      await flush()
      expect(handedFileMedia).toHaveBeenCalledWith(REMOTE, 'message-1', 'hf_clip', '/remote/clip.mp4')
      expect(handedFile).not.toHaveBeenCalled()
      expect(releaseMediaUrl).not.toHaveBeenCalled()
      await act(async () => button('Close preview')!.click())
      await flush()
      expect(releaseMediaUrl).toHaveBeenCalledWith('mousse-media://clip')
    })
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
})
