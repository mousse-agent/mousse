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
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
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

describe('an image file a reply shows', () => {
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

  it.each([['another computer’s', REMOTE], ['this computer’s', 'thread-1']])('is read by the computer of the thread, %s, for the reply that shows it, never by its path, and steps on in the preview', async (_whose, id) => {
    const text = `The page: ![page](${PATH}) and ![spaced](<C:/Users/me/my shots/two.png>)`
    await act(async () => root.render(createElement(MessageList, { messages: reply(text), status: 'ready', threadId: id })))
    expect(readAsset).not.toHaveBeenCalled()
    expect(replyImage).toHaveBeenCalledTimes(2)
    const [threadId, messageId, src] = replyImage.mock.calls[0]!
    expect([threadId, messageId, decodeURIComponent(String(src))]).toEqual([id, 'a1', PATH])
    // A backslashed path and one with spaces reach the window spelled differently from the reply's text: both are
    // still part of the thread's preview.
    click(host.querySelector('button[aria-label="Open image: page"]'))
    expect(shownSrc()).toMatch(/^blob:remote-/)
    expect(counter()).toBe('1 / 2')
    click(next())
    expect(counter()).toBe('2 / 2')
  })

  it('says so when it was removed to free space', async () => {
    replyImage.mockRejectedValue(Object.assign(new Error('gone'), { code: 'file_gone', details: { reason: 'removed' } }))
    await act(async () => root.render(createElement(MessageList, { messages: reply(`![page](${PATH})`), status: 'ready', threadId: 'thread-1' })))
    expect(host.querySelector('.an-md-picture')!.textContent).toBe('pageRemoved to free space')
  })

  it('ends its own line: the line breaks beside it are not drawn as empty lines, and other breaks stay', async () => {
    const P = '![page](/home/me/page.png)'
    const text = `One\ntwo:\n${P}\nthree\nfour ${P}  \nfive\n\n- six\n  ${P}\n  seven`
    await act(async () => root.render(createElement(MessageList, { messages: reply(text), status: 'ready', threadId: 'thread-1' })))
    const [paragraph, item] = [host.querySelector('.an-md-p')!, host.querySelector('.an-md-li')!]
    expect(paragraph.textContent).toBe('One\ntwo:  three\nfour  five')
    expect(paragraph.querySelector('br')).toBeNull()
    expect(item.textContent!.trim()).toBe('six  seven')
  })

  it('shares its line with the pictures beside it, and never with words', async () => {
    const [A, B, C] = ['a', 'b', 'c'].map((name) => `![${name}](/home/me/${name}.png)`)
    await act(async () => root.render(createElement(MessageList, { messages: reply(`One ${A} two ${B} ${C}${A}\n${B} three\n\n- ${A} ${C}`), status: 'ready', threadId: 'thread-1' })))
    const names = (element: Element) => [...element.querySelectorAll('img')].map((image) => image.alt).join('')
    expect([...host.querySelectorAll('.an-md-pictures')].map((row) => [names(row), row.textContent!.trim()])).toEqual([['bcab', ''], ['ac', '']])
    expect(host.querySelector('.an-md-p')!.textContent!.replace(/\s+/g, ' ')).toBe('One two three')
  })

  it('has the shape its reply says from the start, and keeps the box it was drawn in', async () => {
    const box = (name: string) => { const { style } = host.querySelectorAll<HTMLElement>('.an-md-picture')[name === 'old' ? 0 : 1]!; return [style.width, style.aspectRatio] }
    const draws = (name: string) => act(async () => {
      const image = host.querySelector<HTMLImageElement>(`img[alt="${name}"]`)!
      Object.defineProperties(image, { naturalWidth: { value: 1200 }, naturalHeight: { value: 800 } })
      image.dispatchEvent(new Event('load'))
    })
    const draw = (known: string[], threadId: string, status: 'ready' | 'streaming' = 'ready') => act(async () => root.render(createElement(MessageList, {
      messages: mousseToUIMessages([{ id: 'a1', role: 'assistant', content: 'A ![old](/home/me/old.png) and ![new](</home/me/new.png>)', timestamp: '2026-01-01T00:00:00.000Z', ...(status === 'streaming' ? { streaming: true } : {}),
        shownPictures: known.map((name) => ({ name, path: `/home/me/${name}.png`, size: 3, modifiedAt: '', width: 1200, height: 800 })) }]),
      status, threadId,
    })))
    const [OWN, FIXED] = [['480px', '480 / 320'], ['', '']]
    let read = () => {}
    replyImage.mockImplementation(() => new Promise((resolve) => { const last = read; read = () => { last(); resolve({ data: new Uint8Array([4]), mimeType: 'image/png', size: 1 }) } }))
    await draw(['new'], 'thread-sizes')
    expect([box('old'), box('new')]).toEqual([FIXED, OWN])
    await act(async () => read())
    await draws('old')
    await draws('new')
    expect([box('old'), box('new')]).toEqual([FIXED, OWN])
    // A size said once it is drawn moves nothing.
    await draw(['old', 'new'], 'thread-sizes')
    expect([box('old'), box('new')]).toEqual([FIXED, OWN])
    // In a reply still being written, whose size is not said yet, it takes its shape as it is drawn.
    act(() => root.unmount())
    root = createRoot(host)
    await draw([], 'thread-writing', 'streaming')
    // The words come at a reading pace.
    await vi.waitFor(async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) }); expect(box('old')).toEqual(FIXED) }, 3000)
    await act(async () => read())
    await draws('old')
    expect(box('old')).toEqual(OWN)
  })

  it('is words, not a row, beside a badge or a link, until the badge turns out to be a picture', async () => {
    const rows = () => host.querySelectorAll('.an-md-pictures').length
    const text = '![a](/home/me/a.png) ![link](http://example.com/a.png)\n\n![b](/home/me/b.png) ![map](https://example.com/icons/chart.png)'
    await act(async () => root.render(createElement(MessageList, { messages: reply(text), status: 'ready', threadId: 'thread-1' })))
    expect(rows()).toBe(0)
    await act(async () => {
      const image = host.querySelector<HTMLImageElement>('img[alt="map"]')!
      Object.defineProperties(image, { naturalWidth: { value: 960 }, naturalHeight: { value: 480 } })
      image.dispatchEvent(new Event('load'))
    })
    expect(rows()).toBe(1)
  })

  it('waits in a box of its own, and one from the web that turns out tiny, or is named like a badge, stays in its line', async () => {
    const draws = (label: string, width: number, height: number) => act(async () => {
      const image = host.querySelector<HTMLImageElement>(`img[alt="${label}"]`)!
      Object.defineProperties(image, { naturalWidth: { value: width }, naturalHeight: { value: height } })
      image.dispatchEvent(new Event('load'))
    })
    const box = (label: string) => { const { classList, style } = host.querySelector(`img[alt="${label}"]`)!.closest<HTMLElement>('.an-md-picture')!; return [classList.contains('is-in-line'), style.width, style.aspectRatio] }
    const text = 'a ![plan](https://example.com/plan.png) b ![tick](https://example.com/tick.png) c ![build](https://example.com/build/badge.png) d ![map](https://example.com/icons/map.png)'
    const messages = reply(text)
    const draw = () => act(async () => root.render(createElement(MessageList, { messages, status: 'ready', threadId: 'thread-1' })))
    await draw()
    expect(['plan', 'tick', 'build', 'map'].map(box)).toEqual([[false, '', ''], [false, '', ''], [true, '', ''], [true, '', '']])
    await draws('plan', 960, 480)
    await draws('tick', 24, 24)
    await draws('build', 104, 20)
    await draws('map', 960, 480)
    // The large one keeps the box it waited in, so the words around it stay where they are.
    expect(['plan', 'tick', 'build', 'map'].map(box)).toEqual([[false, '', ''], [true, '24px', '24 / 24'], [true, '104px', '104 / 20'], [false, '480px', '480 / 240']])
    // Drawn again, it has its own shape from the start.
    act(() => root.unmount())
    root = createRoot(host)
    await draw()
    expect(box('plan')).toEqual([false, '480px', '480 / 240'])
  })
})

