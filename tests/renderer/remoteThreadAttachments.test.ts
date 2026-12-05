// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { UserMessage } from '../../src/renderer/chat/components/agent-elements/user-message'
import { TranscriptThread } from '../../src/renderer/chat/components/agent-elements/thread-images'
import { useComputersStore } from '../../src/renderer/lib/computers'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The code editor a text file opens in, as far as jsdom can show it: the text it is given.
vi.mock('@monaco-editor/react', async () => {
  const { createElement: h } = await import('react')
  return { default: (props: { value?: string }) => h('div', { 'data-editor': '' }, props.value) }
})

/**
 * A file a message attached in a thread of another computer, kept in that thread's attachment folder there: the
 * window copies it here and plays or opens the copy, instead of asking that computer's Files, which reads only the
 * thread's project folder.
 */

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = `${NODE}:thread-1`
const FOLDER = 'C:\\Users\\me\\AppData\\Local\\Temp\\mousse-attachments\\thread-1'
const VIDEO = `${FOLDER}\\0123abcd-clip.mp4`
const NOTES = `${FOLDER}\\89abcdef-notes.txt`

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  useComputersStore.setState({ byNode: { [NODE]: { node: NODE, name: 'Studio PC' } as never } })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  useComputersStore.setState({ byNode: {} })
})

async function show(content: string, threadId: string): Promise<void> {
  const [message] = mousseToUIMessages([{ id: 'u1', role: 'user', content, timestamp: new Date().toISOString() }])
  await act(async () => root.render(createElement(TranscriptThread.Provider, { value: threadId },
    createElement(UserMessage, { message: message! }))))
}

const refusal = (code: string) => Object.assign(new Error(code), { code })

describe('an attached video of another computer’s thread', () => {
  it('shows no thumbnail until a copy is here, copies it when opened, then thumbnails from the copy', async () => {
    const openMediaUrl = vi.fn().mockRejectedValue(new Error('File is outside the workspace'))
    let copied = false
    const attachedFileMedia = vi.fn(async (_thread: string, _path: string, cachedOnly?: boolean) => {
      if (cachedOnly) return copied ? { url: 'mousse-media://thumbnail' } : null
      copied = true
      return { url: 'mousse-media://player' }
    })
    vi.stubGlobal('mousse', { fs: { openMediaUrl, releaseMediaUrl: vi.fn().mockResolvedValue(undefined) }, threads: { attachedFileMedia } })
    await show(`look\n\n[Attached files: clip.mp4 (${VIDEO})]`, REMOTE)
    const tile = host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!
    expect(attachedFileMedia).toHaveBeenCalledExactlyOnceWith(REMOTE, VIDEO, true)
    expect(tile.querySelector('video')).toBeNull()

    await act(async () => tile.click())
    const player = document.querySelector('[role="dialog"] video')!
    expect(player.getAttribute('src')).toBe('mousse-media://player')
    expect(attachedFileMedia).toHaveBeenCalledWith(REMOTE, VIDEO, false)
    expect(openMediaUrl).not.toHaveBeenCalled()

    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    await act(async () => {})
    expect(tile.querySelector('video')?.getAttribute('src')).toBe('mousse-media://thumbnail')
  })

  it.each([
    { code: 'file_too_large', says: 'clip.mp4 is too large to open here. Open it on Studio PC.' },
    { code: 'file_not_found', says: 'clip.mp4 is no longer on Studio PC.' },
    { code: 'computer_offline', says: 'Studio PC is offline. Try again later, or open clip.mp4 on Studio PC.' },
    { code: 'file_changed', says: 'clip.mp4 changed on Studio PC while it was being copied. Try again, or open it on Studio PC.' }
  ])('says plainly what to do when the copy fails ($code), without Open in Files', async ({ code, says }) => {
    const attachedFileMedia = vi.fn(async (_thread: string, _path: string, cachedOnly?: boolean) => {
      if (cachedOnly) return null
      throw refusal(code)
    })
    vi.stubGlobal('mousse', { fs: { openMediaUrl: vi.fn(), releaseMediaUrl: vi.fn() }, threads: { attachedFileMedia } })
    await show(`look\n\n[Attached files: clip.mp4 (${VIDEO})]`, REMOTE)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe(says)
    expect([...dialog.querySelectorAll('button')].some((button) => button.textContent === 'Open in Files')).toBe(false)
  })

  it('says to open it on that computer when the copy here won’t play', async () => {
    const attachedFileMedia = vi.fn(async (_thread: string, _path: string, cachedOnly?: boolean) => (cachedOnly ? null : { url: 'mousse-media://player' }))
    vi.stubGlobal('mousse', { fs: { openMediaUrl: vi.fn(), releaseMediaUrl: vi.fn().mockResolvedValue(undefined) }, threads: { attachedFileMedia } })
    await show(`look\n\n[Attached files: clip.mp4 (${VIDEO})]`, REMOTE)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    act(() => { dialog.querySelector('video')!.dispatchEvent(new Event('error')) })
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe('clip.mp4 couldn’t be played here. Open it on Studio PC.')
    expect([...dialog.querySelectorAll('button')].some((button) => button.textContent === 'Open in Files')).toBe(false)
  })

  it('plays as before in a thread of this computer, through its Files', async () => {
    const openMediaUrl = vi.fn(async () => ({ url: 'mousse-media://local' }))
    const attachedFileMedia = vi.fn()
    vi.stubGlobal('mousse', { fs: { openMediaUrl, releaseMediaUrl: vi.fn().mockResolvedValue(undefined) }, threads: { attachedFileMedia } })
    await show(`look\n\n[Attached files: clip.mp4 (${VIDEO.replace('thread-1', 'local-1')})]`, 'local-1')
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!.click())
    expect(document.querySelector('[role="dialog"] video')?.getAttribute('src')).toBe('mousse-media://local')
    expect(attachedFileMedia).not.toHaveBeenCalled()
  })
})

