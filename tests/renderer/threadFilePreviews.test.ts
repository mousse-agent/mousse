// @vitest-environment jsdom
/**
 * Files sent with a thread's message show as tiles in one scrolling row, all one size (message-file-tile.tsx): a PDF of
 * this computer shows its first page, a sound a Play button, any other file its icon, each with its size. A file of
 * another computer's thread shows its icon and name only: it is not on this computer to read.
 *
 * Files an agent attached to its reply show as the same tiles (HandedFileChips.tsx), with the same rule.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { MAX_STAGED_FILE_BYTES } from '../../src/shared/attachedFilesMarker'
import type { HandedFileNow } from '../../src/shared/handedFiles'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const openFileInPanel = vi.fn()
vi.mock('../../src/renderer/utils/chatLinks', async (load) => ({ ...(await load<object>()), openFileInPanel }))

const { UserMessage } = await import('../../src/renderer/chat/components/agent-elements/user-message')
const { HandedFileChips, forgetHandedFileStates, handedPictureUrl } = await import('../../src/renderer/components/handedFiles/HandedFileChips')
const { announceHandedFileRead } = await import('../../src/renderer/components/handedFiles/handedFileReads')
const { resetBotFileImages } = await import('../../src/renderer/components/bots/fileImageCache')
const { collectThreadImages } = await import('../../src/renderer/chat/components/agent-elements/image-sources')
const { TranscriptThread } = await import('../../src/renderer/chat/components/agent-elements/thread-images')

const DIR = '/home/me/.mousse/mousse-attachments/t1'
const stamp = vi.fn(async (path: string) => ({ size: path.endsWith('.pdf') ? 2 * 1024 * 1024 : 4096, mtimeMs: 1 }))
let root: Root
let host: HTMLElement

beforeEach(() => {
  stamp.mockClear()
  openFileInPanel.mockClear()
  ;(window as unknown as { mousse: unknown }).mousse = {
    localFiles: { stamp },
    fs: { readAsset: vi.fn(async () => { throw new Error('not drawn in tests') }) }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  forgetHandedFileStates()
  resetBotFileImages()
  vi.unstubAllGlobals()
})

const file = (name: string, path: string) => ({ type: 'file', filename: name, path })
const messageWith = (...parts: unknown[]) => ({ id: 'u1', role: 'user', parts }) as unknown as UIMessage

async function show(message: UIMessage, threadId = 't1') {
  await act(async () => root.render(createElement(TranscriptThread.Provider, { value: threadId }, createElement(UserMessage, { message }))))
  await act(async () => { await Promise.resolve() })
}

it('keeps the files of another computer’s thread as plain tiles, without reading them here', async () => {
  // One in that thread's attachment folder, and one sent from its project folder, at a path this computer may also have.
  await show(messageWith(file('far.pdf', `${DIR.replace('t1', 'remote1')}/far.pdf`), file('report.pdf', '/home/me/project/report.pdf'), file('notes.docx', '/home/me/project/notes.docx')), `nod_${'0'.repeat(26)}:remote1`)
  const tiles = [...host.querySelectorAll<HTMLElement>('.chat-file-tile')]
  expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual(['Open far.pdf', 'Open report.pdf', 'Open notes.docx'])
  expect(host.querySelector('.chat-file-details')).toBeNull()
  expect(stamp).not.toHaveBeenCalled()
})

it('never reads a file another computer’s reply attached by its path, and opens it by the reply and the file’s id', async () => {
  const REMOTE = `nod_${'0'.repeat(26)}:remote1`
  const read = vi.fn(async () => { throw new Error('read here') })
  ;(window as unknown as { mousse: unknown }).mousse = {
    localFiles: { stamp },
    fs: { openMediaUrl: read, readAsset: read, assetStamp: read },
    threads: { handedFileStates: async () => ({ files: [] }) }
  }
  const handed = (id: string, name: string, type: string) => ({ id, name, path: `/home/me/${name}`, size: 9, modifiedAt: '2026-12-22T00:00:00Z', type })
  const files = [handed('hf_1', 'clip.mp4', 'other'), handed('hf_2', 'shot.png', 'image'), handed('hf_3', 'report.pdf', 'pdf')]
  await act(async () => root.render(createElement(TranscriptThread.Provider, { value: REMOTE }, createElement(HandedFileChips, { files, messageId: 'reply-1' }))))
  const tiles = [...host.querySelectorAll<HTMLButtonElement>('.chat-file-tile')]
  expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual(['Open clip.mp4', 'Open shot.png', 'Open report.pdf'])
  // The same path may name another file on this computer.
  expect(stamp).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  await act(async () => tiles[0]!.click())
  expect(openFileInPanel).toHaveBeenCalledWith(expect.objectContaining({ handed: expect.objectContaining({ threadId: REMOTE, messageId: 'reply-1', fileId: 'hf_1' }) }))
})

const handedPicture = (id: string, name: string) => ({ id, name, path: `/home/me/${name}`, size: 9, modifiedAt: '2026-12-22T00:00:00Z', type: 'image' as const })

/** Shows a reply of this computer's thread with `files`; its pictures can be read, and `states` says what each file is. */
function localReply(states: () => Promise<{ files: HandedFileNow[] }>) {
  let made = 0
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => `blob:picture-${++made}`, revokeObjectURL: () => undefined }))
  const readAsset = vi.fn(async (_path: string) => ({ mimeType: 'image/png', data: [1], size: 9, mtimeMs: 1 }))
  ;(window as unknown as { mousse: unknown }).mousse = {
    localFiles: { stamp },
    fs: { readAsset, assetStamp: async () => { throw new Error('gone') } },
    threads: { handedFileStates: states }
  }
  const render = (files: unknown[]) => act(async () => root.render(createElement(TranscriptThread.Provider, { value: 't1' }, createElement(HandedFileChips, { files, messageId: 'reply-1' }))))
  return { readAsset, render }
}

