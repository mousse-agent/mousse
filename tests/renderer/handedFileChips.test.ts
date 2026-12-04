// @vitest-environment jsdom
/**
 * Files a model handed the person show as chips under its reply in the thread's transcript, and a click opens the file
 * in that thread's Files panel (docs/plans/handed-files.md).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../../src/renderer/chat/components/agent-elements/message-list'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import type { ChatMessage } from '../../src/shared/types'
import type { HandedFile } from '../../src/shared/handedFiles'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let opened: unknown[]
const listen = (event: Event) => opened.push((event as CustomEvent).detail)

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  opened = []
  window.addEventListener('mousse:open-file', listen)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.removeEventListener('mousse:open-file', listen)
  vi.unstubAllGlobals()
})

const file = (name: string, path: string): HandedFile => ({ id: `hf_${name}`, name, path, size: 2048, modifiedAt: '2026-12-04T10:00:00.000Z', type: 'pdf' })
const ask: ChatMessage = { id: 'u', role: 'user', content: 'Make the report', timestamp: '2026-12-04T10:00:00.000Z' }
const show = (reply: Partial<ChatMessage>) => act(() => root.render(
  createElement(MessageList, { messages: mousseToUIMessages([ask, { id: 'r', role: 'assistant', content: 'Here it is.', timestamp: '2026-12-04T10:00:01.000Z', ...reply }]), status: 'ready', threadId: 'thread-1' })))
const chips = () => [...host.querySelectorAll('[role="list"][aria-label^="Attached file"] [role="listitem"]')]

describe('handed files under a reply', () => {
  it('shows each file as a chip that opens it in the thread\'s Files panel', () => {
    show({ handedFiles: [file('report.pdf', 'C:\\work\\report.pdf'), file('data.csv', '/home/me/data.csv')] })
    expect(host.textContent).toContain('Here it is.')
    expect(chips().map((chip) => chip.textContent)).toEqual([expect.stringContaining('report.pdf'), expect.stringContaining('data.csv')])
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open report.pdf"]')!.click())
    expect(opened).toEqual([{ path: 'C:\\work\\report.pdf', threadId: 'thread-1' }])
  })

  it('shows the files of a reply with no words', () => {
    show({ content: '', handedFiles: [file('report.pdf', 'C:\\work\\report.pdf')] })
    expect(chips()).toHaveLength(1)
  })

  it('shows the files beside the applets of a reply', () => {
    show({
      presentationParts: [{ type: 'text', text: 'Chart and file.' }],
      handedFiles: [file('report.pdf', 'C:\\work\\report.pdf')]
    })
    expect(host.textContent).toContain('Chart and file.')
    expect(chips()).toHaveLength(1)
  })

  it('shows nothing for a reply without handed files', () => {
    show({})
    expect(chips()).toHaveLength(0)
  })
})

describe('the file menu of a handed file', () => {
  const openButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Open report.pdf"]')!
  const menu = () => document.querySelector('[role="menu"][aria-label="File actions"]')
  const escape = () => act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })

  it('opens on a right-click anywhere on the chip, and gives focus back to the chip when it closes', () => {
    show({ handedFiles: [file('report.pdf', 'C:\work\report.pdf')] })
    act(() => { openButton().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })) })
    expect(menu()?.textContent).toContain('Copy path')
    escape()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(openButton())
  })

  it('opens from the keyboard on the focused chip', () => {
    show({ handedFiles: [file('report.pdf', 'C:\work\report.pdf')] })
    act(() => openButton().focus())
    act(() => { openButton().dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true, cancelable: true })) })
    expect(menu()).not.toBeNull()
    escape()
    expect(document.activeElement).toBe(openButton())
  })
})
