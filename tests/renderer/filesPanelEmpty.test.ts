// @vitest-environment jsdom
import { mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, posix, resolve, win32 } from 'node:path'
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reloadWindow } from '../../src/renderer/services/reloadWindow'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { fileWorkspaceScope, useFileWorkspaceStore } from '../../src/renderer/stores/filesStore'
import type { FilesChangedEvent, GitThreadHead, MainView, Thread } from '../../src/shared/types'
import { ownedTemp } from '../support/tmp'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@monaco-editor/react', () => ({
  default: ({ value, onChange, options }: { value: string; onChange: (value: string) => void; options: { readOnly?: boolean; ariaLabel?: string } }) =>
    createElement('textarea', { className: 'editor-stub', value, readOnly: options.readOnly, 'aria-label': options.ariaLabel, onChange: (event) => onChange(event.currentTarget.value) })
}))
vi.mock('../../src/renderer/components/editors/MarkdownDocumentEditor', () => ({ MarkdownDocumentEditor: () => null }))
// The tree stub offers one file to open and shows which folder it lists.
vi.mock('../../src/renderer/components/FileTree', () => ({
  FileTreeToolbar: () => null,
  FileTree: ({ onSelectFile, filesRoot, listRoot }: { onSelectFile: (path: string) => void; filesRoot: string; listRoot?: string }) =>
    createElement('button', {
      type: 'button', className: 'tree-stub file-tree-row', 'data-path': 'notes.txt', 'data-root': filesRoot, 'data-list-root': listRoot ?? '',
      onClick: () => onSelectFile('notes.txt')
    }, 'notes.txt')
}))

const { MainViewTabs } = await import('../../src/renderer/components/MainViewTabs')
const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')
const { forgetFollowedFolders } = await import('../../src/renderer/lib/filesChanged')
const { forgetThreadLocations } = await import('../../src/renderer/hooks/useActiveProjectPath')
const { ToastHost, dismissToast } = await import('../../src/renderer/components/ui/Toast')

let root: Root
let host: HTMLElement
let listDir: ReturnType<typeof vi.fn>
let filesChanged: ((event: FilesChangedEvent) => void) | undefined
const worktreeChanged = (threadId: string) => filesChanged?.({ threadId, changed: ['folder', 'files', 'git'] })
const initialApp = useAppStore.getState()
const initialFiles = useFileWorkspaceStore.getState()
const threadFolders: Record<string, string | null> = {}
const threadHeads: Record<string, GitThreadHead> = {}

beforeEach(() => {
  forgetThreadLocations()
  forgetFollowedFolders()
  useAppStore.setState({ openedSurfaceKinds: ['files'], mainView: 'files' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  listDir = vi.fn(async (_dir: string, _project?: string, _thread?: string | null, folder?: string) => {
    if (folder === '/missing') throw new Error('ENOENT: no such file or directory')
    return []
  })
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: {
      getFilesRoot: async (threadId?: string | null) => (threadId ? threadFolders[threadId] ?? '/home/me' : '/home/me'),
      getActiveProjectPath: async (threadId?: string | null) => (threadId ? threadFolders[threadId] ?? null : null)
    },
    git: {
      heads: async ({ threadIds }: { threadIds: string[] }) => ({ threads: Object.fromEntries(threadIds.map((id) => [id, threadHeads[id] ?? { project: true }])) })
    },
    workspace: { getStatus: async () => ({}) },
    fs: {
      // Not watched yet: a test that is about a change says so itself.
      follow: () => new Promise(() => undefined),
      onChanged: (listener: typeof filesChanged) => {
        filesChanged = listener
        return () => { filesChanged = undefined }
      },
      readFile: async () => 'hello',
      // A thread file's bound read, answered by the test's own `readFileDetails` or `readFile`, from the thread's folder.
      readFileInWorkspace: async (path: string, threadId: string) => {
        const fs = window.mousse.fs
        const file = typeof fs.readFileDetails === 'function'
          ? await fs.readFileDetails(path, undefined, threadId, undefined)
          : { content: await fs.readFile(path, undefined, threadId, undefined) }
        return { ...file, workspaceRoot: threadFolders[threadId] ?? '/repo' }
      },
      writeFile: async () => undefined, readAsset: async () => null, listDir, listDrives: async () => ({ home: '/home/me', drives: [{ path: '/', label: '/' }] })
    },
    threads: { select: async () => undefined }
  }
  window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialApp, true)
  useFileWorkspaceStore.setState(initialFiles, true)
  for (const key of Object.keys(threadFolders)) delete threadFolders[key]
  for (const key of Object.keys(threadHeads)) delete threadHeads[key]
})

