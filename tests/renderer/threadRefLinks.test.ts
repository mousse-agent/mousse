// @vitest-environment jsdom
/**
 * Copy link and a click on a reference link in the window (`docs/plans/computer-ids.md`, slice 6): the copied link is
 * the service's `cmp_` reference, and a click opens what `resolve` says, or shows its sentence, never "not connected".
 * Old plain and `nod_` links open as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/renderer/services/navigationGuards', () => ({ confirmNavigation: vi.fn(async () => true) }))
vi.mock('../../src/renderer/components/ui/Toast', () => ({ showToast: vi.fn() }))

import { showToast } from '../../src/renderer/components/ui/Toast'
import { copyThreadReference } from '../../src/renderer/lib/threadReference'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { classifyLink, openLinkedThread } from '../../src/renderer/utils/chatLinks'
import type { Thread } from '../../src/shared/types'

const at = '2026-12-15T10:00:00.000Z'
const thread = (id: string): Thread => ({ id, name: `Thread ${id}`, createdAt: at, updatedAt: at, order: 0, startedAt: at })
const A = `cmp_${'a'.repeat(26)}`
const PAIRING = `nod_${'p'.repeat(26)}`

let request: ReturnType<typeof vi.fn>
let get: ReturnType<typeof vi.fn>
let written: string[]
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const initial = { threads: useAppStore.getState().threads, activeThreadId: useAppStore.getState().activeThreadId }

beforeEach(() => {
  written = []
  request = vi.fn()
  get = vi.fn(async () => null)
  const select = vi.fn(async (threadId: string) => useAppStore.getState().applyThreadView({ threadId, messages: [], agents: [], tasks: [] }))
  ;(window as unknown as { mousse: unknown }).mousse = { threads: { select, get }, platformRequest: { request }, platform: 'linux' }
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { written.push(text) } }, configurable: true })
  useAppStore.setState({ threads: [thread('t1'), thread('t2')], activeThreadId: 't1', sidebarMode: 'projects' })
  vi.mocked(showToast).mockClear()
})
afterEach(() => useAppStore.setState(initial))

describe('Copy link', () => {
  it('copies the reference the service writes for the thread', async () => {
    request.mockResolvedValue({ link: `mousse://thread/${A}:t1` })
    await copyThreadReference('t1')
    expect(request).toHaveBeenCalledWith('refs.threadLink', { thread: 't1' })
    expect(written).toEqual([`mousse://thread/${A}:t1`])
  })

  it('names a thread of another computer by the window’s id for it, and keeps the old link when the service can’t say', async () => {
    request.mockRejectedValue(new Error('older service'))
    await copyThreadReference('t9', PAIRING)
    expect(request).toHaveBeenCalledWith('refs.threadLink', { thread: `${PAIRING}:t9` })
    expect(written).toEqual([`mousse://thread/${PAIRING}:t9`])
  })
})

describe('a click on a reference link', () => {
  it('is a thread link', () => {
    expect(classifyLink(`mousse://thread/${A}:t2`)).toEqual({ kind: 'thread', threadId: `${A}:t2` })
  })

  it('opens the thread here when resolve says so', async () => {
    request.mockResolvedValue({ threadId: 't2' })
    openLinkedThread(`${A}:t2`)
    await flush()
    await flush()
    expect(request).toHaveBeenCalledWith('refs.openThread', { ref: `${A}:t2` })
    expect(useAppStore.getState().activeThreadId).toBe('t2')
  })

  it('shows resolve’s sentence and opens nothing when it fails', async () => {
    request.mockResolvedValue({ failed: { reason: 'unknown_computer', sentence: "This is on a computer this device isn't connected to." } })
    openLinkedThread(`${A}:t9`)
    await flush()
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: "This is on a computer this device isn't connected to." }))
    expect(useAppStore.getState().activeThreadId).toBe('t1')
  })

  it('reads a thread on another computer through its pairing, and says the owner’s not_found as resolve words it', async () => {
    request.mockResolvedValue({ threadId: `${PAIRING}:t9`, notFound: "Deleted, or Laptop doesn't share it with this device." })
    openLinkedThread(`${A}:t9`)
    await flush()
    await flush()
    expect(get).toHaveBeenCalledWith(`${PAIRING}:t9`)
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: "Deleted, or Laptop doesn't share it with this device." }))
  })

  it('leaves plain links as before: no resolve', async () => {
    openLinkedThread('t2')
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(useAppStore.getState().activeThreadId).toBe('t2')
  })
})

describe('a reference chip', () => {
  it('says resolve’s sentence when its thread here was deleted, not the window’s own "couldn’t find"', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { ThreadChip } = await import('../../src/renderer/components/ThreadChip')
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    useComputersStore.setState({ selfComputer: A as never, loaded: true })
    request.mockImplementation(async (method: string) => {
      if (method === 'refs.openThread') return { failed: { reason: 'deleted_here', sentence: 'This thread was deleted.' } }
      if (method === 'net.status') return { enabled: false, computer: A }
      throw new Error(`not here: ${method}`)
    })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => { root.render(createElement(ThreadChip, { threadId: `${A}:gone` })) })
      // The chip has loaded: the service says the thread is gone here.
      await act(async () => { await flush(); await flush() })
      expect(get).toHaveBeenCalledWith('gone')
      await act(async () => { host.querySelector('a')!.click(); await flush(); await flush() })
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'This thread was deleted.' }))
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Couldn') }))
    } finally {
      act(() => root.unmount())
      host.remove()
      useComputersStore.setState({ selfComputer: undefined, loaded: false })
    }
  })
})

describe('a reference in a bot’s reply', () => {
  it('is never qualified with the bot’s computer', async () => {
    const { chatThreadId } = await import('../../src/renderer/components/bots/BotFiles')
    expect(chatThreadId(`${A}:thread-1`, `${PAIRING}:bot-1`, true, false)).toBe(`${A}:thread-1`)
    // A plain id from that bot is still its computer's.
    expect(chatThreadId('thread-1', `${PAIRING}:bot-1`, true, false)).toBe(`${PAIRING}:thread-1`)
  })
})

describe('a reference chip to a computer not known yet', () => {
  it('finds its thread once that computer is paired', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { ThreadChip } = await import('../../src/renderer/components/ThreadChip')
    const { useComputersStore, NO_COMPUTERS } = await import('../../src/renderer/lib/computers')
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    let paired = false
    request.mockImplementation(async (method: string) => {
      if (method === 'refs.openThread') return paired ? { threadId: `${PAIRING}:t9` } : { failed: { reason: 'unknown_computer', sentence: 'x' } }
      if (method === 'net.status') return { enabled: false }
      throw new Error(`not here: ${method}`)
    })
    useComputersStore.setState({ ...NO_COMPUTERS, loaded: true })
    useAppStore.setState({ threads: [thread('t1'), { ...thread(`${PAIRING}:t9`), name: 'On the laptop', node: PAIRING }] })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => { root.render(createElement(ThreadChip, { threadId: `${A}:t9` })) })
      await act(async () => { await flush(); await flush() })
      expect(host.textContent).not.toContain('On the laptop')
      // The computer is paired: the window's computers change.
      paired = true
      await act(async () => { useComputersStore.setState({ listed: [{ node: PAIRING } as never] }); await flush(); await flush() })
      expect(host.textContent).toContain('On the laptop')
    } finally {
      act(() => root.unmount())
      host.remove()
      useComputersStore.setState(NO_COMPUTERS)
    }
  })
})
