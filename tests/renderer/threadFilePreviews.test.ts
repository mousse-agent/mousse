// @vitest-environment jsdom
/**
 * Files sent with a thread's message show as tiles in one scrolling row, all one size (message-file-tile.tsx): a PDF of
 * this computer shows its first page, a sound a Play button, any other file its icon, each with its size. A file of
 * another computer's thread shows its icon and name only: it is not on this computer to read.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const openFileInPanel = vi.fn()
vi.mock('../../src/renderer/utils/chatLinks', async (load) => ({ ...(await load<object>()), openFileInPanel }))

const { UserMessage } = await import('../../src/renderer/chat/components/agent-elements/user-message')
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

it('shows sent files as tiles of one size in one row, each with its size, a PDF opening in Files', async () => {
  await show(messageWith(file('ECC-report.pdf', `${DIR}/ECC-report.pdf`), file('memo.mp3', `${DIR}/memo.mp3`), file('notes.docx', `${DIR}/notes.docx`)))
  const row = host.querySelector('[role="region"][aria-label="Attached files"]')
  const tiles = [...row!.querySelectorAll<HTMLElement>('.chat-file-tile')]
  expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual(['Open ECC-report.pdf', 'Play memo.mp3', 'Open notes.docx'])
  expect(tiles.map((tile) => tile.querySelector('.chat-file-details')?.textContent)).toEqual(['2.0 MB', '4.0 KB', '4.0 KB'])
  act(() => tiles[0]!.click())
  expect(openFileInPanel).toHaveBeenCalledWith({ path: `${DIR}/ECC-report.pdf`, threadId: 't1' })
})

it('keeps the files of another computer’s thread as plain tiles, without reading them here', async () => {
  // One in that thread's attachment folder, and one sent from its project folder, at a path this computer may also have.
  await show(messageWith(file('far.pdf', `${DIR.replace('t1', 'remote1')}/far.pdf`), file('report.pdf', '/home/me/project/report.pdf'), file('notes.docx', '/home/me/project/notes.docx')), `nod_${'0'.repeat(26)}:remote1`)
  const tiles = [...host.querySelectorAll<HTMLElement>('.chat-file-tile')]
  expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual(['Open far.pdf', 'Open report.pdf', 'Open notes.docx'])
  expect(host.querySelector('.chat-file-details')).toBeNull()
  expect(stamp).not.toHaveBeenCalled()
})
