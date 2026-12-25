// @vitest-environment jsdom
import { act, createElement, Fragment, StrictMode, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { fileWorkspaceScope, useFileWorkspaceStore } from '../../src/renderer/stores/filesStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** The editor stub types into the open file, like the real editor's onChange. */
/** Like the real one, it puts a new text into an editor that is only for reading as if it was typed, and tells whoever listened before. */
vi.mock('@monaco-editor/react', () => ({
  default: ({ value, onChange, options }: { value: string; onChange: (value: string) => void; options: { readOnly?: boolean } }) => {
    const listener = useRef(onChange)
    useEffect(() => { if (options.readOnly) listener.current(value) }, [value])
    useEffect(() => { listener.current = onChange }, [onChange])
    return createElement('textarea', { className: 'editor-stub', value, onChange: (event: { target: { value: string } }) => onChange(event.target.value) })
  }
}))
vi.mock('../../src/renderer/components/editors/MarkdownDocumentEditor', () => ({ MarkdownDocumentEditor: () => null }))
/** The tree stub shows the file's row, or not when its folder is collapsed, and always a README row. */
const tree = { showRow: true }
vi.mock('../../src/renderer/components/FileTree', () => ({
  FileTreeToolbar: () => null,
  FileTree: ({ onSelectFile }: { onSelectFile: (path: string) => void }) => createElement('div', null,
    createElement('button', { type: 'button', className: 'tree-open', onClick: () => onSelectFile('notes.txt') }, 'open notes.txt'),
    tree.showRow && createElement('button', { type: 'button', className: 'file-tree-row', 'data-path': 'notes.txt' }, 'notes.txt'),
    createElement('button', { type: 'button', className: 'file-tree-row', 'data-path': 'README.md' }, 'README.md'))
}))

const { MainViewTabs } = await import('../../src/renderer/components/MainViewTabs')
const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')

let root: Root
let host: HTMLElement
let saveFile: ReturnType<typeof vi.fn>
const initialApp = useAppStore.getState()
const initialFiles = useFileWorkspaceStore.getState()

beforeEach(() => {
  useAppStore.setState({ openedSurfaceKinds: ['files'], mainView: 'files' })
  tree.showRow = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  saveFile = vi.fn(async () => ({ revision: '2' }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getFilesRoot: async () => '/repo' },
    fs: { readFile: async () => ({ content: 'hello', folder: '/repo', revision: '1' }), saveFile, readAsset: async () => null },
    threads: { select: async () => undefined }
  }
  window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useAppStore.setState(initialApp, true)
  useFileWorkspaceStore.setState(initialFiles, true)
})

const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const tab = () => host.querySelector<HTMLButtonElement>('.main-view-tab-select[title="/repo/notes.txt"], .main-view-tab-select[title^="notes.txt"]')

async function openNotes() {
  await act(async () => root.render(createElement(Fragment, null, createElement(MainViewTabs), createElement(FilesPanel))))
  await act(async () => host.querySelector<HTMLButtonElement>('.tree-open')?.click())
  await flush()
  expect(tab()?.textContent).toBe('notes.txt')
}

describe('closing the last open file', () => {
  it('keeps the tab, and focus on it, when unsaved edits cannot be saved', async () => {
    saveFile.mockRejectedValue(new Error('disk full'))
    await openNotes()
    const editor = host.querySelector<HTMLTextAreaElement>('.editor-stub')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, 'hello, edited')
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    })
    tab()!.focus()
    await act(async () => { tab()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })) })
    await flush()
    await flush()
    expect(saveFile).toHaveBeenCalled()
    expect(tab()?.textContent).toBe('notes.txt •')
    expect(document.activeElement).toBe(tab())
  })
})