it('reads an attached picture only once its file is known to still be the one attached', async () => {
  let answer: (read: { files: HandedFileNow[] }) => void = () => undefined
  const { readAsset, render } = localReply(() => new Promise((resolve) => { answer = resolve }))
  await render([handedPicture('hf_a', 'here.png'), handedPicture('hf_b', 'elsewhere.png')])
  expect(host.querySelectorAll('.chat-file-tile')).toHaveLength(2)
  expect(readAsset).not.toHaveBeenCalled()
  // The second one's path leads to another file now.
  await act(async () => answer({ files: [{ id: 'hf_a', state: 'ready', path: '/home/me/here.png' }, { id: 'hf_b', state: 'gone' }] }))
  await vi.waitFor(() => expect(host.querySelectorAll('.chat-file-tile img')).toHaveLength(1))
  expect(readAsset).toHaveBeenCalledTimes(1)
  expect(readAsset.mock.calls[0]![0]).toContain('here.png')
})

it('shows the preview of a file attached later to the same reply', async () => {
  const first = handedPicture('hf_a', 'one.png')
  const second = handedPicture('hf_b', 'two.png')
  let there = [first]
  const { render } = localReply(async () => ({ files: there.map(({ id, path }) => ({ id, state: 'ready' as const, path })) }))
  await render([first])
  await vi.waitFor(() => expect(host.querySelectorAll('.chat-file-tile img')).toHaveLength(1))
  there = [first, second]
  await render([first, second])
  await vi.waitFor(() => expect(host.querySelectorAll('.chat-file-tile img')).toHaveLength(2))
})

it('leaves a picture whose file is gone out of the thread’s previous and next pictures', async () => {
  const picture = handedPicture('hf_a', 'shot.png')
  const reply = { id: 'reply-1', role: 'assistant', parts: [{ type: 'data-handed-files', id: 'reply-1', data: [picture] }] } as unknown as UIMessage
  const gallery = () => collectThreadImages([reply], undefined, handedPictureUrl).map((image) => image.filename)
  let now: HandedFileNow = { id: 'hf_a', state: 'ready', path: picture.path }
  const { render } = localReply(async () => ({ files: [now] }))
  await render([picture])
  await vi.waitFor(() => expect(gallery()).toEqual(['shot.png']))
  now = { id: 'hf_a', state: 'gone' }
  // The reply shown again later, once its states are no longer fresh. The picture read before is still kept.
  act(() => root.unmount())
  forgetHandedFileStates()
  root = createRoot(host)
  await render([picture])
  await vi.waitFor(() => expect(host.textContent).toContain('No longer there'))
  expect(gallery()).toEqual([])
})

