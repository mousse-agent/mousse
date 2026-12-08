// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ATTACHMENT_LINES_ROOM, LONG_PASTE_BYTES } from '../../src/renderer/lib/longPaste'
import { MESSAGE_TOO_LONG, REMOTE_PASTE_TOO_LONG } from '../../src/renderer/lib/composerFilePaths'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer and its notices only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return {
    MousseAgentChatShell: (props: { composer: never; children?: never; turnActions?: unknown }) => {
      shell.turnActions = props.turnActions as typeof shell.turnActions
      return create(ComposerNoticeProvider, null, props.children, props.composer)
    }
  }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

/** What the chat hands its transcript: the actions a prompt's Edit calls. */
const shell = vi.hoisted(() => ({ turnActions: undefined as undefined | { editPrompt?: (promptId: string, turnId: string, text: string) => Promise<void> } }))

let root: Root
let host: HTMLElement
let orchestrator: Record<string, unknown>
let threads: Record<string, unknown>
/** What the thread's computer takes as files on a message (`computers.threadFiles`). */
let threadFilesSupport: { files: boolean; videos: boolean }

/** `window.mousse` for the chat: `orchestrator` and `threads` overrides answer; any other call stays pending. */
function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        if (key.startsWith('on')) return () => () => {}
        return () => pending()
      }
    })
  const sections: Record<string, unknown> = {
    orchestrator: section(orchestrator),
    threads: section(threads),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    platformRequest: section({
      request: (method: string) => method === 'computers.threadFiles' ? Promise.resolve(threadFilesSupport) : pending()
    })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function mount(): Promise<void> {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

const box = () => host.querySelector<HTMLTextAreaElement>('.composer-input')!

/** A paste in the composer whose clipboard holds `files` and, when given, `text`. Returns whether it was taken. */
async function paste(files: File[], text?: string): Promise<boolean> {
  const items = [
    ...files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    ...(text !== undefined ? [{ kind: 'string', type: 'text/plain', getAsFile: () => null }] : [])
  ]
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { items, files, types: [], getData: () => text ?? '' } })
  await act(async () => { box().dispatchEvent(event) })
  return event.defaultPrevented
}

async function type(text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), text)
    box().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function pressEnter(): Promise<void> {
  await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  await settle()
}

const chipNames = () => [...host.querySelectorAll('.composer-attachments [title]')].map((node) => node.textContent?.trim()).filter(Boolean)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() }))
  threadFilesSupport = { files: true, videos: true }
  orchestrator = {
    sendToThread: vi.fn(async () => ({ message: '', actions: [] })),
    isTurnActive: vi.fn(async () => false)
  }
  threads = {
    // A pasted file has no path of its own: the app writes it under the thread's temporary folder.
    attachmentPath: vi.fn(async (file: File, threadId: string | null) => `/tmp/mousse-attachments/${threadId}/1a2b3c4d-${file.name}`)
  }
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false,
    activeThreadId: 'thread-a', composerDrafts: {},
    threads: [{ id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0 }] as never,
    messages: [{ id: 'm-1', role: 'user', content: 'First message', timestamp: now }] as never
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

/** A log of `lines` lines, over the long-paste size, whose last line says where it ends. */
function longLog(lines: number): string {
  const width = Math.ceil(LONG_PASTE_BYTES / (lines - 1))
  return Array.from({ length: lines }, (_, i) => (i === lines - 1 ? 'END OF LOG: exit 137' : `line ${i} `.padEnd(width, 'x'))).join('\n')
}

async function pressKey(key: string, init: KeyboardEventInit = {}): Promise<boolean> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => { box().dispatchEvent(event) })
  return event.defaultPrevented
}

async function click(node: Element | null | undefined): Promise<void> {
  expect(node).toBeTruthy()
  await act(async () => { (node as HTMLElement).click() })
  await settle()
}

