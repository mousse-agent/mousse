// @vitest-environment jsdom
/**
 * Files sent with a thread's message show in place as a bot chat shows them (user-message.tsx, SentFilePreview): a PDF
 * of this computer is a card with its first page, a sound has a Play button, and any other file is a chip that shows
 * its size. A file in another computer's thread stays a plain chip: it is not on this computer to read.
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

it('shows a sent PDF as a card with its size that opens it in Files', async () => {
  await show(messageWith(file('ECC-report.pdf', `${DIR}/ECC-report.pdf`)))
  const card = host.querySelector<HTMLButtonElement>('.bot-file-pdf-open')
  expect(card?.getAttribute('aria-label')).toBe('Open ECC-report.pdf')
  expect(host.querySelector('.bot-file-pdf-details')?.textContent).toBe('PDF · 2.0 MB')
  act(() => card!.click())
  expect(openFileInPanel).toHaveBeenCalledWith({ path: `${DIR}/ECC-report.pdf`, threadId: 't1' })
})

it('gives a sent sound a Play button and any other file a chip with its size', async () => {
  await show(messageWith(file('memo.mp3', `${DIR}/memo.mp3`), file('notes.docx', `${DIR}/notes.docx`)))
  expect(host.querySelector('[aria-label="Play memo.mp3"]')).not.toBeNull()
  expect(host.querySelector('[aria-label="Open notes.docx"]')).not.toBeNull()
  expect(host.textContent).toContain('4.0 KB')
})

it('keeps the files of another computer’s thread as chips, without reading them here', async () => {
  // One in that thread's attachment folder, and one sent from its project folder, at a path this computer may also have.
  await show(messageWith(file('far.pdf', `${DIR.replace('t1', 'remote1')}/far.pdf`), file('report.pdf', '/home/me/project/report.pdf'), file('notes.docx', '/home/me/project/notes.docx')), `nod_${'0'.repeat(26)}:remote1`)
  expect(host.querySelector('.bot-file-pdf-open')).toBeNull()
  expect(host.querySelector('[aria-label="Open far.pdf"]')).not.toBeNull()
  expect(host.querySelector('[aria-label="Open report.pdf"]')).not.toBeNull()
  expect(stamp).not.toHaveBeenCalled()
})