// Which file opens is asked at the click: the tile may have been drawn before the file changed or went.
it('opens an attached file where it is while it is as it was attached, else the copy kept with the thread', async () => {
  const file = { ...handedPicture('hf_a', 'report.md'), type: 'text' as const }
  const copy = '/home/me/.mousse/threads/t1/shown-files/0123abcd/report.md'
  let path = file.path
  const { render } = localReply(async () => ({ files: [{ id: 'hf_a', state: 'ready', path }] }))
  await render([file])
  const click = async () => {
    openFileInPanel.mockClear()
    await act(async () => host.querySelector<HTMLButtonElement>('.chat-file-tile')!.click())
    await vi.waitFor(() => expect(openFileInPanel).toHaveBeenCalledTimes(1))
    return openFileInPanel.mock.calls[0]![0].path
  }
  expect(await click()).toBe(file.path)
  path = copy
  expect(await click()).toBe(copy)
  // No words for it: the tile reads as it did.
  expect(host.querySelector('.composer-attachment-status')).toBeNull()
})

it('says why only of a file that was too large to keep, once it is gone', async () => {
  const small = { ...handedPicture('hf_a', 'small.bin'), type: 'other' as const }
  const large = { ...handedPicture('hf_b', 'large.bin'), type: 'other' as const, size: MAX_STAGED_FILE_BYTES + 1 }
  const { render } = localReply(async () => ({ files: [{ id: 'hf_a', state: 'gone' }, { id: 'hf_b', state: 'gone' }] }))
  await render([small, large])
  await vi.waitFor(() => expect(host.querySelectorAll('.composer-attachment-status')).toHaveLength(2))
  const said = [...host.querySelectorAll<HTMLElement>('.composer-attachment-status')].map((mark) => [mark.textContent, mark.title.includes('It was too large to keep.')])
  expect(said).toEqual([['No longer there', false], ['No longer there', true]])
})

it('says a file was removed to free space on its tile, a person’s and an agent’s, and at a click opens nothing', async () => {
  const kept = '/home/me/.mousse/threads/t1/sent-files/mousse-attachments/t1'
  const { render } = localReply(async () => ({ files: [{ id: 'hf_a', state: 'gone', removed: true }] }))
  let gone = false
  const removed = vi.fn(async (path: string) => gone && !path.endsWith('here.txt'))
  Object.assign((window as unknown as { mousse: { localFiles: object } }).mousse.localFiles, { removed })
  const marks = () => [...host.querySelectorAll<HTMLElement>('.composer-attachment-status')].map((mark) => [mark.textContent, mark.title])
  await show(messageWith(file('plan.pdf', `${kept}/0a1b2c3d-plan.pdf`), file('clip.mp4', `${kept}/0a1b2c3d-clip.mp4`), file('here.txt', `${kept}/0a1b2c3d-here.txt`), file('mine.txt', '/home/me/project/mine.txt')))
  expect(removed).toHaveBeenCalledTimes(3)
  expect(marks()).toEqual([])
  // The thread is open behind Settings while they are removed there.
  gone = true
  removed.mockClear()
  await act(async () => announceHandedFileRead())
  await vi.waitFor(() => expect(marks()).toEqual([['Removed to free space', 'clip.mp4 was removed to free space.'], ['Removed to free space', 'plan.pdf was removed to free space.']]))
  // Only the files kept with the thread are asked about.
  expect(removed.mock.calls.map(([path]) => path.split('/').pop()).sort()).toEqual(['0a1b2c3d-clip.mp4', '0a1b2c3d-here.txt', '0a1b2c3d-plan.pdf'])
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Open plan.pdf"]')!.click())
  expect(openFileInPanel).not.toHaveBeenCalled()
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Open here.txt"]')!.click())
  expect(openFileInPanel).toHaveBeenCalledTimes(1)
  await render([{ ...handedPicture('hf_a', 'report.md'), type: 'text' as const }])
  await vi.waitFor(() => expect(marks()).toEqual([['Removed to free space', 'report.md was removed to free space.']]))
})