describe('another attached file of another computer’s thread', () => {
  it('opens the copy read-only here instead of that computer’s Files', async () => {
    const attachedFile = vi.fn(async () => ({ data: new TextEncoder().encode('meeting notes'), mimeType: 'text/plain', size: 13, name: 'notes.txt' }))
    vi.stubGlobal('mousse', { fs: { openMediaUrl: vi.fn() }, threads: { attachedFile } })
    await show(`read\n\n[Attached files: notes.txt (${NOTES})]`, REMOTE)
    const opened = vi.fn()
    window.addEventListener('mousse:open-file', opened)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open notes.txt"]')!.click())
    window.removeEventListener('mousse:open-file', opened)
    expect(opened).not.toHaveBeenCalled()
    expect(attachedFile).toHaveBeenCalledWith(REMOTE, NOTES)
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"] [data-editor]')?.textContent).toBe('meeting notes'))
  })

  it('says it is no longer on that computer when it is gone', async () => {
    const attachedFile = vi.fn().mockRejectedValue(refusal('file_not_found'))
    vi.stubGlobal('mousse', { fs: { openMediaUrl: vi.fn() }, threads: { attachedFile } })
    await show(`read\n\n[Attached files: notes.txt (${NOTES})]`, REMOTE)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open notes.txt"]')!.click())
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe('notes.txt is no longer on Studio PC.')
  })

  it('still opens a file in the thread’s folder there in Files', async () => {
    vi.stubGlobal('mousse', { fs: { openMediaUrl: vi.fn() }, threads: { attachedFile: vi.fn() } })
    await show('read\n\n[Attached files: plan.md (C:\\work\\project\\plan.md)]', REMOTE)
    const opened = vi.fn()
    window.addEventListener('mousse:open-file', (event) => opened((event as CustomEvent).detail), { once: true })
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Open plan.md"]')!.click())
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ path: 'C:\\work\\project\\plan.md', threadId: REMOTE }))
  })
})