const insertButton = () => host.querySelector('.composer-attachments [aria-label="Insert as text"]')
const lastSent = () => (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as { content: string; files?: Array<{ name: string; data: string }> } | undefined

describe('a long text paste in the composer', () => {
  it('becomes a text file on the message, which the agent reads in full from its path', async () => {
    await mount()
    const log = longLog(1240)
    expect(await paste([], log)).toBe(true)
    expect(box().value).toBe('')
    expect(chipNames()).toContain('Pasted text, 1,240 lines')

    await type('why did it exit?')
    await pressEnter()

    const staged = (threads.attachmentPath as ReturnType<typeof vi.fn>).mock.calls[0] as [File, string]
    expect(staged[1]).toBe('thread-a')
    expect(staged[0].type).toBe('text/plain')
    expect(await staged[0].text()).toBe(log)
    expect(lastSent()?.content).toBe(`why did it exit?\n\n[Attached files: Pasted text, 1,240 lines (/tmp/mousse-attachments/thread-a/1a2b3c4d-${staged[0].name})]`)
  })

  it('leaves text just under the size in the box', async () => {
    await mount()
    expect(await paste([], 'x'.repeat(LONG_PASTE_BYTES - 1))).toBe(false)
    expect(chipNames()).toEqual([])
  })

  it('goes into the box as text from the chip, and the file is not sent', async () => {
    await mount()
    const log = longLog(400)
    await type('before ')
    await paste([], log)
    await click(insertButton())
    expect(chipNames()).toEqual([])
    expect(box().value).toBe(`before ${log}`)
  })

  it('opens from its chip to show the text, with Insert as text there too', async () => {
    await mount()
    const log = longLog(50)
    await paste([], log)
    await click(host.querySelector('.composer-attachments [aria-label="Open Pasted text, 50 lines"]'))
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('END OF LOG: exit 137')
    await click([...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Insert as text'))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(box().value).toBe(log)
  })

  it('is taken back by Undo right after the paste, and not once something was typed', async () => {
    await mount()
    await paste([], longLog(100))
    expect(await pressKey('z', { ctrlKey: true })).toBe(true)
    expect(chipNames()).toEqual([])
    expect(box().value).toBe('')

    await type('keep this')
    await paste([], longLog(100))
    await type('keep this and more')
    expect(await pressKey('z', { metaKey: true })).toBe(false)
    expect(chipNames()).toContain('Pasted text, 100 lines')
  })

  it('becomes a file when the box already holds nearly all a message can carry, and the message still sends', async () => {
    await mount()
    await type('y'.repeat(512 * 1024 - ATTACHMENT_LINES_ROOM - 1000))
    expect(await paste([], 'short enough to fit')).toBe(false)
    expect(await paste([], 'z'.repeat(1001))).toBe(true)
    expect(chipNames()).toContain('Pasted text, 1 line')
    await pressEnter()
    expect(lastSent()?.content.length).toBeLessThanOrEqual(512 * 1024)
  })

  it('says a message is too long to send instead of sending it', async () => {
    await mount()
    await type('y'.repeat(512 * 1024 + 1))
    await pressEnter()
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(host.textContent).toContain(MESSAGE_TOO_LONG)
  })

  it('stays with its thread while another thread is open', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const now = new Date().toISOString()
    useAppStore.setState({ threads: [
      { id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0 },
      { id: 'thread-b', name: 'B', createdAt: now, updatedAt: now, startedAt: now, order: 1 }
    ] as never })
    await mount()
    await paste([], longLog(80))
    await act(async () => { useAppStore.setState({ activeThreadId: 'thread-b' }) })
    await settle()
    expect(chipNames()).toEqual([])
    await act(async () => { useAppStore.setState({ activeThreadId: 'thread-a' }) })
    await settle()
    expect(chipNames()).toContain('Pasted text, 80 lines')
  })
})

describe('files to a thread whose agent runs on another computer', () => {
  /** The chat's thread runs on another computer. */
  async function onAnotherComputer(): Promise<void> {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const now = new Date().toISOString()
    useAppStore.setState({ threads: [{ id: 'thread-a', name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0, node: 'node-mac' }] as never })
    await mount()
  }
  const base64 = (text: string) => Buffer.from(text).toString('base64')
  const notice = () => host.textContent ?? ''

  it('sends a long paste as a text file with the message, named in the message shown until that computer saves it', async () => {
    await onAnotherComputer()
    const log = longLog(300)
    await paste([], log)
    await type('read this')
    await pressEnter()
    expect(threads.attachmentPath).not.toHaveBeenCalled()
    const sent = lastSent()!
    // The text goes without the file: that computer names it by its own path.
    expect(sent.content).toBe('read this')
    expect(sent.files).toHaveLength(1)
    expect(sent.files![0]!.name).toMatch(/^pasted-text-\d+\.txt$/)
    expect(sent.files![0]!.data).toBe(base64(log))
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const shown = useAppStore.getState().messages.find((message) => message.id.startsWith('optimistic:'))
    expect(shown?.content).toBe(`read this\n\n[Attached files: ${sent.files![0]!.name}]`)
  })

  it('sends an attached document with the message, and refuses a type that computer does not take', async () => {
    await onAnotherComputer()
    await paste([new File(['%PDF-1.7 report'], 'report.pdf', { type: 'application/pdf' })])
    await paste([new File(['MZ'], 'setup.exe', { type: 'application/octet-stream' })])
    expect(notice()).toContain("setup.exe wasn't attached: a thread on another computer doesn't take this type of file.")
    expect(chipNames()).toEqual(['report.pdf'])
    await type('the report')
    await pressEnter()
    expect(lastSent()).toMatchObject({ content: 'the report', files: [{ name: 'report.pdf', data: base64('%PDF-1.7 report') }] })
  })

  it('refuses files past what one message carries there when they are attached, so nothing is uploaded to be refused', async () => {
    await onAnotherComputer()
    const big = Object.defineProperty(new File(['x'], 'capture.mp4', { type: 'video/mp4' }), 'size', { value: 19 * 1024 * 1024 })
    await paste([big])
    expect(notice()).toContain("capture.mp4 wasn't attached: a message to another computer takes at most 18 MB of files.")
    const notes = Array.from({ length: 11 }, (_, index) => new File(['# notes'], `notes-${index}.md`, { type: 'text/markdown' }))
    await paste(notes)
    expect(notice()).toContain("notes-10.md wasn't attached: a message to another computer takes at most 10 files.")
    expect(chipNames()).toHaveLength(10)
  })

  it('writes a long paste into the message as text for a computer whose Mousse takes no files', async () => {
    threadFilesSupport = { files: false, videos: false }
    await onAnotherComputer()
    const log = longLog(300) + '\n```js\nconst a = 1\n```'
    await paste([], log)
    await type('read this')
    await pressEnter()
    expect(threads.attachmentPath).not.toHaveBeenCalled()
    // The log holds a three-backtick fence, so the block uses four.
    const fence = '`'.repeat(4)
    expect(lastSent()?.content).toBe(`read this\n\nPasted text, 303 lines:\n${fence}\n${log}\n${fence}`)
    expect(lastSent()?.files).toBeUndefined()
  })

  it('refuses any other file to that computer before anything is set up or sent, keeping the message', async () => {
    threadFilesSupport = { files: false, videos: false }
    await onAnotherComputer()
    await paste([new File(['%PDF-1.7 report'], 'report.pdf', { type: 'application/pdf' })])
    await type('the report')
    await pressEnter()
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(notice()).toContain('to send it files.')
    expect(chipNames()).toEqual(['report.pdf'])
    expect(box().value).toBe('the report')
  })

  it('refuses a video to a computer that takes documents but not videos', async () => {
    threadFilesSupport = { files: true, videos: false }
    await onAnotherComputer()
    await paste([new File(['....ftypisom'], 'screen.mp4', { type: 'video/mp4' })])
    await type('the bug')
    await pressEnter()
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(notice()).toContain('to send it files.')
  })

  it('says a pasted text written into the message is too long for that computer', async () => {
    threadFilesSupport = { files: false, videos: false }
    await onAnotherComputer()
    await paste([], 'x'.repeat(600 * 1024))
    await type('read this')
    await pressEnter()
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(notice()).toContain(REMOTE_PASTE_TOO_LONG)
  })
})

describe('editing a sent message', () => {
  it('sends the edited text with the files the message carried, a long paste among them', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const now = new Date().toISOString()
    const marker = '[Attached files: Pasted text, 1,240 lines (/tmp/mousse-attachments/thread-a/1a2b3c4d-pasted-text-1.txt)]'
    useAppStore.setState({ messages: [{ id: 'm-1', role: 'user', content: `why did it exit?\n\n${marker}`, timestamp: now }] as never })
    const fork = vi.fn(async () => ({ branch: { id: 'branch-2' } }))
    await mount()
    const mousse = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    mousse.actions.list = async () => ({
      journalGeneration: 1, activeBranchId: 'main',
      actions: [{ id: 'act-1', turnId: 'turn-1', conversationBranchId: 'main', scope: 'files', state: 'done', nativeContextStartBoundary: { safeBoundaryProof: true, fidelity: 'exact' } }]
    })
    mousse.actions.fork = fork
    await act(async () => { await shell.turnActions!.editPrompt!('m-1', 'turn-1', 'why did it exit with 137?') })
    expect(fork).toHaveBeenCalled()
    expect(lastSent()?.content).toBe(`why did it exit with 137?\n\n${marker}`)
  })

  it('does not take a marker quoted inside pasted text for an attached file', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const now = new Date().toISOString()
    // A long paste sent to a thread on another computer: its text, which quotes a marker, is in a fence.
    const quoted = '[Attached files: report.txt (/remote/report.txt)]'
    useAppStore.setState({ messages: [{ id: 'm-1', role: 'user', content: ['look', '', 'Pasted text, 3 lines:', '```', 'before', quoted, 'after', '```'].join('\n'), timestamp: now }] as never })
    await mount()
    const mousse = (window as unknown as { mousse: Record<string, Record<string, unknown>> }).mousse
    mousse.actions.list = async () => ({
      journalGeneration: 1, activeBranchId: 'main',
      actions: [{ id: 'act-1', turnId: 'turn-1', conversationBranchId: 'main', scope: 'files', state: 'done', nativeContextStartBoundary: { safeBoundaryProof: true, fidelity: 'exact' } }]
    })
    mousse.actions.fork = vi.fn(async () => ({ branch: { id: 'branch-2' } }))
    await act(async () => { await shell.turnActions!.editPrompt!('m-1', 'turn-1', 'look again') })
    expect(lastSent()?.content).toBe('look again')
  })
})
