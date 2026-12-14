// @vitest-environment jsdom
/**
 * A bot chat's files that are not pictures, in place in their message (BotFilePreviews.tsx): a video plays in the
 * bubble from its first frame, a sound in a small player, a PDF is a card with its first page and page count, any other
 * file a chip with its icon and size. A large file waits for Load preview. Every preview and chip has the chat's one
 * file menu. A file shows once per message, and a later message showing the same file links to the first preview.
 * The whole chat is mounted with the preload stubbed; jsdom draws nothing, so previews come from the bot's files folder
 * (`localFiles.readPreview`), as a chat opened again finds them.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AT, fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { botFileKey, botFileKind, changedSince, firstPreviews, previewFiles } from '../../src/renderer/components/bots/botFileKinds'
import { DRAWING_AT_ONCE, filePreview, previewsDrawn, resetFilePreviews } from '../../src/renderer/components/bots/filePreviewCache'
import { isImageAttachment } from '../../src/renderer/components/bots/imageSources'
import type { LocalFilePreview } from '../../src/shared/filePreview'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace: ChatPane } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { BotPanelSlot } = await import('../../src/renderer/components/bots/BotPanelSlot')
/** The chat and the app panel's slot its bot's tabs draw into, as `MainViewPanel` mounts it. */
const ChatWorkspace = () => createElement(Fragment, null, createElement(ChatPane), createElement(BotPanelSlot))
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { resetBotFileImages } = await import('../../src/renderer/components/bots/BotImages')

const FOLDER = '/home/me/.mousse/profiles/p1/bots/files/trip'
const at = (name: string) => `${FOLDER}/${name}`
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
const MB = 1024 * 1024

let root: Root
let host: HTMLElement
let fake: FakeBots
let blobs = 0
let sizes: Record<string, number>
let stamp: ReturnType<typeof vi.fn>
let readPreview: ReturnType<typeof vi.fn>
let openMediaUrl: ReturnType<typeof vi.fn>
let releaseMediaUrl: ReturnType<typeof vi.fn>
let localFiles: Record<string, ReturnType<typeof vi.fn>>
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()
const appInitial = useAppStore.getInitialState()
const trip = summary('trip', { name: 'Trip planner' })
const transcript = () => host.querySelector<HTMLElement>('.chat-transcript')!
const article = (id: string) => transcript().querySelector<HTMLElement>(`[data-message-id="${id}"]`)!
const settle = async () => { for (let turn = 0; turn < 6; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
const click = async (element: Element | undefined | null) => { await act(async () => { (element as HTMLElement).click() }); await settle() }
const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('.bot-file-menu [role="menuitem"]')].map((item) => item.textContent)
const contextMenu = async (target: Element) => {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
  await act(async () => { target.dispatchEvent(event) })
  return event
}
const closeMenu = async () => { await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) }) }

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
  sizes = {}
  stamp = vi.fn(async (path: string) => ({ size: sizes[path] ?? 2 * MB, mtimeMs: 1_700_000_000_000 }))
  // Each previewed file has its preview kept in the bot's files folder: a PDF's first page with its page count.
  readPreview = vi.fn(async (_folder: string, path: string): Promise<LocalFilePreview> => ({ ...(path.endsWith('.pdf') ? { pages: 3 } : {}), width: 640, height: 360, mimeType: 'image/jpeg', data: JPEG }))
  openMediaUrl = vi.fn(async (path: string) => ({ url: `mousse-media://stream/${path}`, mimeType: 'video/mp4', size: 10 }))
  releaseMediaUrl = vi.fn(async () => undefined)
  localFiles = {
    stamp, readPreview, writePreview: vi.fn(async () => undefined),
    open: vi.fn(async () => 'file' as const), showInFolder: vi.fn(async () => undefined), saveCopy: vi.fn(async () => null), savePicture: vi.fn(async () => null)
  }
  installPreload(fake, {
    fs: { readAsset: vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', size: 3 })), openMediaUrl, releaseMediaUrl, readFile: vi.fn(async () => '\0') },
    localFiles,
    clipboard: { writeImage: vi.fn(async () => undefined) }
  })
  URL.createObjectURL = vi.fn(() => `blob:preview-${++blobs}`)
  URL.revokeObjectURL = vi.fn()
  resetBotFileImages()
  resetFilePreviews()
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => { (await import('../../src/renderer/components/bots/BotSidePanel')).forgetBotSides() })

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
  useAppStore.setState({ sidebarMode: appInitial.sidebarMode })
  vi.restoreAllMocks()
})