describe("an image file a reply of another computer's thread shows, when it comes back into view", () => {
  const REMOTE = 'nod_1aj4yqjf4c1dce9m4hysce1c5h:thread-1'
  const pathOf = (n: number) => `C:\\Users\\me\\shots\\p${n}.png`
  const replyOf = (text: string) => [{ id: 'a1', role: 'assistant', parts: [{ type: 'text', text }] }] as unknown as UIMessage[]
  let replyImage: ReturnType<typeof vi.fn>
  /** Each file's write time on the other computer; all start at 7. */
  let mtimes: Map<string, number>
  let revoke: ReturnType<typeof vi.fn>
  /**
   * Where what is drawn is, as the observers report it now and on each `scroll`: in view, just out of it (within an
   * observer's margin, so only one with a margin reports it), or far away.
   */
  type Where = 'in' | 'just out' | 'far'
  let where: Where = 'in'
  type Observer = { report: IntersectionObserverCallback; margin: string; targets: Set<Element> }
  const observers = new Set<Observer>()
  const seen = (observer: Observer) => where === 'in' || (where === 'just out' && observer.margin !== '0px 0px')
  const scroll = (to: Where) => act(async () => {
    where = to
    for (const observer of [...observers]) {
      observer.report([...observer.targets].map((target) => ({ target, isIntersecting: seen(observer) }) as IntersectionObserverEntry), observer as unknown as IntersectionObserver)
    }
  })

  beforeEach(() => {
    where = 'in'
    observers.clear()
    vi.stubGlobal('IntersectionObserver', class {
      private readonly entry: Observer
      constructor(report: IntersectionObserverCallback, options?: IntersectionObserverInit) { this.entry = { report, margin: options?.rootMargin ?? '0px', targets: new Set() }; observers.add(this.entry) }
      observe(target: Element) { this.entry.targets.add(target); this.entry.report([{ target, isIntersecting: seen(this.entry) } as IntersectionObserverEntry], this as unknown as IntersectionObserver) }
      unobserve() {}
      disconnect() { observers.delete(this.entry) }
    })
    mtimes = new Map()
    replyImage = vi.fn(async (_threadId: string, _messageId: string, src: string, known?: { size: number; mtimeMs?: number }) => {
      const mtimeMs = mtimes.get(src) ?? 7
      if (known && known.size === 3 && known.mtimeMs === mtimeMs) return null
      return { data: new Uint8Array([4, 5, 6]), mimeType: src.startsWith('https:') ? 'image/jpeg' : 'image/png', size: 3, mtimeMs }
    })
    ;(window as unknown as { mousse: unknown }).mousse = { threads: { replyImage } }
    resetReplyImages()
    let blobs = 0
    URL.createObjectURL = vi.fn(() => `blob:remote-${++blobs}`)
    revoke = vi.fn()
    URL.revokeObjectURL = revoke as unknown as typeof URL.revokeObjectURL
  })

  afterEach(() => { delete (window as unknown as { mousse?: unknown }).mousse })

  const draw = async (text: string) => {
    await act(async () => root.render(createElement(MessageList, { messages: replyOf(text), status: 'ready', threadId: REMOTE })))
    await act(async () => {})
  }
  const shown = () => [...host.querySelectorAll('.an-message-list img')].map((image) => image.getAttribute('src'))
  const change = (n: number) => mtimes.set(String(replyImage.mock.calls.find((call) => decodeURIComponent(String(call[2])).endsWith(`p${n}.png`))![2]), 8)

  it('is checked each time it is scrolled back to, kept while unchanged, and shown anew once changed; the web picture is never checked', async () => {
    // The same picture twice, and one from the web: one key each. Drawn just out of view, they are read ahead of it.
    where = 'just out'
    await draw(`![p1](${pathOf(1)}) again ![p1](${pathOf(1)}) ![Ferry](https://example.com/ferry.jpg)`)
    const [first, , web] = shown()
    expect(shown()).toEqual([first, first, web])
    expect(replyImage).toHaveBeenCalledTimes(2)

    await scroll('in')
    await scroll('far')
    await scroll('in')
    // Each time in view, both copies of the picture ask once, with what the file was; the web picture is never asked again.
    expect(replyImage.mock.calls.slice(2).map((call) => call[3])).toEqual([{ size: 3, mtimeMs: 7 }, { size: 3, mtimeMs: 7 }])
    expect(shown()).toEqual([first, first, web])

    // Scrolled only just out of view, still within the margin pictures are first read in, and back.
    change(1)
    await scroll('just out')
    await scroll('in')
    const newer = shown()[0]
    expect(newer).not.toBe(first)
    expect(shown()).toEqual([newer, newer, web])
    expect(revoke.mock.calls).toEqual([[first]])
    click(host.querySelector('button[aria-label="Open image: p1"]'))
    expect(shownSrc()).toBe(newer)
    expect(replyImage).toHaveBeenCalledTimes(5)
  })

  it('keeps every address an open preview shows readable until it closes, however many are replaced', async () => {
    const NINE = [1, 2, 3, 4, 5, 6, 7, 8, 9]
    await draw(NINE.map((n) => `![p${n}](${pathOf(n)})`).join(' '))
    const before = shown()
    expect(new Set(before).size).toBe(9)
    click(host.querySelector('button[aria-label="Open image: p1"]'))

    for (const n of NINE) change(n)
    await scroll('far')
    await scroll('in')
    await act(async () => {})
    expect(shown().filter((url) => before.includes(url))).toEqual([])
    expect(revoke).not.toHaveBeenCalled()
    // The preview still steps through the addresses it opened with, all readable.
    expect(shownSrc()).toBe(before[0])
    for (const url of before.slice(1)) {
      click(next())
      expect(shownSrc()).toBe(url)
    }
    click(dialog()!.querySelector('button[aria-label="Close fullscreen (Esc)"]'))
    expect(revoke.mock.calls.map(([url]) => url).sort()).toEqual([...before].sort())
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
