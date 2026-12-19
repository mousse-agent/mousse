// @vitest-environment jsdom
/**
 * Pictures in a bot's chat: the owner's attached images as thumbnails that open the chat's preview with Previous and
 * Next, `data:` images, image files and pictures from the web in the bot's replies, and what stays out (SVG, other files).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { botImageSource, isImageFile } from '../../src/renderer/components/bots/imageSources'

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

describe('images in the bot’s replies', () => {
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

  it("keeps a picture from the web in the owner's own words a link, never asked for", async () => {
    fake.chats.trip = [message(1, { author: 'owner', text: 'Like this? ![Mine](https://example.com/mine.jpg)' })]
    await open()
    expect(fake.calls.some(([name]) => name === 'webPicture')).toBe(false)
    expect(transcript().querySelector('img')).toBeNull()
  })
})

describe('image files read again', () => {
  it('reads a file again once for each new hash its messages give, though its size and write time look the same, and never takes turns', async () => {
    const { loadFileImage } = await import('../../src/renderer/components/bots/fileImageCache')
    const assetStamp = vi.fn(async () => ({ size: 3, mtimeMs: 1 }))
    const stamped = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', size: 3, mtimeMs: 1 }))
    installPreload(fake, { fs: { readAsset: stamped, assetStamp } })
    const path = '/home/me/shots/panel.png'
    await loadFileImage(path, 'a')
    await loadFileImage(path, 'a')
    expect(stamped).toHaveBeenCalledTimes(1)
    // Written again within the same write time: the newer message's hash reads it again.
    await loadFileImage(path, 'b')
    expect(stamped).toHaveBeenCalledTimes(2)
    // Both messages shown, looking again in turn: each hash was read for, so neither reads it again.
    await loadFileImage(path, 'a')
    await loadFileImage(path, 'b')
    expect(stamped).toHaveBeenCalledTimes(2)
    // A hash asked for while a read is under way gets one read after it.
    const under = loadFileImage(path, 'c')
    const after = loadFileImage(path, 'd')
    await under
    await after
    expect(stamped).toHaveBeenCalledTimes(4)
  })

  it('reads a file once for a hash asked for twice at once, and keeps a hash whose read failed until a read for it succeeds', async () => {
    const { loadFileImage } = await import('../../src/renderer/components/bots/fileImageCache')
    const assetStamp = vi.fn(async () => ({ size: 3, mtimeMs: 1 }))
    const stamped = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', size: 3, mtimeMs: 1 }))
    installPreload(fake, { fs: { readAsset: stamped, assetStamp } })
    const path = '/home/me/shots/panel.png'
    await loadFileImage(path, 'a')
    // Two messages naming the same new hash at once share one read.
    await Promise.all([loadFileImage(path, 'b'), loadFileImage(path, 'b')])
    expect(stamped).toHaveBeenCalledTimes(2)
    // Written again within the same write time, and the first read for the new hash fails: the retry still reads the
    // file itself, though its size and write time look the same.
    stamped.mockRejectedValueOnce(new Error('busy'))
    await loadFileImage(path, 'c')
    expect(stamped).toHaveBeenCalledTimes(3)
    await loadFileImage(path)
    expect(stamped).toHaveBeenCalledTimes(4)
    await loadFileImage(path, 'c')
    expect(stamped).toHaveBeenCalledTimes(4)
  })

  it('reads a file for a hash asked for during a read that fails right after it, without waiting for that read\'s retries', async () => {
    const { loadFileImage } = await import('../../src/renderer/components/bots/fileImageCache')
    const assetStamp = vi.fn(async () => ({ size: 3, mtimeMs: 1 }))
    const stamped = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', size: 3, mtimeMs: 1 }))
    installPreload(fake, { fs: { readAsset: stamped, assetStamp } })
    const path = '/home/me/shots/panel.png'
    await loadFileImage(path, 'a')
    let fail: (error: Error) => void = () => {}
    stamped.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    const failing = loadFileImage(path, 'b')
    // A newer message names other bytes while the read for the last ones is under way, and that read then fails.
    const newer = loadFileImage(path, 'c')
    fail(new Error('busy'))
    await failing
    await newer
    expect(stamped).toHaveBeenCalledTimes(3)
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
})