describe('what a file shows as', () => {
  it.each([
    ['clip.mp4', 'video'], ['clip.webm', 'video'], ['Clip.MOV', 'video'], ['clip.m4v', 'video'],
    ['memo.mp3', 'audio'], ['memo.m4a', 'audio'], ['memo.wav', 'audio'], ['memo.ogg', 'audio'], ['memo.opus', 'audio'],
    ['report.pdf', 'pdf'],
    // Never previewed in place: HTML and SVG are chips like any other file.
    ['page.html', 'other'], ['logo.svg', 'other'], ['data.zip', 'other'], ['notes', 'other']
  ])('%s is %s', (name, kind) => {
    expect(botFileKind(name)).toBe(kind)
  })

  // A file is the same file however its path is written.
  it.each([
    ['C:\\Bots\\Clip.mp4', 'c:/bots/clip.mp4'],
    ['/home/me/clip.mp4/', '/home/me/clip.mp4']
  ])('%s is the file %s', (path, key) => {
    expect(botFileKey({ path })).toBe(key)
  })
})

describe('a message\'s files, each once', () => {
  it('tells a file of a bot of another computer by its place there, not the name its words give it', () => {
    // `![chart.png](/…/bots/files/bot-1/clip.mp4)` from another computer: a video, not a picture to drop.
    const files = previewFiles([{ name: 'chart.png', path: '', remote: 'clip.mp4' }], [{ name: 'shot.png', path: '', remote: 'sent/clip.mp4' }])
    expect(files).toEqual([{ name: 'chart.png', path: '', remote: 'clip.mp4' }, { name: 'shot.png', path: '', remote: 'sent/clip.mp4' }])
    expect(isImageAttachment({ name: 'shot.png', path: '', remote: 'sent/clip.mp4' })).toBe(false)
    expect(isImageAttachment({ name: 'clip', path: '', remote: 'sent/map.png' })).toBe(true)
  })

  it('shows a file its words show and also attach once, where the words put it, and pictures not at all', () => {
    const files = previewFiles([{ name: 'The clip', path: at('clip.mp4') }], [
      { name: 'clip.mp4', path: at('clip.mp4') },
      { name: 'map.png', path: at('map.png') },
      { name: 'report.pdf', path: at('report.pdf') },
      { name: 'report.pdf', path: at('report.pdf') }
    ])
    expect(files.map((file) => file.name)).toEqual(['The clip', 'report.pdf'])
  })

  it('links a later message showing the same video, sound or PDF to the first one, never a chip', () => {
    const first = firstPreviews([
      { id: 'a', at: '2026-01-01T00:00:00Z', files: [{ name: 'clip.mp4', path: at('clip.mp4') }, { name: 'data.zip', path: at('data.zip') }] },
      { id: 'b', at: '2026-01-02T00:00:00Z', files: [{ name: 'clip.mp4', path: at('clip.mp4') }, { name: 'memo.mp3', path: at('memo.mp3') }] }
    ])
    expect(Object.fromEntries(first)).toEqual({
      [botFileKey({ path: at('clip.mp4') })]: { id: 'a', at: '2026-01-01T00:00:00Z' },
      [botFileKey({ path: at('memo.mp3') })]: { id: 'b', at: '2026-01-02T00:00:00Z' }
    })
  })

  it('counts a file written after the first message showing it as a different file', () => {
    const first = { id: 'a', at: '2026-01-01T00:00:00Z' }
    expect(changedSince(first, Date.parse('2025-12-31T23:59:00Z'))).toBe(false)
    expect(changedSince(first, Date.parse('2026-01-01T00:00:01Z'))).toBe(true)
  })
})