const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const tree = () => host.querySelector<HTMLButtonElement>('.tree-stub')!
const mountFiles = () => act(async () => root.render(createElement(Fragment, null, createElement(MainViewTabs), createElement(FilesPanel))))
const openLink = (path: string) => act(async () => {
  window.dispatchEvent(new CustomEvent('mousse:open-file', { detail: { path } }))
})
const browseTo = async (folder: string) => {
  if (!tree()) await act(async () => host.querySelector<HTMLButtonElement>('.main-view-tab-select[title="Files"]')!.click())
  await act(async () => {
    tree().dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  const input = host.querySelector<HTMLInputElement>('.files-path-input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, folder)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
}
const editor = () => host.querySelector<HTMLTextAreaElement>('.editor-stub')
const editText = (value: string) => act(async () => {
  const field = editor()!
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
  field.dispatchEvent(new Event('input', { bubbles: true }))
})
async function restoreFileTabs() {
  const storageKey = useFileWorkspaceStore.persist.getOptions().name
  const saved = localStorage.getItem(storageKey)!
  await act(async () => root.unmount())
  root = createRoot(host)
  useFileWorkspaceStore.setState(initialFiles, true)
  localStorage.setItem(storageKey, saved)
  await useFileWorkspaceStore.persist.rehydrate()
  await mountFiles()
}
// A thread opened for the first time starts with an empty side panel, so a test that opens one shows Files in it.
const filesOpen = { openedSurfaceKinds: ['files'] as MainView[], mainView: 'files' as const }

function startedThread(id: string): Thread {
  return { id, name: id, startedAt: '2026-11-01T00:00:00.000Z' } as unknown as Thread
}

describe('Files panel without an open file', () => {
  it('shows the contents of a thread file from a legacy service in a read-only editor', async () => {
    useAppStore.setState({ activeThreadId: 't1', threads: [startedThread('t1')] })
    window.mousse.fs.readFileInWorkspace = async () => ({ content: 'legacy file contents' })
    await act(async () => root.render(createElement(Fragment, null, createElement(MainViewTabs), createElement(FilesPanel))))
    await flush()
    await act(async () => tree().click())
    await flush()
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="notes.txt"]')
    expect(editor?.value).toBe('legacy file contents')
    expect(editor?.readOnly).toBe(true)
    expect(host.textContent).toContain('Read-only until the service is updated')
  })

  it('restores a browsed file on a healthy drive even while the checkout lookup is pending or fails', async () => {
    const threadId = 'unavailable-worktree'
    threadFolders[threadId] = 'C:\\checkout'
    useAppStore.setState({ activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1', worktreeEnabled: true }] })
    const readFile = vi.fn(async (name: string, _project?: string, _thread?: string | null, folder?: string) => {
      if (folder !== 'D:\\notes' || name !== 'saved.txt') throw new Error('Worktree drive not answering')
      return 'saved notes on D:'
    })
    window.mousse.fs.readFile = readFile
    await mountFiles()
    await openLink('D:/notes/saved.txt')
    expect(editor()?.value).toBe('saved notes on D:')

    let failRoot!: (error: Error) => void
    const rootLookup = new Promise<string>((_resolve, reject) => { failRoot = reject })
    window.mousse.app.getFilesRoot = () => rootLookup
    readFile.mockClear()
    await restoreFileTabs()
    expect(readFile).toHaveBeenCalledWith('saved.txt', undefined, threadId, 'D:\\notes')
    expect(editor()?.value).toBe('saved notes on D:')
    await act(async () => failRoot(new Error('Worktree drive not answering')))
    expect(editor()?.value).toBe('saved notes on D:')
  })

  it.each(['new pick during checkout outage', 'legacy tab reopened after checkout recovery'])('opens a healthy browsed file (%s)', async (scenario) => {
    const threadId = 'browsed-outside-checkout'
    const projectId = 'p1'
    const checkout = 'C:\\checkout'
    const folder = 'D:\\notes'
    const path = win32.join(folder, 'notes.txt')
    const scope = fileWorkspaceScope(useAppStore.getState().profileId, threadId, projectId)
    const legacy = scenario === 'legacy tab reopened after checkout recovery'
    threadFolders[threadId] = checkout
    useAppStore.setState({ ...filesOpen, activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId }] })
    if (legacy) useFileWorkspaceStore.setState({ workspaces: { [scope]: { openPaths: [path], activePath: path } } })
    const readFile = vi.fn(async (name: string, _project?: string, _thread?: string | null, root?: string) => {
      if (root !== folder || name !== 'notes.txt') throw new Error('Path is outside the project root')
      return 'healthy browsed notes'
    })
    window.mousse.fs.readFile = readFile

    await mountFiles()
    if (legacy) expect(host.textContent).toContain('Path is outside the project root')
    await browseTo(folder)
    window.mousse.app.getFilesRoot = async () => { throw new Error('Checkout drive not answering') }
    await act(async () => worktreeChanged(threadId))
    expect(tree().dataset.listRoot).toBe(folder)
    if (legacy) {
      window.mousse.app.getFilesRoot = async () => checkout
      await act(async () => worktreeChanged(threadId))
    }

    readFile.mockClear()
    await act(async () => tree().click())
    expect(readFile).toHaveBeenCalledWith('notes.txt', undefined, threadId, folder)
    expect(editor()?.value).toBe('healthy browsed notes')
    expect(host.querySelectorAll('[aria-label="Close notes.txt"]')).toHaveLength(1)

    readFile.mockClear()
    await restoreFileTabs()
    expect(readFile).toHaveBeenCalledWith('notes.txt', undefined, threadId, folder)
  })

  it.each(['saved target', 'older path-only snapshot'])('keeps a restored checkout file scoped to the thread (%s)', async (snapshot) => {
    const threadId = 'recovering-checkout'
    const projectId = 'p1'
    const project = 'C:\\checkout'
    const worktree = 'C:\\worktrees\\notes'
    const projectFile = win32.join(project, 'notes.txt')
    const worktreeFile = win32.join(worktree, 'notes.txt')
    const disk = new Map([[projectFile, 'same bytes'], [worktreeFile, 'same bytes']])
    threadFolders[threadId] = project
    useAppStore.setState({ ...filesOpen, activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId, worktreeEnabled: true }] })
    const target = (path: string, folder?: string) => {
      const root = folder ?? threadFolders[threadId]!
      const file = win32.resolve(root, path)
      if (!file.startsWith(root + '\\')) throw new Error('Path is outside the project root')
      return file
    }
    const readFile = vi.fn(async (path: string, _project?: string, _thread?: string | null, folder?: string) => disk.get(target(path, folder))!)
    const writeFile = vi.fn(async (path: string, content: string, _project?: string, _thread?: string | null, folder?: string) => {
      disk.set(target(path, folder), content)
    })
    window.mousse.fs.readFile = readFile
    window.mousse.fs.writeFile = writeFile
    await mountFiles()
    if (snapshot === 'older path-only snapshot') {
      const scope = fileWorkspaceScope(useAppStore.getState().profileId, threadId, projectId)
      await act(async () => {
        const storageKey = useFileWorkspaceStore.persist.getOptions().name
        localStorage.setItem(storageKey, JSON.stringify({ state: { workspaces: { [scope]: {
          openPaths: [projectFile], activePath: projectFile
        } } }, version: 0 }))
      })
    } else {
      await act(async () => tree().click())
      expect(editor()?.value).toBe('same bytes')
    }

    window.mousse.app.getFilesRoot = async () => { throw new Error('Worktree drive not answering') }
    readFile.mockClear()
    await restoreFileTabs()
    expect(readFile).not.toHaveBeenCalled()
    expect(editor()).toBeNull()

    window.mousse.app.getFilesRoot = async () => threadFolders[threadId]!
    await act(async () => worktreeChanged(threadId))
    expect(readFile.mock.calls.map(([path, project, thread, folder]) => [win32.normalize(path), project, thread, folder]))
      .toEqual([[projectFile, undefined, threadId, undefined]])
    expect(editor()?.value).toBe('same bytes')
    await editText('my project edit')

    threadFolders[threadId] = worktree
    await act(async () => worktreeChanged(threadId))
    const reload = vi.fn()
    await act(async () => { expect(await reloadWindow(reload)).toBe('unsaved') })
    expect(writeFile).not.toHaveBeenCalled()
    expect(disk.get(projectFile)).toBe('same bytes')
    expect(disk.get(worktreeFile)).toBe('same bytes')
    expect(editor()?.value).toBe('my project edit')

    await browseTo(project)
    await act(async () => tree().click())
    expect(editor()?.value).toBe('my project edit')
    await act(async () => { expect(await reloadWindow(reload)).toBe('reloaded') })
    expect(disk.get(projectFile)).toBe('my project edit')
    expect(disk.get(worktreeFile)).toBe('same bytes')
  })

  it.each([true, false])('opens distinct Windows filenames separately and reuses separator variants (canonical metadata: %s)', async (includeCanonicalPath) => {
    const threadId = 'windows-checkout'
    threadFolders[threadId] = 'C:\\checkout'
    useAppStore.setState({ activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
    const disk = new Map([['D:\\notes\\notes.txt', 'lowercase notes'], ['D:\\notes\\Notes.txt', 'uppercase notes']])
    window.mousse.fs.readFileDetails = async (path, _project, _thread, folder) => {
      const canonicalPath = win32.resolve(folder ?? threadFolders[threadId]!, path)
      const content = disk.get(canonicalPath)
      if (content === undefined) throw new Error('File not found')
      return includeCanonicalPath ? { content, canonicalPath } : { content }
    }
    // A tab that comes back on screen is read again.
    window.mousse.fs.readFile = async (path, project, thread, folder) => (await window.mousse.fs.readFileDetails(path, project, thread, folder)).content

    await mountFiles()
    await openLink('D:\\notes\\notes.txt')
    expect(editor()?.value).toBe('lowercase notes')
    await openLink('D:\\notes\\Notes.txt')
    expect(editor()?.value).toBe('uppercase notes')
    await openLink('d:/notes/notes.txt')
    expect(editor()?.value).toBe('lowercase notes')
    expect(host.querySelectorAll('[aria-label="Close notes.txt"]')).toHaveLength(1)
    expect(host.querySelectorAll('[aria-label="Close Notes.txt"]')).toHaveLength(1)
  })

  it.each([
    { resolve: win32.resolve, checkout: 'C:\\checkout', alias: 'c:/checkout/notes.txt', sameFile: true },
    { resolve: posix.resolve, checkout: '/repo/checkout', alias: '/repo/checkout/notes.txt', sameFile: true },
    { resolve: posix.resolve, checkout: '/repo/checkout', alias: '/repo/checkout/notes.txt', sameFile: false }
  ])('handles case aliases at $checkout (same file: $sameFile)', async ({ resolve, checkout, alias, sameFile }) => {
    const threadId = 'case-insensitive-checkout'
    threadFolders[threadId] = checkout
    const canonicalPath = resolve(checkout, 'Notes.txt')
    const writeFile = vi.fn(async () => undefined)
    window.mousse.fs.readFile = async () => 'saved notes'
    window.mousse.fs.writeFile = writeFile
    useAppStore.setState({ activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
    window.mousse.fs.readFileDetails = async (path, _project, _thread, folder) => {
      const requested = resolve(folder ?? checkout, path)
      return requested === canonicalPath || sameFile
        ? { content: 'saved notes', canonicalPath }
        : { content: 'separate notes', canonicalPath: requested }
    }

    await mountFiles()
    await openLink(canonicalPath)
    expect(editor()?.value).toBe('saved notes')
    await editText('edited notes')
    await openLink(alias)
    expect(editor()?.value).toBe(sameFile ? 'edited notes' : 'separate notes')
    if (sameFile) expect(writeFile).not.toHaveBeenCalled()
    expect(host.querySelectorAll('[aria-label="Close Notes.txt"]')).toHaveLength(1)
    expect(host.querySelectorAll('[aria-label="Close notes.txt"]')).toHaveLength(sameFile ? 0 : 1)
  })

  it.each([false, true])('keeps a junction tab separate from its direct target (retargeted: %s)', async (retargeted) => {
    const fixture = ownedTemp('mousse-files-junction-')
    const a = fixture.child('A')
    const b = fixture.child('B')
    const junction = fixture.child('junction')
    const fileA = join(a, 'notes.txt')
    const fileB = join(b, 'notes.txt')
    const threadId = 'junction-checkout'
    try {
      mkdirSync(a)
      mkdirSync(b)
      writeFileSync(fileA, 'same bytes')
      writeFileSync(fileB, 'same bytes')
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      symlinkSync(a, junction, linkType)
      threadFolders[threadId] = fixture.path
      useAppStore.setState({ activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
      const target = (path: string, folder?: string) => resolve(folder ?? fixture.path, path)
      window.mousse.fs.readFile = async (path, _project, _thread, folder) => readFileSync(target(path, folder), 'utf8')
      window.mousse.fs.readFileDetails = async (path, _project, _thread, folder) => {
        const file = target(path, folder)
        return { content: readFileSync(file, 'utf8'), canonicalPath: realpathSync.native(file) }
      }
      window.mousse.fs.writeFile = async (path, content, _project, _thread, folder) => {
        writeFileSync(target(path, folder), content)
      }

      await mountFiles()
      await openLink(join(junction, 'notes.txt'))
      expect(editor()?.value).toBe('same bytes')
      if (retargeted) {
        unlinkSync(junction)
        symlinkSync(b, junction, linkType)
      }

      await openLink(fileA)
      await editText('edit for A')
      await act(async () => { await reloadWindow(vi.fn()) })
      expect(readFileSync(fileA, 'utf8')).toBe('edit for A')
      expect(readFileSync(fileB, 'utf8')).toBe('same bytes')
      expect(host.querySelectorAll('[aria-label="Close notes.txt"]')).toHaveLength(2)
    } finally {
      await fixture.close()
    }
  })
})

describe('an open file that something else changed', () => {
  it('shows what is on disk now, and keeps unsaved edits and says so instead of taking or overwriting it', async () => {
    const threadId = 'changed-outside'
    const disk = new Map([['/repo/notes.txt', 'first']])
    threadFolders[threadId] = '/repo'
    useAppStore.setState({ ...filesOpen, activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
    window.mousse.fs.readFile = async (path, _project, _thread, folder) => disk.get(posix.resolve(folder ?? '/repo', path))!
    const writeFile = vi.fn(async () => undefined)
    window.mousse.fs.writeFile = writeFile as never
    const fileChanged = () => act(async () => filesChanged?.({ root: '/repo', changed: ['files'] }))
    await mountFiles()
    await act(async () => tree().click())
    expect(editor()?.value).toBe('first')

    disk.set('/repo/notes.txt', 'second')
    await fileChanged()
    expect(editor()?.value).toBe('second')

    await editText('mine')
    disk.set('/repo/notes.txt', 'third')
    await fileChanged()
    expect(editor()?.value).toBe('mine')
    expect(host.textContent).toContain('This file changed on disk. Your edits were kept.')
    await fileChanged()
    expect(await reloadWindow(async () => undefined)).not.toBe('reloaded')
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('is read once more however many changes are told while it is being read, and not after the panel is gone', async () => {
    const threadId = 'read-slowly'
    threadFolders[threadId] = '/repo'
    useAppStore.setState({ ...filesOpen, activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
    let disk = 'first'
    const reads: Array<(content: string) => void> = []
    window.mousse.fs.readFile = async () => disk
    const fileChanged = () => act(async () => filesChanged?.({ root: '/repo', changed: ['files'] }))
    const later = () => act(async () => { await new Promise((done) => setTimeout(done, 500)) })
    await mountFiles()
    await act(async () => tree().click())
    expect(editor()?.value).toBe('first')

    window.mousse.fs.readFile = () => new Promise((done) => { reads.push(done) })
    for (let n = 0; n < 5; n++) await fileChanged()
    expect(reads).toHaveLength(1)
    disk = 'second'
    await act(async () => reads[0]!('first'))
    await later()
    expect(reads).toHaveLength(2)
    await act(async () => reads[1]!(disk))
    await later()
    expect(reads).toHaveLength(2)
    expect(editor()?.value).toBe('second')

    await fileChanged()
    await fileChanged()
    expect(reads).toHaveLength(3)
    act(() => root.unmount())
    root = createRoot(host)
    await later()
    expect(reads).toHaveLength(3)
  })
})

describe('the folder the Files tree shows', () => {
  it.each([
    ['\\\\server\\share\\other\\notes.txt'],
    ['//server/other-share/notes.txt']
  ])('refuses a chat file link outside the registered UNC checkout (%s)', async (path) => {
    const threadId = 'unc-checkout'
    threadFolders[threadId] = '\\\\server\\share\\checkout'
    useAppStore.setState({ activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
    const readFile = vi.fn(async () => 'outside notes')
    window.mousse.fs.readFile = readFile

    await mountFiles()
    listDir.mockClear()
    await openLink(path)
    expect(listDir).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
    expect(editor()).toBeNull()
  })

  it('reads a file picked inside a registered UNC checkout with checkout scope', async () => {
    const threadId = 'unc-checkout'
    const checkout = '\\\\server\\share\\checkout'
    threadFolders[threadId] = checkout
    useAppStore.setState({ activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
    const readFile = vi.fn<typeof window.mousse.fs.readFile>(async () => 'checkout notes')
    window.mousse.fs.readFile = readFile

    await mountFiles()
    expect(tree().dataset.root).toBe(checkout)
    await act(async () => tree().click())
    expect(readFile.mock.calls.map(([path, project, thread, folder]) => [win32.normalize(path), project, thread, folder]))
      .toEqual([[win32.join(checkout, 'notes.txt'), undefined, threadId, undefined]])
    expect(editor()?.value).toBe('checkout notes')
  })

  it('opens the worktree copy in a separate tab and keeps pending edits in the project tab', async () => {
    const threadId = 'provisioning-autosave'
    const project = '/home/me/work/notes'
    const worktree = '/worktrees/notes'
    const disk = new Map([[project + '/notes.txt', 'same bytes'], [worktree + '/notes.txt', 'same bytes']])
    threadFolders[threadId] = project
    threadHeads[threadId] = { own: true, branch: null, generation: 0, lifecycle: 'provisioning' }
    useAppStore.setState({
      ...filesOpen,
      activeThreadId: threadId,
      threads: [{ ...startedThread(threadId), projectId: 'p1', worktreeEnabled: true }],
      projects: [{ id: 'p1', name: 'Notes', path: project }] as never
    })
    // The daemon resolves a relative path against the checkout in use when each call arrives.
    const target = (path: string, root?: string) => {
      const folder = root ?? threadFolders[threadId]!
      const absolute = posix.resolve(folder, path)
      if (!absolute.startsWith(folder + '/')) throw new Error('Path is outside the project root')
      return absolute
    }
    window.mousse.fs.readFile = async (path, _project, _thread, root) => disk.get(target(path, root))!
    window.mousse.fs.readFileDetails = async (path, _project, _thread, root) => {
      const canonicalPath = target(path, root)
      return { content: disk.get(canonicalPath)!, canonicalPath }
    }
    window.mousse.fs.writeFile = async (path, content, _project, _thread, root) => { disk.set(target(path, root), content) }

    await act(async () => root.render(createElement(Fragment, null, createElement(MainViewTabs), createElement(FilesPanel))))
    await flush()
    expect(tree().dataset.root).toBe(project)
    await act(async () => tree().click())
    const editor = host.querySelector<HTMLTextAreaElement>('.editor-stub')!
    expect(editor.value).toBe('same bytes')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, 'my project edit')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })

    threadFolders[threadId] = worktree
    threadHeads[threadId] = { own: true, branch: 'notes', generation: 0, lifecycle: 'ready', folder: worktree }
    await act(async () => worktreeChanged(threadId))
    const reload = vi.fn()
    await act(async () => { expect.soft(await reloadWindow(reload)).toBe('unsaved') })
    expect(disk.get(worktree + '/notes.txt')).toBe('same bytes')
    expect(disk.get(project + '/notes.txt')).toBe('same bytes')
    expect(reload).not.toHaveBeenCalled()

    disk.set(worktree + '/notes.txt', 'worktree contents')
    await act(async () => host.querySelector<HTMLButtonElement>('.main-view-tab-select[title="Files"]')!.click())
    expect(tree().dataset.root).toBe(worktree)
    await act(async () => tree().click())
    expect(host.querySelector<HTMLTextAreaElement>('.editor-stub')?.value).toBe('worktree contents')

    const tab = (folder: string) => host.querySelector<HTMLButtonElement>(`.main-view-tab-select[title^="${folder}/notes.txt"]`)!
    expect(tab(worktree).getAttribute('aria-current')).toBe('page')
    expect(host.querySelectorAll('[aria-label="Close notes.txt"]')).toHaveLength(2)
    const projectTab = tab(project)
    await act(async () => projectTab.click())
    expect(host.querySelector<HTMLTextAreaElement>('.editor-stub')?.value).toBe('my project edit')
  })

  it('expands a home-relative link (~/) outside the project folder and opens it from its own folder', async () => {
    const threadId = 'home-link-thread'
    threadFolders[threadId] = '/repo'
    useAppStore.setState({ activeThreadId: threadId, threads: [{ ...startedThread(threadId), projectId: 'p1' }] })
    window.mousse.fs.readFile = vi.fn(async (name: string, _project?: string, _thread?: string | null, folder?: string) => {
      if (folder !== '/home/me/.mousse/brain/c1' || name !== 'writeup.txt') throw new Error(`unexpected read: ${folder}/${name}`)
      return 'artifact text'
    })
    await mountFiles()
    await openLink('~/.mousse/brain/c1/writeup.txt')
    await flush()
    expect(editor()?.value).toBe('artifact text')
  })
})
