// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubImageWorker, wholePng } from './imageWorkerStub'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is not part of this check: the shell shows the composer and its notices only.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return { MousseAgentChatShell: ({ composer, children }: { composer: never; children?: never }) => create(ComposerNoticeProvider, null, children, composer) }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

let root: Root
let host: HTMLElement
let orchestrator: Record<string, unknown>
let threads: Record<string, unknown>
/** A file's own path on this computer: '' for a pasted one. */
let ownPath: (file: File) => string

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
    // A pasted file has no path of its own.
    fileDrag: section({ pathOf: (file: File) => ownPath(file) }),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    // The clipboard holds only what the paste hands over.
    clipboard: section({ originalImage: () => Promise.resolve(null) })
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

/** A whole PNG of `width` × `height`, which the composer checks before sending it as it is. */
function png(name: string, width = 32, height = 32): File {
  return new File([wholePng(width, height)], name, { type: 'image/png' })
}

const chipNames = () => [...host.querySelectorAll('.composer-attachments [title]')].map((node) => node.textContent?.trim()).filter(Boolean)

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  stubImageWorker()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:preview'), revokeObjectURL: vi.fn() }))
  orchestrator = {
    sendToThread: vi.fn(async () => ({ message: '', actions: [] })),
    isTurnActive: vi.fn(async () => false)
  }
  ownPath = () => ''
  threads = {
    // A pasted file has no path of its own: the app writes it to the temporary folder, then keeps a copy with the thread.
    attachmentPath: vi.fn(async (file: File) => `/tmp/mousse-pasted/1/${file.name}`),
    keepAttachment: vi.fn(async (threadId: string, path: string) => `/kept/${threadId}/${path.split('/').pop()}`)
  }
  const now = new Date().toISOString()
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false,
    activeThreadId: 'thread-a',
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

describe('a video or other file pasted in the composer', () => {
  it('becomes a chip, and the model gets its path in the message', async () => {
    await mount()
    const clip = new File([new Uint8Array([0, 0, 0, 24])], 'clip.mp4', { type: 'video/mp4' })
    expect(await paste([clip])).toBe(true)
    expect(chipNames()).toContain('clip.mp4')

    await type('what happens at 0:03?')
    await pressEnter()

    const [threadId, request] = (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0]! as [string, { content: string; images?: unknown[] }]
    expect(threadId).toBe('thread-a')
    expect(request.content).toBe('what happens at 0:03?\n\n[Attached files: clip.mp4 (/kept/thread-a/clip.mp4)]')
    expect(request.images ?? []).toEqual([])
  })

  it('keeps the file and says why when it cannot be staged', async () => {
    threads.attachmentPath = vi.fn(async () => { throw new Error("Error invoking remote method 'attachments:stage': Error: clip.mp4 is larger than 200 MB. Drop or attach the file instead of pasting it.") })
    await mount()
    await paste([new File([new Uint8Array([1])], 'clip.mp4', { type: 'video/mp4' })])
    await type('look')
    await pressEnter()
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(host.textContent).toContain('clip.mp4 is larger than 200 MB.')
    expect(chipNames()).toContain('clip.mp4')
  })
})

describe('a screenshot pasted in the composer', () => {
  /** What each attached image is called on its tile, in order. */
  const imageNames = () => [...host.querySelectorAll<HTMLElement>('.composer-attachments [data-attachment-id]')].map((tile) => tile.title.split(': ')[0])
  // A clipboard names every screenshot `image.png`.
  const screenshot = () => png('image.png')

  it('is named by its place among the message images, and the agent gets each one under its own name and file', async () => {
    await mount()
    await paste([screenshot()])
    await paste([screenshot()])
    await settle()
    expect(imageNames()).toEqual(['image-1.png', 'image-2.png'])

    await type('compare these')
    await pressEnter()
    const [, request] = (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0]! as [string, { content: string; images?: Array<{ name: string }> }]
    expect(request.images?.map((image) => image.name)).toEqual(['image-1.png', 'image-2.png'])
    expect(request.content).toContain('image-1.png (/kept/thread-a/image-1.png)')
    expect(request.content).toContain('image-2.png (/kept/thread-a/image-2.png)')
  })
})

describe('an image attached in the composer', () => {
  it('that cannot be read here says it goes as a file, and is sent as its path', async () => {
    await mount()
    const heic = new File([new Uint8Array([1, 2, 3])], 'photo.heic', { type: 'image/heic' })
    await paste([heic])
    await settle()
    expect(host.querySelector('.composer-attachment-status')?.textContent).toBe('Sent as file')
    // It can't be read here, so its chip is a file chip, not a broken thumbnail.
    expect(host.querySelector('.composer-attachments img')).toBeNull()
    await type('and this?')
    await pressEnter()
    const [, request] = (orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0]! as [string, { content: string; images?: unknown[] }]
    expect(request.content).toContain('photo.heic (/kept/thread-a/photo.heic)')
    expect(request.images ?? []).toEqual([])
  })
})

describe('a file whose place on this computer is gone when the message is sent', () => {
  const missing = () => Object.assign(new Error('It is no longer on this computer.'), { code: 'file_not_found' })
  const contentSent = () => ((orchestrator.sendToThread as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as { content: string } | undefined)?.content

  it('a pasted one is written again, as the composer still has it', async () => {
    let writes = 0
    threads.attachmentPath = vi.fn(async (file: File) => `/tmp/mousse-pasted/${writes += 1}/${file.name}`)
    threads.keepAttachment = vi.fn(async (_threadId: string, path: string) => {
      if (path.includes('/1/')) throw missing()
      return '/kept/thread-a/notes.txt'
    })
    await mount()
    await paste([new File(['notes'], 'notes.txt', { type: 'text/plain' })])
    await type('read this')
    await pressEnter()
    expect(contentSent()).toBe('read this\n\n[Attached files: notes.txt (/kept/thread-a/notes.txt)]')
  })

  it('a picked one keeps the message here and says so; a picked image goes, as the message has it', async () => {
    ownPath = (file) => `/Downloads/${file.name}`
    threads.attachmentPath = vi.fn(async (file: File) => ownPath(file))
    threads.keepAttachment = vi.fn(async () => { throw missing() })
    await mount()
    await paste([new File(['%PDF'], 'report.pdf', { type: 'application/pdf' })])
    await type('read this')
    await pressEnter()
    expect(orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(host.textContent).toContain('It is no longer on this computer.')
    expect(chipNames()).toContain('report.pdf')

    await act(async () => { host.querySelector<HTMLButtonElement>('.composer-attachments button[aria-label^="Remove"]')!.click() })
    await paste([png('shot.png')])
    await settle()
    await pressEnter()
    expect(contentSent()).toContain('read this')
  })
})
