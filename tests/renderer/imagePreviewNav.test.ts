// @vitest-environment jsdom
/**
 * The image preview steps through a conversation's images: Previous and Next at the edges, the arrow
 * keys and a sideways two-finger swipe, a "3 / 12" counter, no wrap at the ends, and nothing of it for
 * a single image. One preview serves the whole thread (prompt attachments and reply images, in display
 * order) and the composer's attachments.
 */
import type { UIMessage } from 'ai'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { resetBotFileImages } from '../../src/renderer/components/bots/BotImages'
import { resetReplyImages } from '../../src/renderer/chat/components/agent-elements/remote-reply-images'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
const loaded: string[] = []

beforeEach(() => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  // Everything drawn here is in view: each element observed is reported so at once, as a browser's first report says.
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly report: IntersectionObserverCallback) {}
    observe(target: Element) { this.report([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver) }
    unobserve() {}
    disconnect() {}
  })
  // Each background load (a neighbour being preloaded) is recorded.
  vi.stubGlobal('Image', class { decoding = ''; set src(value: string) { loaded.push(value) } })
  loaded.length = 0
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const shownSrc = () => dialog()!.querySelector('img')!.getAttribute('src')
const counter = () => dialog()!.querySelector('.image-preview-counter')?.textContent ?? null
const next = () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Next image (→)"]')
const click = (element: Element | null | undefined) => act(() => { (element as HTMLElement).click() })

describe("an image file a reply of another computer's thread shows", () => {
  const REMOTE = 'nod_1aj4yqjf4c1dce9m4hysce1c5h:thread-1'
  const PATH = 'C:\\Users\\me\\shots\\page.png'
  const reply = (text: string) => [{ id: 'a1', role: 'assistant', parts: [{ type: 'text', text }] }] as unknown as UIMessage[]
  let readAsset: ReturnType<typeof vi.fn>
  let replyImage: ReturnType<typeof vi.fn>

  beforeEach(() => {
    readAsset = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', size: 3 }))
    replyImage = vi.fn(async () => ({ data: new Uint8Array([4, 5, 6]), mimeType: 'image/png', size: 3 }))
    ;(window as unknown as { mousse: unknown }).mousse = { fs: { readAsset }, threads: { replyImage } }
    let blobs = 0
    URL.createObjectURL = vi.fn(() => `blob:remote-${++blobs}`)
    URL.revokeObjectURL = vi.fn()
    resetBotFileImages()
    resetReplyImages()
  })

  afterEach(() => { delete (window as unknown as { mousse?: unknown }).mousse })

  it('is read by that computer, for the reply that shows it, never from this computer’s disk, and steps on in the preview', async () => {
    const text = `The page: ![page](${PATH}) and ![spaced](<C:/Users/me/my shots/two.png>)`
    await act(async () => root.render(createElement(MessageList, { messages: reply(text), status: 'ready', threadId: REMOTE })))
    expect(readAsset).not.toHaveBeenCalled()
    expect(replyImage).toHaveBeenCalledTimes(2)
    const [threadId, messageId, src] = replyImage.mock.calls[0]!
    expect([threadId, messageId, decodeURIComponent(String(src))]).toEqual([REMOTE, 'a1', PATH])
    // A backslashed path and one with spaces reach the window spelled differently from the reply's text: both are
    // still part of the thread's preview.
    click(host.querySelector('button[aria-label="Open image: page"]'))
    expect(shownSrc()).toMatch(/^blob:remote-/)
    expect(counter()).toBe('1 / 2')
    click(next())
    expect(counter()).toBe('2 / 2')
  })
})