describe('an open file', () => {
  it('that was open before a restart loads, even through the development double mount', async () => {
    let finishRead!: (file: object) => void
    ;(window as unknown as { mousse: { fs: { readFile: () => Promise<object> } } }).mousse.fs.readFile = () => new Promise((resolve) => { finishRead = resolve })
    useFileWorkspaceStore.getState().openFile(fileWorkspaceScope(useAppStore.getState().profileId, useAppStore.getState().activeThreadId, null), 'notes.txt')
    await act(async () => root.render(createElement(StrictMode, null, createElement(FilesPanel))))
    await act(async () => finishRead({ content: 'restored text', folder: '/repo', revision: '1' }))
    await flush()
    expect(host.querySelector('.panel-error')).toBeNull()
    expect(host.querySelector<HTMLTextAreaElement>('.editor-stub')?.value).toBe('restored text')
  })

  const readFile = vi.fn<(path: string, ...rest: unknown[]) => Promise<object>>()
  const type = async (text: string) => act(async () => {
    const editor = host.querySelector<HTMLTextAreaElement>('.editor-stub')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, text)
    editor.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const restore = async (...paths: string[]) => {
    ;(window as unknown as { mousse: { fs: object } }).mousse.fs = { ...(window as unknown as { mousse: { fs: object } }).mousse.fs, readFile }
    for (const path of paths) useFileWorkspaceStore.getState().openFile(fileWorkspaceScope(useAppStore.getState().profileId, useAppStore.getState().activeThreadId, null), path)
    await act(async () => root.render(createElement(FilesPanel)))
    await flush()
  }

  it('is read when its tab shows, not with every other tab of the last session', async () => {
    readFile.mockReset().mockImplementation(async () => ({ content: 'text', folder: '/repo', revision: '1' }))
    await restore('one.txt', 'two.txt', 'three.txt')
    expect(new Set(readFile.mock.calls.map(([path]) => path))).toEqual(new Set(['three.txt']))
  })

  it('takes no typing once a save could not carry it', async () => {
    const large = 'a line of text\n'.repeat(300_000)
    readFile.mockReset().mockImplementation(async () => ({ content: large, folder: '/repo', revision: '1' }))
    await restore('large.log')
    await type('gone')
    expect(host.querySelector<HTMLTextAreaElement>('.editor-stub')!.value).toHaveLength(large.length)
    expect(saveFile).not.toHaveBeenCalled()
  })

  it('keeps its text when it is read again and still holds the same', async () => {
    readFile.mockReset().mockImplementation(async (...asked) => asked[5] === '1' ? { content: '', unchanged: true, folder: '/repo', revision: '1' } : { content: 'text', folder: '/repo', revision: '1' })
    await restore('one.txt')
    // The panel leaves the screen and comes back, which reads the file again.
    await act(async () => root.render(createElement(FilesPanel, { showing: false })))
    await act(async () => root.render(createElement(FilesPanel, { showing: true })))
    await flush()
    expect(readFile.mock.calls.at(-1)![5]).toBe('1')
    expect(host.querySelector<HTMLTextAreaElement>('.editor-stub')!.value).toBe('text')
    await type('typed')
    expect(host.querySelector<HTMLTextAreaElement>('.editor-stub')!.value).toBe('typed')
  })

  it('keeps its text when one goes from it to a file that is only shown', async () => {
    readFile.mockReset().mockImplementation(async (path) => path === 'old.txt'
      ? { content: 'text of the old file', notUtf8: true, folder: '/repo', revision: '1' }
      : { content: 'my notes', folder: '/repo', revision: '1' })
    await restore('old.txt', 'notes.txt')
    const scope = fileWorkspaceScope(useAppStore.getState().profileId, useAppStore.getState().activeThreadId, null)
    for (const path of ['old.txt', 'notes.txt', 'old.txt', 'notes.txt']) {
      await act(async () => useFileWorkspaceStore.getState().openFile(scope, path))
      await flush()
    }
    expect(host.querySelector<HTMLTextAreaElement>('.editor-stub')!.value).toBe('my notes')
    expect(saveFile).not.toHaveBeenCalled()
  })
})