describe('drawn previews', () => {
  const kept = { width: 640, height: 900, mimeType: 'image/jpeg' as const, data: JPEG }
  it('draws at most two at a time, each file once, and finds one kept in the bot\'s files folder without drawing it', async () => {
    readPreview.mockResolvedValue(null)
    const started: string[] = []
    const finish = new Map<string, () => void>()
    const draw = (name: string) => () => new Promise<LocalFilePreview>((resolve) => { started.push(name); finish.set(name, () => resolve(kept)) })
    const stampOf = { size: 10, mtimeMs: 1 }
    const one = filePreview('pdf', at('a.pdf'), stampOf, FOLDER, draw('a'))
    const again = filePreview('pdf', at('a.pdf'), stampOf, FOLDER, draw('a again'))
    const two = filePreview('pdf', at('b.pdf'), stampOf, FOLDER, draw('b'))
    const three = filePreview('pdf', at('c.pdf'), stampOf, FOLDER, draw('c'))
    await settle()
    expect(DRAWING_AT_ONCE).toBe(2)
    expect(started).toEqual(['a', 'b'])
    finish.get('a')!()
    await settle()
    expect(started).toEqual(['a', 'b', 'c'])
    finish.get('b')!()
    finish.get('c')!()
    expect(await one).toBe(await again)
    await Promise.all([two, three])
    // Kept under the size and write time it was drawn from: the main process keeps nothing if the file changed since.
    expect(localFiles.writePreview).toHaveBeenCalledWith(FOLDER, at('a.pdf'), kept, stampOf)
    expect(readPreview).toHaveBeenCalledWith(FOLDER, at('a.pdf'), stampOf)
    // Kept for the window: drawn again only for a changed file.
    await filePreview('pdf', at('a.pdf'), stampOf, FOLDER, draw('never'))
    expect(previewsDrawn()).toBe(3)
    readPreview.mockResolvedValue(kept)
    await filePreview('pdf', at('a.pdf'), { size: 11, mtimeMs: 2 }, FOLDER, draw('changed'))
    expect(started).not.toContain('changed')
    expect(previewsDrawn()).toBe(3)
  })
})

