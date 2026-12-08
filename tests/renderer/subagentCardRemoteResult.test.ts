// @vitest-environment jsdom
/**
 * A finished subagent card quotes its subagent's last reply, read from the subagent's thread. For a subagent on
 * another computer that read can fail while the computer is out of reach: the card then says so with a retry, and
 * reads again when the computer connects, instead of keeping the failure as an empty reply for the whole session.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SubagentTool } from '../../src/renderer/chat/components/agent-elements/tools/SubagentCard'
import { SubagentCardsContext } from '../../src/renderer/chat/components/agent-elements/tools/subagent-cards-context'
import type { SubagentCardModel } from '../../src/renderer/chat/adapters/subagentCards'
import { NO_COMPUTERS, useComputersStore, type Computer } from '../../src/renderer/lib/computers'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const REPLY = [{ role: 'assistant', content: 'Found two issues in the parser.' }]

let host: HTMLDivElement
let root: Root
let getMessages: ReturnType<typeof vi.fn>
// Each test uses its own child, so a reply one test read and kept does not answer another.
let seq = 0

const card = (childThreadId: string): SubagentCardModel => ({
  toolCallId: 'call-1',
  pending: false,
  childThreadId,
  delegationId: 'd1',
  title: 'Parser reviewer',
  state: 'done',
  provider: 'claude',
  model: 'opus',
  continued: false,
  latest: true,
  waitingOn: [],
  exact: true,
  createdAt: T0,
  completedAt: T0 + 5000
})

function setOnline(online: boolean) {
  const computer: Computer = { node: NODE as Computer['node'], name: 'Studio PC', online }
  act(() => useComputersStore.setState({ ...NO_COMPUTERS, loaded: true, routed: true, byNode: { [NODE]: computer } }))
}

async function show(childThreadId: string) {
  await act(async () => {
    root.render(createElement(SubagentCardsContext.Provider, { value: new Map([['call-1', card(childThreadId)]]) },
      createElement(SubagentTool, { part: { type: 'tool-Subagent', toolCallId: 'call-1', state: 'output-available', subagentTool: 'delegate_task' } })))
  })
}

/** A read that settles when the test says so. */
function deferredRead() {
  let resolve!: (value: unknown) => void
  let reject!: (error: unknown) => void
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const line = () => host.querySelector('.subagent-card-line')?.textContent ?? ''
const retryButton = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Load Parser reviewer"]')

beforeEach(() => {
  getMessages = vi.fn()
  ;(window as unknown as { mousse: unknown }).mousse = { orchestrator: { getMessages } }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  seq += 1
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  useComputersStore.setState(NO_COMPUTERS)
})

describe('a finished card of a subagent on another computer', () => {
  it('says the result could not be loaded, then shows it once the computer connects again', async () => {
    const child = `${NODE}:child-${seq}`
    setOnline(false)
    getMessages.mockRejectedValueOnce(Object.assign(new Error('Studio PC is offline.'), { code: 'peer_offline' }))
    await show(child)
    expect(getMessages).toHaveBeenCalledWith(child)
    expect(line()).toContain("Couldn't load the result")
    expect(retryButton()).not.toBeNull()

    getMessages.mockResolvedValue(REPLY)
    await act(async () => setOnline(true))
    expect(getMessages).toHaveBeenCalledTimes(2)
    expect(line()).toContain('Found two issues in the parser.')
    expect(retryButton()).toBeNull()
  })

  it('reads again when the retry is pressed', async () => {
    setOnline(true)
    getMessages.mockRejectedValueOnce(new Error('timed out'))
    await show(`${NODE}:child-${seq}`)
    expect(line()).toContain("Couldn't load the result")

    getMessages.mockResolvedValue(REPLY)
    await act(async () => retryButton()!.click())
    expect(line()).toContain('Found two issues in the parser.')
  })

  it('reads once more when the computer connected while a read was under way and that read fails', async () => {
    setOnline(false)
    const first = deferredRead()
    getMessages.mockReturnValueOnce(first.promise)
    await show(`${NODE}:child-${seq}`)
    // The computer connects while the first read still waits, and that read then fails.
    await act(async () => setOnline(true))
    expect(getMessages).toHaveBeenCalledTimes(1)
    getMessages.mockResolvedValue(REPLY)
    await act(async () => first.reject(new Error('offline')))
    expect(getMessages).toHaveBeenCalledTimes(2)
    expect(line()).toContain('Found two issues in the parser.')
  })

  it('does not read again by itself when a read fails while the computer stays connected', async () => {
    setOnline(true)
    getMessages.mockRejectedValue(new Error('timed out'))
    await show(`${NODE}:child-${seq}`)
    await act(async () => {})
    expect(getMessages).toHaveBeenCalledTimes(1)
    expect(line()).toContain("Couldn't load the result")
  })

  it('runs one read at a time: the retry waits while one is under way, and a reconnect does not double it', async () => {
    setOnline(false)
    getMessages.mockRejectedValueOnce(new Error('offline'))
    await show(`${NODE}:child-${seq}`)
    const retry = deferredRead()
    getMessages.mockReturnValueOnce(retry.promise)
    await act(async () => retryButton()!.click())
    expect(getMessages).toHaveBeenCalledTimes(2)
    expect(retryButton()!.disabled).toBe(true)
    await act(async () => retryButton()!.click())
    await act(async () => setOnline(true))
    expect(getMessages).toHaveBeenCalledTimes(2)
    // The retry fails after the computer connected: one more read follows, and it shows the reply.
    getMessages.mockResolvedValue(REPLY)
    await act(async () => retry.reject(new Error('offline')))
    expect(getMessages).toHaveBeenCalledTimes(3)
    expect(line()).toContain('Found two issues in the parser.')
  })

  it('reads again when the card is shown again, after a failed read', async () => {
    setOnline(false)
    getMessages.mockRejectedValueOnce(new Error('offline'))
    await show(`${NODE}:child-${seq}`)
    expect(line()).toContain("Couldn't load the result")

    act(() => root.unmount())
    root = createRoot(host)
    getMessages.mockResolvedValue(REPLY)
    await show(`${NODE}:child-${seq}`)
    expect(line()).toContain('Found two issues in the parser.')
  })
})

describe('a finished card of a subagent on this computer', () => {
  it('keeps its status line, with no retry, when its reply cannot be read', async () => {
    getMessages.mockRejectedValueOnce(new Error('gone'))
    await show(`child-${seq}`)
    expect(line()).not.toContain("Couldn't load the result")
    expect(line()).toContain('Done')
    expect(retryButton()).toBeNull()
  })
})
