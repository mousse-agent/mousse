// @vitest-environment jsdom
/**
 * A bot's chat shows a reply as a thread's transcript does, through the same components: the thread's Markdown (a wide
 * table in its own scroller, code with Copy and Wrap), Read aloud and Copy, and the thread's applet card and panel, run
 * from the bot's thread. A reply shaped by a web page stays as inert as in a thread, and stricter about pictures: nothing
 * remote loads and nothing runs.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { quoteOf } = await import('../../src/renderer/components/bots/BotChatView')
const { Markdown } = await import('../../src/renderer/chat/components/agent-elements/markdown')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

let root: Root
let host: HTMLElement
let fake: FakeBots
let applets: Record<string, ReturnType<typeof vi.fn>>
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const appInitial = useAppStore.getInitialState()
const trip = summary('trip', { name: 'Trip planner' })
const reply = () => host.querySelector<HTMLElement>('.chat-transcript .from-agent')!
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }

async function open() {
  fake.bots = [trip]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(trip.id))
  await settle()
}

beforeEach(() => {
  fake = fakeBots()
  applets = {
    // The native guest never mounts here: these tests cover what is around it.
    mount: vi.fn(() => new Promise(() => {})),
    unmount: vi.fn(async () => {}),
    update: vi.fn(async () => {}),
    appearance: vi.fn(async () => {}),
    snapshot: vi.fn(async () => ({})),
    suspend: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
    get: vi.fn(async () => ({ source: { html: '<output></output>', css: '', js: '' } })),
    export: vi.fn(async () => {})
  }
  installPreload(fake, { applets, fs: { readAsset: vi.fn(async () => { throw new Error('no file') }) } })
  // Everything drawn here is in view: each element observed is reported so at once, as a browser's first report says.
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly report: IntersectionObserverCallback) {}
    observe(target: Element) { this.report([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver) }
    unobserve() {}
    disconnect() {}
  })
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  useAppStore.setState({ sidebarMode: appInitial.sidebarMode })
  vi.unstubAllGlobals()
  delete (window as { __botRan?: unknown }).__botRan
})

describe('a voice reply with a chat-only block', () => {
  it('is drawn as normal text, and copied and quoted without the fence', async () => {
    const copied = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copied } })
    fake.chats.trip = [message(1, { text: '```chat-only\n**Subject:** Friday\n\nSee [the plan](https://example.com).\n```\n\nThe email is in chat.' })]
    await open()
    const shown = reply()
    expect(shown.querySelector('pre, code')).toBeNull()
    expect(shown.querySelector('.bot-find-text')!.textContent).toMatch(/^Subject: Friday/)
    await act(async () => shown.querySelector<HTMLButtonElement>('button[aria-label="Message actions"]')!.click())
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.row-menu-item')].find((item) => item.textContent === 'Copy')!.click())
    expect(copied).toHaveBeenCalledWith('**Subject:** Friday\n\nSee [the plan](https://example.com).\n\nThe email is in chat.')
    act(() => useBotsStore.getState().setReplyingTo(trip.id, quoteOf(fake.chats.trip![0]!)))
    await settle()
    expect(host.querySelector('.bot-replying')!.textContent).toContain('Subject: Friday')
    expect(host.textContent).not.toContain('chat-only')
  })
})

describe('the quote of a message a reply answers', () => {
  const url = 'https://github.com/mousse-agent/mousse/pull/4443'
  /** `text` as a quote keeps it: its first 159 characters and "…". */
  const cutTo160 = (text: string) => `${text.padEnd(200, 'x').slice(0, 159)}…`
  const strip = () => host.querySelector<HTMLButtonElement>('.chat-transcript .bot-reply-quote')!
  async function openQuoting(quoted: { id: string; author: 'bot' | 'owner'; text: string }) {
    fake.chats.trip = [message(1, { author: quoted.author, text: 'First' }), message(2), message(3, { author: 'owner', text: 'Go on', replyTo: quoted })]
    await open()
  }

  it.each<[string, 'bot' | 'owner', string, string]>([
    ['links, code and marks', 'bot', `*Both* [Desktop](${url}) and [wiki](https://example.com/a_(b)) run \`npm test\` ~~now~~`, 'Both Desktop and wiki run npm test now'],
    ['bold with a link cut in its address', 'bot', cutTo160('**See [Desktop](https://example.com/'), 'See Desktop…'],
    ['bold with code cut short', 'bot', cutTo160('**Run `npm '), `Run npm ${'x'.repeat(148)}…`],
    ['a list item', 'owner', '2. use the [second](https://example.com) one', '2. use the second one'],
    ['marks a person typed that mark nothing', 'owner', 'snake_case_name is 2 * 3 * 4 <b> in /tmp/*…', 'snake_case_name is 2 * 3 * 4 <b> in /tmp/*…'],
    ['a picture alone', 'bot', '![Map](https://example.com/map.png)', 'photo']
  ])('reads as the message does: %s', async (_name, author, text, shown) => {
    await openQuoting({ id: 'm1', author, text })
    expect(strip().querySelector('span')!.textContent).toBe(shown)
  })

  it('keeps the names of files whose message is not loaded', async () => {
    await openQuoting({ id: 'm0', author: 'owner', text: '__init__.py, notes.md' })
    expect(strip().querySelector('span')!.textContent).toBe('__init__.py, notes.md')
  })

  it('is one button that leads to the message, and its data stays as it was', async () => {
    const quoted = { id: 'm1', author: 'bot' as const, text: cutTo160(`**1. Quote fixes** — [Desktop #4443](${url}) and [Phone #540](${url}/`) }
    await openQuoting({ ...quoted })
    expect(strip().getAttribute('aria-label')).toBe("Replying to Trip planner's message: 1. Quote fixes — Desktop #4443 and Phone #540…")
    expect(strip().querySelector('a, button')).toBeNull()
    await act(async () => strip().querySelector('span')!.click())
    await settle()
    expect(host.querySelector('.is-shown')?.outerHTML).toContain('data-message-id="m1"')
    expect(useBotsStore.getState().chats.trip!.messages.at(-1)!.replyTo).toEqual(quoted)
  })
})

