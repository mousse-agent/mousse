// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOrigin } from '../../src/shared/types'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { UserMessage } from '../../src/renderer/chat/components/agent-elements/user-message'
import { TranscriptThread } from '../../src/renderer/chat/components/agent-elements/thread-images'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

function show(content: string, threadId: string | null = null, origin?: AgentOrigin): void {
  const [message] = mousseToUIMessages([{ id: 'u1', role: 'user', content, timestamp: new Date().toISOString(), origin }])
  act(() => root.render(createElement(TranscriptThread.Provider, { value: threadId },
    createElement(UserMessage, { message: message! }))))
}

describe('a file sent with a message, in the transcript', () => {
  it('shows its name, not its path, and opens the file where it was sent from', () => {
    const path = 'C:\\My Videos (old)\\clip, notes.pdf'
    show(`cut the intro\n\n[Attached files: clip, notes.pdf (${path})]`)
    expect(host.textContent).toContain('clip, notes.pdf')
    expect(host.textContent).not.toContain('My Videos')

    const opened = vi.fn()
    window.addEventListener('mousse:open-file', (event) => opened((event as CustomEvent).detail), { once: true })
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open clip, notes.pdf"]')!.click())
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ path }))
  })

  it('shows a file named in an older message, without a path, as a chip that opens nothing', () => {
    show('review\n\n[Attached files: recording.mp4]')
    expect(host.textContent).toContain('recording.mp4')
    expect(host.querySelector('button[aria-label="Preview recording.mp4"]')).toBeNull()
  })
})

describe('a video path in the transcript', () => {
  it.each([
    {
      content: 'cut the intro\n\n[Attached files: final, take 2.mp4 (C:\\My Videos (old)\\final, take 2.mp4)]',
      filename: 'final, take 2.mp4',
      path: 'final, take 2.mp4',
      folder: 'C:\\My Videos (old)',
      threadId: 'current-thread'
    },
    {
      content: 'Take a look at `/home/project/clips/sidebar.webm`',
      filename: 'sidebar.webm',
      path: '/home/project/clips/sidebar.webm',
      folder: undefined,
      threadId: 'nod_0123456789abcdefghjkmnpqrs:current-thread'
    }
  ])('opens $filename in a dialog with video controls', async ({ content, filename, path, folder, threadId }) => {
    const playerUrl = 'mousse-media://player'
    const openMediaUrl = vi.fn()
      .mockImplementation(async (_path, _project, _thread, _root, _details, thumbnail) => ({
        url: thumbnail ? 'mousse-media://thumbnail' : playerUrl
      }))
    const releaseMediaUrl = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('mousse', { fs: { openMediaUrl, releaseMediaUrl } })
    await act(async () => show(content, threadId))
    const tile = host.querySelector<HTMLButtonElement>(`button[aria-label="Preview ${filename}"]`)!
    const text = host.querySelector('[data-find-text]')!
    expect(tile.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    tile.focus()
    await act(async () => tile.click())
    const dialog = document.querySelector('[role="dialog"]')!
    const player = dialog.querySelector('video')!
    expect(player.getAttribute('src')).toBe(playerUrl)
    expect(player.controls).toBe(true)
    expect(openMediaUrl).toHaveBeenLastCalledWith(path, undefined, threadId, folder, false, false)

    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(tile)
    expect(releaseMediaUrl).toHaveBeenCalledWith(playerUrl)
  })

  it.each([
    { content: '/tmp/first.mp4 /tmp/second.mp4', filenames: ['first.mp4', 'second.mp4'] },
    { content: 'C:\\My Videos\\final take.mp4', filenames: ['final take.mp4'] }
  ])('shows a thumbnail for each pasted path in $content', ({ content, filenames }) => {
    show(content)
    const videos = host.querySelector('[aria-label="Attached videos"]')!
    expect([...videos.querySelectorAll('button')].map((button) => button.title)).toEqual(filenames)
  })

  it.each([
    'C:\\Recordings\\clip.mp4',
    'Review this\n\n[Attached files: clip.mp4 (C:\\Recordings\\clip.mp4)]',
  ])('reads an absolute path within the thread scope until the person opens it', async (content) => {
    const openMediaUrl = vi.fn().mockRejectedValue(new Error('File is outside the workspace'))
    vi.stubGlobal('mousse', { fs: { openMediaUrl } })
    await act(async () => show(content, 'current-thread'))
    expect(openMediaUrl).toHaveBeenCalledExactlyOnceWith('C:\\Recordings\\clip.mp4', undefined, 'current-thread', undefined, false, true)
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!.click())
    expect(openMediaUrl).toHaveBeenCalledWith('clip.mp4', undefined, 'current-thread', 'C:\\Recordings', false, false)
  })

  it('does not reuse the released thumbnail stream after a quick open and close', async () => {
    const thumbnailUrl = 'mousse-media://original-thumbnail'
    const openMediaUrl = vi.fn()
      .mockResolvedValueOnce({ url: thumbnailUrl })
      .mockImplementation(() => new Promise(() => {}))
    const releaseMediaUrl = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('mousse', { fs: { openMediaUrl, releaseMediaUrl } })
    await act(async () => show('C:\\Recordings\\clip.mp4', 'current-thread'))
    const tile = host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!
    expect(tile.querySelector('video')?.getAttribute('src')).toBe(thumbnailUrl)

    act(() => tile.click())
    expect(releaseMediaUrl).toHaveBeenCalledWith(thumbnailUrl)
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(tile.querySelector('video')).toBeNull()
    expect(openMediaUrl).toHaveBeenLastCalledWith('C:\\Recordings\\clip.mp4', undefined, 'current-thread', undefined, false, true)
  })

  it('waits for a click before reading paths from an agent message', async () => {
    const openMediaUrl = vi.fn().mockRejectedValue(new Error('Unavailable'))
    vi.stubGlobal('mousse', { fs: { openMediaUrl } })
    await act(async () => show('C:\\Recordings\\clip.mp4', 'current-thread', {
      kind: 'agent', threadId: 'sender', runId: 'run:sender', hops: 1
    }))
    expect(openMediaUrl).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview clip.mp4"]')!.click())
    expect(openMediaUrl).toHaveBeenCalledWith('clip.mp4', undefined, 'current-thread', 'C:\\Recordings', false, false)
  })

  it('can open the file in the Files panel if the video is unavailable', async () => {
    const openMediaUrl = vi.fn().mockRejectedValue(new Error('File not found'))
    vi.stubGlobal('mousse', { fs: { openMediaUrl } })
    await act(async () => show('clips/missing.mp4', 'current-thread'))
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Preview missing.mp4"]')!.click())
    const opened = vi.fn()
    window.addEventListener('mousse:open-file', (event) => opened((event as CustomEvent).detail), { once: true })
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('[role="status"]')?.textContent).toContain('couldn’t be played')
    act(() => [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Open in Files')!.click())
    expect(opened).toHaveBeenCalledWith({ path: 'clips/missing.mp4', threadId: 'current-thread' })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})
