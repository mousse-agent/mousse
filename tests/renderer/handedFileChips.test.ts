// @vitest-environment jsdom
/**
 * Files a model handed the person show as chips under its reply in the thread's transcript, and a click opens the file
 * in that thread's Files panel (docs/plans/handed-files.md).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { forgetHandedFileStates } from '../../src/renderer/components/handedFiles/HandedFileChips'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import type { ChatMessage } from '../../src/shared/types'
import type { HandedFile } from '../../src/shared/handedFiles'
import { useComputersStore } from '../../src/renderer/lib/computers'
import { showToast } from '../../src/renderer/components/ui/Toast'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/ui/Toast', async (original) => ({ ...(await original<object>()), showToast: vi.fn(() => 1) }))

// The code editor, as far as jsdom can show it: the text it is given, and the language it colours it as.
vi.mock('@monaco-editor/react', async () => {
  const { createElement: h, useEffect } = await import('react')
  const monaco = { languages: { getLanguages: () => [{ id: 'plaintext' }, { id: 'typescript' }, { id: 'markdown' }] }, editor: { defineTheme: () => undefined, setTheme: () => undefined } }
  return {
    default: (props: { value?: string; language?: string; beforeMount?: (m: unknown) => void; options?: { ariaLabel?: string } }) => {
      useEffect(() => { props.beforeMount?.(monaco) }, [])
      return h('div', { 'data-editor': props.language, 'aria-label': props.options?.ariaLabel }, props.value)
    }
  }
})

let host: HTMLDivElement
let root: Root
let opened: unknown[]
const listen = (event: Event) => opened.push((event as CustomEvent).detail)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  forgetHandedFileStates()
  opened = []
  window.addEventListener('mousse:open-file', listen)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.removeEventListener('mousse:open-file', listen)
  vi.unstubAllGlobals()
})

const file = (name: string, path: string): HandedFile => ({ id: `hf_${name}`, name, path, size: 2048, modifiedAt: '2026-12-04T10:00:00.000Z', type: 'pdf' })
const ask: ChatMessage = { id: 'u', role: 'user', content: 'Make the report', timestamp: '2026-12-04T10:00:00.000Z' }
const show = (reply: Partial<ChatMessage>, threadId = 'thread-1') => act(() => root.render(
  createElement(MessageList, { messages: mousseToUIMessages([ask, { id: 'r', role: 'assistant', content: 'Here it is.', timestamp: '2026-12-04T10:00:01.000Z', ...reply }]), status: 'ready', threadId })))
const chips = () => [...host.querySelectorAll('[role="list"][aria-label^="Attached file"] [role="listitem"]')]

describe('handed files under a reply', () => {
  it('shows each file as a chip that opens it in the thread\'s Files panel', () => {
    show({ handedFiles: [file('report.pdf', 'C:\\work\\report.pdf'), file('data.csv', '/home/me/data.csv')] })
    expect(host.textContent).toContain('Here it is.')
    expect(chips().map((chip) => chip.textContent)).toEqual([expect.stringContaining('report.pdf'), expect.stringContaining('data.csv')])
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open report.pdf"]')!.click())
    expect(opened).toEqual([{ path: 'C:\\work\\report.pdf', threadId: 'thread-1' }])
  })

  it('shows the files of a reply with no words', () => {
    show({ content: '', handedFiles: [file('report.pdf', 'C:\\work\\report.pdf')] })
    expect(chips()).toHaveLength(1)
  })

  it('shows the files beside the applets of a reply', () => {
    show({
      presentationParts: [{ type: 'text', text: 'Chart and file.' }],
      handedFiles: [file('report.pdf', 'C:\\work\\report.pdf')]
    })
    expect(host.textContent).toContain('Chart and file.')
    expect(chips()).toHaveLength(1)
  })

  it('shows nothing for a reply without handed files', () => {
    show({})
    expect(chips()).toHaveLength(0)
  })
})

describe('the file menu of a handed file', () => {
  const openButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Open report.pdf"]')!
  const menu = () => document.querySelector('[role="menu"][aria-label="File actions"]')
  const escape = () => act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

  it('opens on a right-click anywhere on the chip, and gives focus back to the chip when it closes', () => {
    show({ handedFiles: [file('report.pdf', 'C:\work\report.pdf')] })
    act(() => { openButton().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
    expect(menu()?.textContent).toContain('Copy path')
    escape()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(openButton())
  })

  it('opens from the keyboard on the focused chip', () => {
    show({ handedFiles: [file('report.pdf', 'C:\work\report.pdf')] })
    act(() => openButton().focus())
    act(() => { openButton().dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })) })
    expect(menu()).not.toBeNull()
    escape()
    expect(document.activeElement).toBe(openButton())
  })
})

describe('what a handed file is now', () => {
  it('marks a file that changed since and one that is no longer there, and does not open the one that is gone', async () => {
    const handedFileStates = vi.fn(async () => ({ files: [{ id: 'hf_report.pdf', state: 'changed' }, { id: 'hf_data.csv', state: 'gone' }, { id: 'hf_notes.md', state: 'ready' }] }))
    vi.stubGlobal('mousse', { threads: { handedFileStates } })
    show({ handedFiles: [file('report.pdf', 'C:\\work\\report.pdf'), file('data.csv', 'C:\\work\\data.csv'), file('notes.md', 'C:\\work\\notes.md')] })
    await act(async () => {})
    expect(handedFileStates).toHaveBeenCalledWith('thread-1', 'r')
    const [changed, gone, ready] = chips().map((chip) => chip.textContent ?? '')
    expect(changed).toContain('Changed since')
    expect(gone).toContain('No longer there')
    expect(ready).not.toMatch(/Changed since|No longer there/)
    // Looked at again first, and still gone: it does not open.
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Open data.csv"]')!.click() })
    expect(handedFileStates).toHaveBeenCalledTimes(2)
    expect(opened).toEqual([])
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open report.pdf"]')!.click())
    expect(opened).toEqual([{ path: 'C:\\work\\report.pdf', threadId: 'thread-1' }])
  })

  it('opens a file that was gone once it is back', async () => {
    const handedFileStates = vi.fn()
      .mockResolvedValueOnce({ files: [{ id: 'hf_data.csv', state: 'gone' }] })
      .mockResolvedValueOnce({ files: [{ id: 'hf_data.csv', state: 'ready' }] })
    vi.stubGlobal('mousse', { threads: { handedFileStates } })
    show({ handedFiles: [file('data.csv', 'C:\\work\\data.csv')] })
    await act(async () => {})
    expect(chips()[0]?.textContent).toContain('No longer there')
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Open data.csv"]')!.click() })
    expect(opened).toEqual([{ path: 'C:\\work\\data.csv', threadId: 'thread-1' }])
    expect(chips()[0]?.textContent).not.toContain('No longer there')
  })

  it('shows every file as handed when the states can\'t be read', async () => {
    vi.stubGlobal('mousse', { threads: { handedFileStates: vi.fn(async () => { throw new Error('offline') }) } })
    show({ handedFiles: [file('report.pdf', 'C:\\work\\report.pdf')] })
    await act(async () => {})
    expect(chips()[0]?.textContent).not.toMatch(/Changed since|No longer there/)
  })
})

describe('a handed file of another computer\'s thread', () => {
  const NODE = 'nod_0123456789abcdefghjkmnpqrs'
  const REMOTE = `${NODE}:thread-1`
  const notes = { ...file('notes.md', '/home/them/notes.md'), type: 'text' as const }
  const dialog = () => document.querySelector('[role="dialog"]')!
  const saveButton = () => [...dialog().querySelectorAll('button')].find((button) => button.textContent === 'Save as…')
  beforeEach(() => useComputersStore.setState({ byNode: { [NODE]: { node: NODE, name: 'Studio PC' } as never } }))
  afterEach(() => useComputersStore.setState({ byNode: {} }))

  it('renders Markdown as the Files panel does, from the copy here, and saves a copy of the version shown', async () => {
    const handedFile = vi.fn(async () => ({ data: new TextEncoder().encode('# Notes from there\n\nThe *numbers*.'), mimeType: 'application/octet-stream', size: 32, mtimeMs: 5, changed: true }))
    const saveHandedFile = vi.fn(async () => 'C:\\Downloads\\notes.md')
    vi.stubGlobal('mousse', { threads: { handedFileStates: vi.fn(async () => ({ files: [] })), handedFile, saveHandedFile } })
    show({ handedFiles: [notes] }, REMOTE)
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open notes.md"]')!.click())
    await vi.waitFor(() => expect(dialog().querySelector('h1')?.textContent).toBe('Notes from there'))
    expect(opened).toEqual([])
    expect(handedFile).toHaveBeenCalledWith(REMOTE, 'r', 'hf_notes.md')
    expect(dialog().querySelector('em')?.textContent).toBe('numbers')
    expect(dialog().textContent).toContain('Changed since it was handed over.')
    await act(async () => { saveButton()!.click() })
    // With the version it showed, so a file that changed since is not saved as if it were this one.
    expect(saveHandedFile).toHaveBeenCalledWith(REMOTE, 'r', 'hf_notes.md', 'notes.md', { size: 32, mtimeMs: 5 }, expect.any(Function))
  })

  it('shows code in the code editor, coloured by its own path\'s language', async () => {
    const code = { ...file('A helper', '/home/them/src/helper.ts'), id: 'hf_helper', type: 'text' as const }
    const handedFile = vi.fn(async () => ({ data: new TextEncoder().encode('export const two = 2\n'), mimeType: 'application/octet-stream', size: 21, mtimeMs: 5, changed: false }))
    vi.stubGlobal('mousse', { threads: { handedFileStates: vi.fn(async () => ({ files: [] })), handedFile } })
    show({ handedFiles: [code] }, REMOTE)
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open A helper"]')!.click())
    await vi.waitFor(() => expect(dialog().querySelector('[data-editor="typescript"]')?.textContent).toBe('export const two = 2\n'))
    expect(dialog().querySelector('pre')).toBeNull()
  })

  it('shows a file by its own path\'s type when the model gave it a label with no extension', async () => {
    const labelled = { ...file('Quarterly numbers', '/home/them/numbers.pdf'), id: 'hf_numbers' }
    const handedFile = vi.fn(async () => ({ data: new TextEncoder().encode('%PDF-1.7 not really'), mimeType: 'application/pdf', size: 19, changed: false }))
    vi.stubGlobal('mousse', { threads: { handedFileStates: vi.fn(async () => ({ files: [] })), handedFile } })
    show({ handedFiles: [labelled] }, REMOTE)
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open Quarterly numbers"]')!.click())
    await act(async () => {})
    // In the document viewer, not as text and not as a file with no preview.
    expect(dialog().querySelector('pre, [data-editor]')).toBeNull()
    expect(dialog().textContent).not.toContain('No preview for this file here')
  })

  it('plays a video in the chat\'s player from its copy here, says it changed since, offers Save as, and lets the stream go on close', async () => {
    const clip = { ...file('clip.mp4', '/home/them/out/clip.mp4'), type: 'other' as const }
    const handedFileMedia = vi.fn(async () => ({ url: 'mousse-media://clip', mimeType: 'video/mp4', size: 4096, mtimeMs: 9, changed: true }))
    const releaseMediaUrl = vi.fn(async () => undefined)
    const saveHandedFile = vi.fn(async () => null)
    const handedFile = vi.fn()
    vi.stubGlobal('mousse', { fs: { releaseMediaUrl }, threads: { handedFileStates: vi.fn(async () => ({ files: [] })), handedFile, handedFileMedia, saveHandedFile } })
    show({ handedFiles: [clip] }, REMOTE)
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Open clip.mp4"]')!.click() })
    expect(handedFileMedia).toHaveBeenCalledWith(REMOTE, 'r', 'hf_clip.mp4', '/home/them/out/clip.mp4')
    expect(handedFile).not.toHaveBeenCalled()
    expect(dialog().querySelector('video[aria-label="clip.mp4"]')?.getAttribute('src')).toBe('mousse-media://clip')
    expect(dialog().textContent).toContain('Changed since it was handed over.')
    await act(async () => { saveButton()!.click() })
    expect(saveHandedFile).toHaveBeenCalledWith(REMOTE, 'r', 'hf_clip.mp4', 'clip.mp4', { size: 4096, mtimeMs: 9 }, expect.any(Function))
    await act(async () => { dialog().querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click() })
    expect(releaseMediaUrl).toHaveBeenCalledWith('mousse-media://clip')
  })

  it('says, by the computer\'s name, why a video can\'t be played here', async () => {
    const clip = { ...file('clip.mp4', '/home/them/out/clip.mp4'), type: 'other' as const }
    const handedFileMedia = vi.fn(async () => { throw Object.assign(new Error('clip.mp4 is no longer there.'), { code: 'file_gone' }) })
    vi.stubGlobal('mousse', { fs: { releaseMediaUrl: vi.fn() }, threads: { handedFileStates: vi.fn(async () => ({ files: [] })), handedFileMedia } })
    show({ handedFiles: [clip] }, REMOTE)
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Open clip.mp4"]')!.click() })
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe('clip.mp4 is no longer on Studio PC.')
    expect(saveButton()).toBeUndefined()
  })

  it('still offers Save as for a file too large to open here, and names the computer', async () => {
    const handedFile = vi.fn(async () => { throw Object.assign(new Error('notes.md is too large to open here.'), { code: 'file_too_large' }) })
    const saveHandedFile = vi.fn(async () => { throw Object.assign(new Error('notes.md is too large to open from another computer.'), { code: 'file_too_large' }) })
    vi.stubGlobal('mousse', { threads: { handedFileStates: vi.fn(async () => ({ files: [] })), handedFile, saveHandedFile } })
    show({ handedFiles: [notes] }, REMOTE)
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open notes.md"]')!.click())
    await act(async () => {})
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('notes.md is too large to open here. Save a copy, or open it on Studio PC.')
    await act(async () => { saveButton()!.click() })
    // Nothing was shown, so no version goes with it. A computer from before Save as… read pieces refuses the file.
    expect(saveHandedFile).toHaveBeenCalledWith(REMOTE, 'r', 'hf_notes.md', 'notes.md', undefined, expect.any(Function))
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', message: 'notes.md is too large to save from Studio PC until Mousse is updated there. Or save it on Studio PC.' }))
  })

  it('offers no Save as for a file that is no longer there', async () => {
    const handedFile = vi.fn(async () => { throw Object.assign(new Error('notes.md is no longer there.'), { code: 'file_gone' }) })
    vi.stubGlobal('mousse', { threads: { handedFileStates: vi.fn(async () => ({ files: [] })), handedFile } })
    show({ handedFiles: [notes] }, REMOTE)
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open notes.md"]')!.click())
    await act(async () => {})
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('notes.md is no longer on Studio PC.')
    expect(saveButton()).toBeUndefined()
  })
})
