// @vitest-environment jsdom
/**
 * Pictures in a bot's chat: the owner's attached images as thumbnails that open the chat's preview with Previous and
 * Next, `data:` images, image files and pictures from the web in the bot's replies, and what stays out (SVG, other files).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { botChatImages, botImageSource, isImageFile } from '../../src/renderer/components/bots/imageSources'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { resetBotFileImages } = await import('../../src/renderer/components/bots/BotImages')
const { resetRemotePictures } = await import('../../src/renderer/lib/remotePictures')

const PNG = 'data:image/png;base64,iVBORw0KGgo='
const SVG = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')}`
const FOLDER = '/home/me/.mousse/bots/files/trip/attachments/2026-11-12'

let root: Root
let host: HTMLElement
let fake: FakeBots
let readAsset: ReturnType<typeof vi.fn>
let blobs = 0
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const appInitial = useAppStore.getInitialState()
const trip = summary('trip', { name: 'Trip planner' })
const transcript = () => host.querySelector<HTMLElement>('.chat-transcript')!
const overlay = () => document.querySelector<HTMLElement>('.image-preview-overlay')
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }
const key = async (name: string) => { await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) }) }
const shown = () => ({ label: overlay()?.getAttribute('aria-label'), counter: overlay()?.querySelector('.image-preview-counter')?.textContent })

async function open() {
  fake.bots = [trip]
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(trip.id))
  await settle()
}

beforeEach(() => {
  fake = fakeBots()
  blobs = 0
  // Image files come through the Files panel's preview read; the type is the one the file turned out to be.
  readAsset = vi.fn(async (name: string) => ({ data: new Uint8Array([1, 2, 3]), mimeType: name.endsWith('.svg') ? 'image/svg+xml' : 'image/png', size: 3 }))
  installPreload(fake, { fs: { readAsset } })
  URL.createObjectURL = vi.fn(() => `blob:image-${++blobs}`)
  URL.revokeObjectURL = vi.fn()
  resetBotFileImages()
  resetRemotePictures()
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
})

describe('the owner’s attached images', () => {
  it('show as thumbnails above the words, with other files under them (a PDF as its card), and open the preview with Previous and Next', async () => {
    fake.chats.trip = [
      message(1, {
        author: 'owner', text: 'Plan three days like this?', attachments: [
          { name: 'beach.png', path: `${FOLDER}/beach.png` },
          { name: 'harbour.jpg', path: `${FOLDER}/harbour.jpg` },
          { name: 'tickets.pdf', path: `${FOLDER}/tickets.pdf` },
          { name: 'old-town.webp', path: `${FOLDER}/old-town.webp` }
        ]
      }),
      message(2, { text: `Here is day one:\n\n![Day 1](${PNG})` })
    ]
    await open()
    const owner = transcript().querySelector('.bot-you')!
    const tiles = [...owner.querySelectorAll<HTMLButtonElement>('.bot-images button.bot-image')]
    expect(tiles.map((tile) => tile.title)).toEqual(['beach.png', 'harbour.jpg', 'old-town.webp'])
    expect(owner.querySelector('.bot-images')?.getAttribute('data-count')).toBe('3')
    expect(tiles.map((tile) => tile.querySelector('img')!.getAttribute('src'))).toEqual(['blob:image-1', 'blob:image-2', 'blob:image-3'])
    // Each file is read by name from its own folder, as the Files panel reads a file outside a thread.
    expect(readAsset.mock.calls.map((call) => [call[0], call[3]])).toEqual([['beach.png', FOLDER], ['harbour.jpg', FOLDER], ['old-town.webp', FOLDER]])
    // Pictures first, then the words, then any other file.
    const content = owner.querySelector('.bot-you-content')!
    const parts = ['bot-images', 'bot-you-bubble', 'bot-you-files']
    expect([...content.children].map((child) => parts.find((name) => child.classList.contains(name)))).toEqual(parts)
    expect([...owner.querySelectorAll('.bot-you-files button.bot-file-pdf-open')].map((card) => card.getAttribute('aria-label'))).toEqual(['Open tickets.pdf'])

    await click(tiles[1])
    expect(shown()).toEqual({ label: 'harbour.jpg', counter: '2 / 4' })
    await key('ArrowRight')
    expect(shown()).toEqual({ label: 'old-town.webp', counter: '3 / 4' })
    await key('ArrowRight')
    // The bot's reply image is in the same set.
    expect(shown()).toEqual({ label: 'Day 1', counter: '4 / 4' })
    expect(overlay()?.querySelector('[aria-label^="Next image"]')).toBeNull()
    await click(overlay()?.querySelector('[aria-label^="Previous image"]'))
    expect(shown()).toEqual({ label: 'old-town.webp', counter: '3 / 4' })
    await key('Escape')
    expect(overlay()).toBeNull()
  })

  it('keeps an image’s box while the message is on its way, so nothing moves when it arrives', async () => {
    await open()
    await act(async () => useBotsStore.setState({ pending: { trip: [message(Number.MAX_SAFE_INTEGER, { id: 'pending:r1', author: 'owner', text: '', attachments: [{ name: 'shot.png', path: '' }] })] } }))
    const box = transcript().querySelector('.bot-you .bot-images .bot-image')!
    expect(box.classList.contains('is-empty')).toBe(true)
    expect(box.getAttribute('title')).toBe('shot.png')
    expect(readAsset).not.toHaveBeenCalled()
  })

  it('shows a file that can’t be read as its name in the same box', async () => {
    readAsset.mockRejectedValueOnce(new Error('gone'))
    fake.chats.trip = [message(1, { author: 'owner', text: '', attachments: [{ name: 'lost.png', path: `${FOLDER}/lost.png` }] })]
    await open()
    const box = transcript().querySelector('.bot-you .bot-image.is-failed')!
    expect(box.textContent).toBe('lost.png')
    expect(box.querySelector('img')).toBeNull()
  })
})

describe('an image file written again at the same path', () => {
  it('is read again when a new message shows it after the file changed, and only then', async () => {
    let file = { size: 3, mtimeMs: 1000 }
    readAsset.mockImplementation(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', ...file }))
    const assetStamp = vi.fn(async () => file)
    installPreload(fake, { fs: { readAsset, assetStamp } })
    const shot = { name: 'chart.png', path: `${FOLDER}/chart.png` }
    fake.chats.trip = [message(1, { author: 'owner', text: '', attachments: [shot] })]
    await open()
    const pictures = () => [...transcript().querySelectorAll('.bot-you .bot-image img')].map((img) => img.getAttribute('src'))
    expect(pictures()).toEqual(['blob:image-1'])

    // The same file again, unchanged: checked, not read.
    await act(async () => fake.emit.message('trip', message(2, { author: 'owner', text: '', attachments: [shot] })))
    await settle()
    expect(assetStamp).toHaveBeenCalled()
    expect(readAsset).toHaveBeenCalledTimes(1)
    expect(pictures()).toEqual(['blob:image-1', 'blob:image-1'])

    // Written again at the same size: the new write time is enough to read it again, and the old picture goes.
    file = { size: 3, mtimeMs: 2000 }
    await act(async () => fake.emit.message('trip', message(3, { author: 'owner', text: '', attachments: [shot] })))
    await settle()
    expect(readAsset).toHaveBeenCalledTimes(2)
    expect(pictures()).toEqual(['blob:image-2', 'blob:image-2', 'blob:image-2'])
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:image-1')
  })
})

describe('a picture a bot of this computer writes again at the same path and shows in a newer reply', () => {
  it.each([
    ['written again', { size: 4, mtimeMs: 2000 }, ['blob:image-2', 'blob:image-2'], 2],
    ['unchanged', { size: 3, mtimeMs: 1000 }, ['blob:image-1', 'blob:image-1'], 1]
  ])('shows the file as it is now when it was %s', async (_case, after, pictures, reads) => {
    let file = { size: 3, mtimeMs: 1000 }
    readAsset.mockImplementation(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', ...file }))
    installPreload(fake, { fs: { readAsset, assetStamp: vi.fn(async () => file) } })
    const reply = (seq: number) => message(seq, { text: `The mock:\n\n![Mock](/home/me/.mousse/bots/files/trip/mocks/chip.png)` })
    fake.chats.trip = [reply(1)]
    await open()
    file = after
    await act(async () => fake.emit.message('trip', reply(2)))
    await settle()
    expect(readAsset).toHaveBeenCalledTimes(reads)
    expect([...transcript().querySelectorAll('.bot-reply-media img')].map((img) => img.getAttribute('src'))).toEqual(pictures)
  })
})

describe('an image file that could not be read yet', () => {
  it('is read again a moment later, and shows once it can be', async () => {
    readAsset.mockRejectedValueOnce(new Error('busy'))
    fake.chats.trip = [message(1, { author: 'owner', text: '', attachments: [{ name: 'late.png', path: `${FOLDER}/late.png` }] })]
    await open()
    expect(transcript().querySelector('.bot-you .bot-image.is-failed')?.textContent).toBe('late.png')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)) })
    await settle()
    expect(transcript().querySelector('.bot-you .bot-image img')?.getAttribute('src')).toBe('blob:image-1')
    expect(readAsset).toHaveBeenCalledTimes(2)
  })
})

describe('an image the owner sends', () => {
  it('keeps the composer’s picture in place from sending until the sent copy is read', async () => {
    await open()
    let sent!: () => void
    const gate = new Promise<void>((resolve) => { sent = resolve })
    const send = fake.client.send as ReturnType<typeof vi.fn>
    const realSend = send.getMockImplementation()!
    send.mockImplementationOnce((...args: unknown[]) => gate.then(() => realSend(...args)))
    let read!: () => void
    readAsset.mockImplementationOnce(() => new Promise((resolve) => { read = () => resolve({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', size: 3, mtimeMs: 1 }) }))
    const file = new File([new Uint8Array([1, 2, 3])], 'paste-1.png', { type: 'image/png' })
    await act(async () => useBotsStore.getState().setAttachments(trip.id, [{ id: 'a1', file, previewUrl: 'blob:preview' }]))
    const sending = act(async () => { await useBotsStore.getState().send(trip.id) })
    await act(async () => {})
    const picture = () => transcript().querySelector('.bot-you .bot-image img')?.getAttribute('src')
    // While it is on its way.
    expect(picture()).toBe('blob:preview')
    sent()
    await sending
    await act(async () => {})
    // Sent, its copy still being read.
    expect(picture()).toBe('blob:preview')
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:preview')
    await act(async () => read())
    await settle()
    expect(picture()).toBe('blob:image-1')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })
})

describe('images in the bot’s replies', () => {
  it('shows a data:image/png and an image file from its work as the reply’s pictures, named by their alt text', async () => {
    fake.chats.trip = [message(1, { text: `Sketch:\n\n![Day 1 sketch](${PNG})\n\nRoute:\n\n![Route map](/home/me/.mousse/bots/files/trip/route.png)` })]
    await open()
    // Above the words, as a messenger's picture message: the name is the alt text and the label, never a tooltip.
    const tiles = [...transcript().querySelectorAll<HTMLButtonElement>('.from-agent .bot-reply-media button.bot-picture')]
    expect(tiles.map((tile) => [tile.querySelector('img')!.getAttribute('alt'), tile.querySelector('img')!.getAttribute('src')])).toEqual([['Day 1 sketch', PNG], ['Route map', 'blob:image-1']])
    await click(tiles[0])
    expect(shown()).toEqual({ label: 'Day 1 sketch', counter: '1 / 2' })
  })

  it('never shows an SVG, whether a data: URL or a file', async () => {
    fake.chats.trip = [message(1, { text: `![Badge](${SVG}) and ![Logo](/home/me/logo.svg)` })]
    await open()
    const reply = transcript().querySelector('.from-agent')!
    expect(reply.querySelector('img')).toBeNull()
    expect(reply.innerHTML).not.toContain('svg+xml')
    expect([...reply.querySelectorAll('.bot-image-link.is-blocked')].map((element) => element.textContent)).toEqual(['Badge', 'Logo'])
    expect(readAsset).not.toHaveBeenCalled()
  })

  it("shows a picture from the web in the bot's reply, handed over by the bot's computer and never loaded by the window", async () => {
    fake.chats.trip = [message(1, { text: 'The ferry: ![Ferry](https://example.com/ferry.jpg) and ![](http://tracker.example/pixel.gif)' })]
    await open()
    const reply = transcript().querySelector('.from-agent')!
    // Asked of the bot's computer for this message, never of the web.
    expect(fake.calls.filter(([name]) => name === 'webPicture')).toEqual([['webPicture', 'trip', 'm1', 'https://example.com/ferry.jpg', 0]])
    const pictures = [...reply.querySelectorAll<HTMLImageElement>('img')]
    expect(pictures.map((image) => image.getAttribute('src'))).toEqual(['blob:image-1'])
    expect(reply.innerHTML).not.toMatch(/src="https?:/)
    // An http picture stays a link.
    expect([...reply.querySelectorAll<HTMLAnchorElement>('a.bot-image-link')].map((link) => link.title)).toEqual(['http://tracker.example/pixel.gif'])
    await click(reply.querySelector('button[aria-label="Open image: Ferry"]'))
    expect(shown().label).toContain('Ferry')
  })

  it("says why a picture from the web couldn't load, beside a link that opens it in the browser", async () => {
    const opened = vi.spyOn(window, 'open').mockImplementation(() => null)
    useAppStore.setState({ sidebarMode: 'chats' })
    vi.mocked(fake.client.webPicture).mockRejectedValue(Object.assign(new Error('private'), { code: 'web_picture_failed', details: { reason: 'web_blocked_address' } }))
    fake.chats.trip = [message(1, { text: '![Router](https://router.example/admin.png)' })]
    await open()
    const reply = transcript().querySelector('.from-agent')!
    expect(reply.querySelector('img')).toBeNull()
    const link = reply.querySelector<HTMLAnchorElement>('a.an-md-image-web')!
    expect(link.textContent).toContain('Router')
    expect(link.textContent).toContain('Private address')
    await click(link)
    expect(opened).toHaveBeenCalledWith('https://router.example/admin.png', '_blank', 'noopener,noreferrer')
    opened.mockRestore()
  })

  it("keeps a picture from the web in the owner's own words a link, never asked for", async () => {
    fake.chats.trip = [message(1, { author: 'owner', text: 'Like this? ![Mine](https://example.com/mine.jpg)' })]
    await open()
    expect(fake.calls.some(([name]) => name === 'webPicture')).toBe(false)
    expect(transcript().querySelector('img')).toBeNull()
  })

  it('shows files the bot sends: images as its pictures, a PDF as its card', async () => {
    fake.chats.trip = [message(1, { text: 'Done.', attachments: [{ name: 'plan.pdf', path: '/home/me/plan.pdf' }, { name: 'map.gif', path: '/home/me/map.gif' }] })]
    await open()
    const reply = transcript().querySelector('.from-agent')!
    expect([...reply.querySelectorAll('.bot-reply-media button.bot-picture')].map((tile) => tile.getAttribute('aria-label'))).toEqual(['Open picture: map.gif'])
    expect([...reply.querySelectorAll('button.bot-file-pdf-open')].map((card) => card.getAttribute('aria-label'))).toEqual(['Open plan.pdf'])
  })
})

describe('image sources', () => {
  it('allows only raster data: images and local image files', () => {
    expect(botImageSource(PNG)).toEqual({ kind: 'data', url: PNG })
    expect(botImageSource('data:image/jpeg;base64,/9j/4AAQ')).toEqual({ kind: 'data', url: 'data:image/jpeg;base64,/9j/4AAQ' })
    expect(botImageSource(SVG)).toEqual({ kind: 'blocked' })
    expect(botImageSource('data:text/html;base64,PGgxPg==')).toEqual({ kind: 'blocked' })
    expect(botImageSource('data:image/png,<svg onload=x>')).toEqual({ kind: 'blocked' })
    expect(botImageSource('javascript:alert(1)')).toEqual({ kind: 'blocked' })
    expect(botImageSource('https://example.com/a.png')).toEqual({ kind: 'web', url: 'https://example.com/a.png' })
    expect(botImageSource('http://example.com/a.png')).toEqual({ kind: 'link', url: 'http://example.com/a.png' })
    expect(botImageSource('/home/me/My%20photo.png')).toEqual({ kind: 'file', path: '/home/me/My photo.png' })
    expect(botImageSource('file:///home/me/a.jpg')).toEqual({ kind: 'file', path: '/home/me/a.jpg' })
    expect(botImageSource('file://server/share/a.jpg')).toEqual({ kind: 'blocked' })
    expect(botImageSource('\\\\server\\share\\a.png')).toEqual({ kind: 'blocked' })
    expect(botImageSource('C:\\Users\\me\\a.png')).toEqual({ kind: 'file', path: 'C:\\Users\\me\\a.png' })
    expect(botImageSource('relative/a.png')).toEqual({ kind: 'blocked' })
    expect(botImageSource('/home/me/notes.txt')).toEqual({ kind: 'blocked' })
    expect(isImageFile('x.SVG')).toBe(false)
    expect(isImageFile('x.JPEG')).toBe(true)
  })

  it('lists a chat’s images in display order, each once, leaving out files not read yet', () => {
    const images = botChatImages([
      message(1, { author: 'owner', text: `![again](${PNG})`, attachments: [{ name: 'a.png', path: '/f/a.png' }, { name: 'b.png', path: '/f/b.png' }, { name: 'c.txt', path: '/f/c.txt' }] }),
      message(2, { text: `![first](${PNG}) ![a](/f/a.png)`, attachments: [{ name: 'd.png', path: '/f/d.png' }] })
    ], (path) => (path === '/f/b.png' ? undefined : `blob:${path}`))
    expect(images.map((image) => [image.id, image.filename])).toEqual([['/f/a.png', 'a.png'], [PNG, 'again'], ['/f/d.png', 'd.png']])
  })
})
