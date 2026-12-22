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

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const openFileInPanel = vi.fn()
vi.mock('../../src/renderer/utils/chatLinks', async (load) => ({ ...(await load<object>()), openFileInPanel }))

const { UserMessage } = await import('../../src/renderer/chat/components/agent-elements/user-message')
const { HandedFileChips } = await import('../../src/renderer/components/handedFiles/HandedFileChips')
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
