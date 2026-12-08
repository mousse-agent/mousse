// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useFileWorkspaceStore } from '../../src/renderer/stores/filesStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** What the Files panel last handed the Markdown editor. */
let editorProps: Record<string, unknown> = {}

vi.mock('@monaco-editor/react', () => ({ default: () => null }))
vi.mock('../../src/renderer/components/editors/MarkdownDocumentEditor', () => ({
  MarkdownDocumentEditor: (props: Record<string, unknown>) => { editorProps = props; return null }
}))
vi.mock('../../src/renderer/components/FileTree', () => ({
  FileTreeToolbar: () => null,
  FileTree: ({ onSelectFile }: { onSelectFile: (path: string) => void }) =>
    createElement('button', { type: 'button', className: 'open-md', onClick: () => onSelectFile('notes.md') }, 'notes.md')
}))

const { FilesPanel } = await import('../../src/renderer/components/FilesPanel')

let root: Root
let host: HTMLElement
const initialApp = useAppStore.getState()
const initialFiles = useFileWorkspaceStore.getState()

beforeEach(() => {
  editorProps = {}
  window.localStorage.clear()
  useAppStore.setState({ openedSurfaceKinds: ['files'], mainView: 'files' })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getFilesRoot: async () => '/repo' },
    fs: {
      readFile: async () => '# Notes',
      readFileInWorkspace: async () => ({ content: '# Notes', workspaceRoot: '/repo' }),
      writeFile: async () => undefined
    },
    threads: { select: async () => undefined }
  }
  window.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  useAppStore.setState(initialApp, true)
  useFileWorkspaceStore.setState(initialFiles, true)
})

const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const click = async (element: Element | null) => {
  expect(element).not.toBeNull()
  await act(async () => (element as HTMLElement).click())
}
const bar = (label: string) => host.querySelector(`.files-editor-toolbar button[aria-label="${label}"]`)
const menu = () => document.querySelector('[role="dialog"][aria-label="Reading options"]')

async function openNotes() {
  await act(async () => root.render(createElement(FilesPanel, { showing: true })))
  await click(host.querySelector('.open-md'))
  await flush()
}

describe('Files panel reading options for rendered Markdown', () => {
  it('shows text size, margins and wrap for the rendered file, with smaller margins than before by default', async () => {
    await openNotes()

    expect(editorProps.viewMode).toBe('preview')
    expect(bar('Reading options')).not.toBeNull()
    expect(bar('Wrap lines')?.getAttribute('aria-pressed')).toBe('true')
    expect(editorProps).toMatchObject({ previewZoom: 1, previewMargin: '32px', wordWrap: true })

    // Wrap is a plain toggle in the bar for the preview too.
    await click(bar('Wrap lines'))
    expect(editorProps.wordWrap).toBe(false)
  })

  it('changes the text size and margins from the popover and keeps them for the next file', async () => {
    await openNotes()
    await click(bar('Reading options'))
    expect(menu()).not.toBeNull()

    await click(menu()!.querySelector('button[aria-label="Larger text"]'))
    await click(menu()!.querySelector('button[aria-label="Larger text"]'))
    expect(editorProps.previewZoom).toBe(1.2)
    expect(menu()!.textContent).toContain('120%')

    const small = [...menu()!.querySelectorAll('[role="radio"]')].find((radio) => radio.textContent === 'Small')!
    await click(small)
    expect(small.getAttribute('aria-checked')).toBe('true')
    expect(editorProps.previewMargin).toBe('12px')

    // The percentage resets the size.
    await click(menu()!.querySelector('.files-reading-value'))
    expect(editorProps.previewZoom).toBe(1)
    await click(menu()!.querySelector('button[aria-label="Smaller text"]'))
    expect(editorProps.previewZoom).toBe(0.9)

    // Escape closes the popover and gives focus back to its button.
    await act(async () => menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(menu()).toBeNull()

    // A fresh panel reads the stored choices.
    act(() => root.unmount())
    root = createRoot(host)
    editorProps = {}
    await act(async () => root.render(createElement(FilesPanel, { showing: true })))
    await flush()
    expect(editorProps).toMatchObject({ previewZoom: 0.9, previewMargin: '12px' })
  })

  it('steps the text size when the preview asks (Ctrl and the wheel)', async () => {
    await openNotes()
    const step = editorProps.onPreviewZoomStep as (direction: 1 | -1) => void
    await act(async () => step(1))
    expect(editorProps.previewZoom).toBe(1.1)
    // The callback stays the same while the size changes, and steps from the current size.
    expect(editorProps.onPreviewZoomStep).toBe(step)
    await act(async () => step(-1))
    await act(async () => step(-1))
    expect(editorProps.previewZoom).toBe(0.9)
  })

  it('closes only the popover on Escape from its button, keeping the file open', async () => {
    await openNotes()
    const trigger = bar('Reading options') as HTMLButtonElement
    await click(trigger)
    trigger.focus()
    await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(menu()).toBeNull()
    expect(bar('Close preview')).not.toBeNull()

    // With the popover closed, Escape closes the file as before.
    await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
    expect(bar('Close preview')).toBeNull()
  })

  it('has no reading options while the file shows as source', async () => {
    await openNotes()
    await click(bar('Show source'))
    expect(editorProps.viewMode).toBe('source')
    expect(bar('Reading options')).toBeNull()
    expect(bar('Wrap lines')).not.toBeNull()
  })
})