describe('a reply shaped by a web page', () => {
  it('loads nothing remote, runs nothing and links nothing unsafe', async () => {
    fake.chats.trip = [message(1, {
      text: [
        'Found it.',
        '<img src="https://tracker.example/a.gif" alt="pixel">',
        '<picture><source srcset="https://tracker.example/b.png"><img src="https://tracker.example/b.png" alt="b"></picture>',
        '<script>window.__botRan = true</script>',
        '<iframe src="https://tracker.example/frame"></iframe>',
        '<a href="javascript:window.__botRan = true">run</a> and [passwords](file:///etc/passwd)',
        '![chart](https://tracker.example/chart.png)'
      ].join('\n\n')
    })]
    await open()
    const shown = reply()
    for (const element of shown.querySelectorAll('[src], [srcset]')) {
      expect(element.getAttribute('src') ?? '').not.toMatch(/^(https?:)?\/\//)
      expect(element.getAttribute('srcset') ?? '').not.toMatch(/https?:/)
    }
    expect(shown.querySelector('script, iframe, source')).toBeNull()
    expect((window as { __botRan?: unknown }).__botRan).toBeUndefined()
    expect([...shown.querySelectorAll('a[href]')].some((link) => /^(javascript|file):/i.test(link.getAttribute('href')!))).toBe(false)
    // A web picture is never loaded here: the bot's computer is asked for it, by the message that shows it.
    expect(fake.calls.filter(([name]) => name === 'webPicture').map((call) => call[3])).toEqual(expect.arrayContaining(['https://tracker.example/chart.png', 'https://tracker.example/a.gif']))
  })

  it('keeps the bot\'s rule for text a thread drew first', async () => {
    const text = 'The map: ![Map](https://example.com/map.png)'
    const thread = document.createElement('div')
    document.body.append(thread)
    const threadRoot = createRoot(thread)
    await act(async () => threadRoot.render(createElement(Markdown, { content: text })))
    // Markdown with no reply behind it shows a web picture as its link.
    expect(thread.querySelector('img')).toBeNull()
    expect(thread.querySelector('a.an-md-image-web')?.getAttribute('href')).toBe('https://example.com/map.png')
    fake.chats.trip = [message(1, { text })]
    URL.createObjectURL = vi.fn(() => 'blob:map')
    URL.revokeObjectURL = vi.fn()
    await open()
    // The bot's rule asks the bot's computer for it, for this message.
    expect(fake.calls.filter(([name]) => name === 'webPicture')).toEqual([['webPicture', 'trip', 'm1', 'https://example.com/map.png', 0]])
    expect(reply().querySelector('button[aria-label="Open image: Map"]')).not.toBeNull()
    act(() => threadRoot.unmount())
    thread.remove()
  })
})