describe('in the chat', () => {
  it('a bot reply\'s video, sound, PDF and other file each show in place, and nothing plays on its own', async () => {
    sizes[at('data.zip')] = 3 * MB
    fake.chats.trip = [message(1, { id: 'b1', text: 'Here.', attachments: [
      { name: 'clip.mp4', path: at('clip.mp4') }, { name: 'memo.mp3', path: at('memo.mp3') },
      { name: 'report.pdf', path: at('report.pdf') }, { name: 'data.zip', path: at('data.zip') }
    ] })]
    await open()
    const reply = article('b1')
    // The video: its first frame and Play; no player and no stream until Play.
    expect(reply.querySelector('.bot-file-video .bot-file-video-poster img')?.getAttribute('src')).toMatch(/^blob:preview-/)
    expect(reply.querySelector('video')).toBeNull()
    expect(openMediaUrl).not.toHaveBeenCalled()
    await click(button('Play clip.mp4', reply))
    const video = reply.querySelector<HTMLVideoElement>('.bot-file-video video')!
    expect(openMediaUrl).toHaveBeenCalledWith(at('clip.mp4').split('/').pop(), undefined, null, FOLDER)
    expect(video.getAttribute('src')).toBe('mousse-media://stream/clip.mp4')
    expect(video.controls).toBe(true)
    // The sound: a small player once played.
    expect(reply.querySelector('audio')).toBeNull()
    await click(button('Play memo.mp3', reply))
    expect(reply.querySelector<HTMLAudioElement>('.bot-file-audio audio')?.getAttribute('src')).toBe('mousse-media://stream/memo.mp3')
    // The PDF: its first page and page count, and a click opens it in the Files pane.
    const card = button('Open report.pdf', reply)!
    expect(card.querySelector('img')?.getAttribute('src')).toMatch(/^blob:preview-/)
    expect(card.textContent).toContain('3 pages · 2.0 MB')
    // Any other file: its chip with its size.
    expect(button('Open data.zip', reply)?.textContent).toBe('data.zip3.0 MB')
    await click(card)
    expect(host.querySelector('aside.bot-file-pane')?.getAttribute('aria-label')).toContain('report.pdf')
    // The stream goes when the message does.
    act(() => root.unmount())
    expect(releaseMediaUrl).toHaveBeenCalledWith('mousse-media://stream/clip.mp4')
    root = createRoot(host)
  })

  it('the owner\'s video sent from the phone plays in place too', async () => {
    fake.chats.trip = [message(1, { id: 'o1', author: 'owner', text: '', attachments: [{ name: 'VID_2026.mp4', path: at('attachments/VID_2026.mp4') }] })]
    await open()
    expect(button('Play VID_2026.mp4', article('o1'))).toBeTruthy()
    expect(article('o1').querySelector('.bot-file-pill')).toBeNull()
  })

  it('a sound that could not be opened opens again when Play is pressed again', async () => {
    openMediaUrl.mockRejectedValueOnce(new Error('Too many open files.'))
    fake.chats.trip = [message(1, { id: 'b1', attachments: [{ name: 'memo.mp3', path: at('memo.mp3') }] })]
    await open()
    const reply = article('b1')
    await click(button('Play memo.mp3', reply))
    expect(reply.textContent).toContain("This sound can't be played here.")
    expect(reply.querySelector('audio')).toBeNull()
    await click(button('Play memo.mp3', reply))
    expect(openMediaUrl).toHaveBeenCalledTimes(2)
    expect(reply.querySelector<HTMLAudioElement>('.bot-file-audio audio')?.getAttribute('src')).toBe('mousse-media://stream/memo.mp3')
  })

  it('a large video shows its chip and Load preview, and reads nothing for a frame until asked', async () => {
    sizes[at('long.mp4')] = 900 * MB
    fake.chats.trip = [message(1, { id: 'b1', attachments: [{ name: 'long.mp4', path: at('long.mp4') }] })]
    await open()
    const reply = article('b1')
    expect(button('Open long.mp4', reply)?.textContent).toContain('900.0 MB')
    expect(readPreview).not.toHaveBeenCalled()
    await click(button('Load preview of long.mp4', reply))
    expect(readPreview).toHaveBeenCalledWith(FOLDER, at('long.mp4'), { size: 900 * MB, mtimeMs: 1_700_000_000_000 })
    expect(button('Play long.mp4', reply)?.querySelector('img')).toBeTruthy()
  })

  it('a file of a bot of another computer shows its chip with Load preview until a copy of it is here', async () => {
    const remote = summary('trip', { name: 'Trip planner', lives: { name: 'Studio PC' } } as never)
    fake.chats.trip = [message(1, { id: 'b1', attachments: [{ name: 'clip.mp4', path: '', remote: 'sent/clip.mp4' }] })]
    fake.bots = [remote]
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot(remote.id))
    await settle()
    const reply = article('b1')
    expect(button('Load preview of clip.mp4', reply)).toBeTruthy()
    expect(button('Play clip.mp4', reply)).toBeUndefined()
    expect(readPreview).not.toHaveBeenCalled()
  })

  describe('the file menu', () => {
    it('a video offers Open, Save as…, Show in folder, Copy path, and Save frame and Copy frame once it shows a frame', async () => {
      fake.chats.trip = [message(1, { id: 'b1', text: 'Watch this.', attachments: [{ name: 'clip.mp4', path: at('clip.mp4') }] })]
      await open()
      const reply = article('b1')
      await contextMenu(button('Play clip.mp4', reply)!)
      expect(menuItems()).toEqual(['Open', 'Save as…', 'Show in folder', 'Copy path'])
      await closeMenu()
      await click(button('Play clip.mp4', reply))
      const video = reply.querySelector<HTMLVideoElement>('video')!
      Object.defineProperties(video, { videoWidth: { value: 640 }, videoHeight: { value: 360 }, currentTime: { value: 3.4 } })
      // The player's controls hand the right-click to the frame around them: the file's menu, not the window's.
      const event = await contextMenu(video)
      expect(event.defaultPrevented).toBe(true)
      expect(menuItems()).toEqual(['Open', 'Save as…', 'Show in folder', 'Copy path', 'Save frame…', 'Copy frame'])
      await click(button('Show in folder', document.querySelector('.bot-file-menu')!))
      expect(localFiles.showInFolder).toHaveBeenCalledWith(at('clip.mp4'))
      expect(document.querySelector('.bot-file-menu')).toBeNull()
    })

    it('the menu key opens it on a focused preview, and the words of the bubble keep the window\'s own menu', async () => {
      fake.chats.trip = [message(1, { id: 'b1', text: 'Plan attached.', attachments: [{ name: 'report.pdf', path: at('report.pdf') }, { name: 'data.zip', path: at('data.zip') }] })]
      await open()
      const reply = article('b1')
      const card = button('Open report.pdf', reply)!
      card.focus()
      await act(async () => { card.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })) })
      expect(menuItems()).toEqual(['Open', 'Save as…', 'Show in folder', 'Copy path'])
      await closeMenu()
      expect(document.activeElement).toBe(card)
      await act(async () => { card.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })) })
      expect(menuItems()).toHaveLength(4)
      await closeMenu()
      // A chip has the same menu.
      await contextMenu(button('Open data.zip', reply)!)
      expect(menuItems()).toEqual(['Open', 'Save as…', 'Show in folder', 'Copy path'])
      await closeMenu()
      // Outside the previews the bubble's right-click is left to the window (its text menu).
      const words = reply.querySelector('.bot-markdown')!
      expect((await contextMenu(words)).defaultPrevented).toBe(false)
      expect(document.querySelector('.bot-file-menu')).toBeNull()
    })
  })

  describe('one preview per file', () => {
    it('a video the words show and also attach plays once, and a file listed twice shows once', async () => {
      fake.chats.trip = [message(1, { id: 'b1', text: `Made it: ![the clip](${at('clip.mp4')})`, attachments: [
        { name: 'clip.mp4', path: at('clip.mp4') }, { name: 'report.pdf', path: at('report.pdf') }, { name: 'report.pdf', path: at('report.pdf') }
      ] })]
      await open()
      const reply = article('b1')
      expect(reply.querySelectorAll('.bot-file-video')).toHaveLength(1)
      expect(button('Play the clip', reply)).toBeTruthy()
      expect(reply.querySelectorAll('.bot-file-pdf')).toHaveLength(1)
      // Not a broken picture in the words either.
      expect(reply.querySelector('.bot-image-link.is-blocked')).toBeNull()
    })

    it('the same file in a later message is "Same file as above", which takes the reader to the first preview', async () => {
      fake.chats.trip = [
        message(1, { id: 'b1', text: 'First take.', attachments: [{ name: 'clip.mp4', path: at('clip.mp4') }] }),
        message(2, { id: 'o2', author: 'owner', text: 'Again?' }),
        message(3, { id: 'b3', text: 'Same one.', attachments: [{ name: 'clip.mp4', path: at('clip.mp4') }, { name: 'data.zip', path: at('data.zip') }] })
      ]
      await open()
      const later = article('b3')
      expect(later.querySelector('.bot-file-video')).toBeNull()
      // A chip always shows; only the big preview steps aside.
      expect(button('Open data.zip', later)).toBeTruthy()
      await click(button('Same file as above: clip.mp4', later))
      expect(article('b1').querySelector('.bot-file-video')?.classList.contains('is-shown-file')).toBe(true)
    })

    it('a file only in the plain copy of an earlier message\'s question is not its first preview', async () => {
      // The question's bubble shows its words up to `plainFrom`; the clip after it is never drawn there.
      const words = 'Which cut?'
      fake.chats.trip = [
        message(1, { id: 'q1', text: `${words}\n\n![clip](${at('clip.mp4')})`, plainFrom: words.length, question: { questionId: 'q_1', choices: [{ label: 'A' }, { label: 'B' }], other: false, status: 'open' } }),
        message(2, { id: 'b2', text: 'Here it is.', attachments: [{ name: 'clip.mp4', path: at('clip.mp4') }] })
      ]
      await open()
      expect(article('q1').querySelector('.bot-file-video')).toBeNull()
      expect(button('Play clip.mp4', article('b2'))).toBeTruthy()
      expect(article('b2').querySelector('[aria-label="Same file as above: clip.mp4"]')).toBeNull()
    })

    it('a file written over after the first message shows in full in the later one, not as "Same file as above"', async () => {
      stamp.mockImplementation(async () => ({ size: 2 * MB, mtimeMs: Date.parse(AT) + 60_000 }))
      fake.chats.trip = [
        message(1, { id: 'b1', text: 'First take.', attachments: [{ name: 'clip.mp4', path: at('clip.mp4') }] }),
        message(3, { id: 'b3', text: 'New cut, same name.', attachments: [{ name: 'clip.mp4', path: at('clip.mp4') }] })
      ]
      await open()
      const later = article('b3')
      expect(later.querySelector('.bot-file-video')).toBeTruthy()
      expect(later.querySelector('[aria-label="Same file as above: clip.mp4"]')).toBeNull()
    })
  })
})