describe("an image file a reply of another computer's thread shows, when the thread is opened again", () => {
  const REMOTE = 'nod_1aj4yqjf4c1dce9m4hysce1c5h:thread-1'
  const PATH = 'C:\\Users\\me\\shots\\page.png'
  // The same picture twice, and one from the web: one key each.
  const reply = [{ id: 'a1', role: 'assistant', parts: [{ type: 'text', text: `![page](${PATH}) again ![page](${PATH}) ![Ferry](https://example.com/ferry.jpg)` }] }] as unknown as UIMessage[]
  let replyImage: ReturnType<typeof vi.fn>
  let file: { mtimeMs: number; size: number }
  let revoke: ReturnType<typeof vi.fn>

  beforeEach(() => {
    file = { mtimeMs: 7, size: 3 }
    replyImage = vi.fn(async (_threadId: string, _messageId: string, src: string, known?: { size: number; mtimeMs?: number }) => {
      if (known && known.size === file.size && known.mtimeMs === file.mtimeMs) return null
      return { data: new Uint8Array([4, 5, 6]), mimeType: src.startsWith('https:') ? 'image/jpeg' : 'image/png', ...file }
    })
    ;(window as unknown as { mousse: unknown }).mousse = { threads: { replyImage } }
    resetReplyImages()
    let blobs = 0
    URL.createObjectURL = vi.fn(() => `blob:remote-${++blobs}`)
    revoke = vi.fn()
    URL.revokeObjectURL = revoke as unknown as typeof URL.revokeObjectURL
  })

  afterEach(() => { delete (window as unknown as { mousse?: unknown }).mousse })

  const open = async () => {
    await act(async () => root.render(createElement('div')))
    await act(async () => root.render(createElement(MessageList, { messages: reply, status: 'ready', threadId: REMOTE })))
    await act(async () => {})
  }
  const shown = () => [...host.querySelectorAll('img')].map((image) => image.getAttribute('src'))
  const fileCalls = () => replyImage.mock.calls.filter((call) => !String(call[2]).startsWith('https:'))

  it('keeps the picture while its file is unchanged, shows the newer one once it changed, and never checks the web picture again', async () => {
    await open()
    const [first, web] = [shown()[0], shown()[2]]
    expect(shown()).toEqual([first, first, web])
    expect(replyImage).toHaveBeenCalledTimes(2)

    await open()
    // Both copies of the picture ask once, with what the file was; the web picture is not asked for again.
    expect(fileCalls().slice(1).map((call) => call[3])).toEqual([{ size: 3, mtimeMs: 7 }])
    expect(replyImage).toHaveBeenCalledTimes(3)
    expect(shown()).toEqual([first, first, web])

    file = { mtimeMs: 8, size: 3 }
    await open()
    const newer = shown()[0]
    expect(newer).not.toBe(first)
    expect(shown()).toEqual([newer, newer, web])
    click(host.querySelector('button[aria-label="Open image: page"]'))
    expect(shownSrc()).toBe(newer)
    // The address replaced stays readable a while, for a preview opened before.
    expect(revoke).not.toHaveBeenCalled()
    expect(replyImage).toHaveBeenCalledTimes(4)
  })
})

describe("a picture from the web a thread's reply shows", () => {
  const reply = (text: string) => [{ id: 'a1', role: 'assistant', parts: [{ type: 'text', text }] }] as unknown as UIMessage[]
  let replyImage: ReturnType<typeof vi.fn>

  beforeEach(() => {
    replyImage = vi.fn(async () => ({ data: new Uint8Array([7, 8, 9]), mimeType: 'image/jpeg', size: 3 }))
    ;(window as unknown as { mousse: unknown }).mousse = { threads: { replyImage } }
    URL.createObjectURL = vi.fn(() => 'blob:web-1')
    URL.revokeObjectURL = vi.fn()
    resetReplyImages()
  })

  afterEach(() => { delete (window as unknown as { mousse?: unknown }).mousse })

  it("is handed over by the thread's computer for the reply that shows it, never loaded by the window, and opens in the preview", async () => {
    await act(async () => root.render(createElement(MessageList, { messages: reply('The ferry: ![Ferry](https://example.com/ferry.jpg)'), status: 'ready', threadId: 'thread-1' })))
    await act(async () => {})
    expect(replyImage.mock.calls).toEqual([['thread-1', 'a1', 'https://example.com/ferry.jpg']])
    expect([...host.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual(['blob:web-1'])
    click(host.querySelector('button[aria-label="Open image: Ferry"]'))
    expect(shownSrc()).toBe('blob:web-1')
  })
})
