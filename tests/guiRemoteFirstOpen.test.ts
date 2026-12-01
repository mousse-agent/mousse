/**
 * Opening a thread of another computer, from main's select handler to what reaches the window, over two real daemons
 * linked by a real Net session (#1969). Only the owner's answer about the thread's agents, tasks and terminals is held
 * back, as a slow computer holds it.
 *
 * - The window gets the transcript as soon as the stream has it, before that answer; the rest of the view follows.
 * - A message that arrives meanwhile is in the view that follows, never lost to it; agents the owner reported after it
 *   read that answer are not replaced by the older ones in it.
 * - A computer that cannot be reached is tried once per opening, and once again for each Retry.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>())
const windows = vi.hoisted(() => [] as Array<{ isDestroyed: () => boolean; webContents: { id: number; send: (channel: string, data: unknown) => void } }>)

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) }, removeHandler: () => undefined, removeAllListeners: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => windows },
  Notification: class {},
  app: { getPath: () => '', getVersion: () => '0.0.0', on: () => undefined },
  shell: {},
  dialog: {},
  clipboard: {},
  nativeTheme: { on: () => undefined },
  screen: { on: () => undefined, getAllDisplays: () => [] },
  session: {},
  webContents: {}
}))

import { registerGuiIpc, type GuiIpcServices } from '../src/main/ipc/registerGuiIpc'
import { WindowRoles } from '../src/main/windows/windowRoles'
import { PresentationState } from '../src/main/mms/PresentationState'
import { bridgeProtocolEvent } from '../src/main/mms/protocolEventBridge'
import { ipcResult } from '../src/shared/ipcFailure'
import { cleanupAll, linked } from './net/bridge/routed/routerFixture'

type Loose = Record<string, any>

let t: Awaited<ReturnType<typeof linked>>
const presentation = new PresentationState()
/** What the window received, in order. */
const received: Array<{ channel: string; data: Loose }> = []
const inert = (base: object = {}): object => new Proxy(base, { get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : () => undefined })
// As the window receives what main answered: a failure comes back with its code.
const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(handlers.get(channel)!({ sender: { id: 1 } }, ...args)).then(ipcResult)

/** The owner's answer about everything but the transcript waits until the test lets it go. */
let holdMetadata: Promise<void> | undefined
/** The owner has read that answer; it reaches this computer only when the test lets it go. */
let holdAnswer: Promise<void> | undefined
/** Told when the owner's held answer has been read. */
let answerRead: (() => void) | undefined
/** Attempts to attach a thread's stream. */
let attaches = 0

beforeAll(async () => {
  t = await linked()
  const window = t.connection('window-1')
  // Main's controller, sending each call through the window's own connection to the real caller daemon.
  const guiMms = {
    request: (method: string, params?: unknown) => t.dispatch(method, params ?? {}, window),
    snapshotThread: (threadId: string) => t.dispatch('thread.snapshot', { threadId, newest: 200 }, window),
    runWithSender: (_sender: unknown, run: () => unknown) => run(),
    getCurrentSenderId: () => null,
    getWindowBindingForSender: () => undefined,
    getBaseBinding: () => undefined
  }
  windows.push({ isDestroyed: () => false, webContents: { id: 1, send: (channel, data) => void received.push({ channel, data: data as Loose }) } })
  registerGuiIpc({ guiMms: inert(guiMms), presentation, settings: inert(), browserView: inert(), repoRoot: '' } as unknown as GuiIpcServices, new WindowRoles())
  // The daemon's updates reach the window as main bridges them.
  t.caller.events.on('protocol:event', ((event: Loose) => {
    bridgeProtocolEvent(event as never, (channel, data) => void received.push({ channel, data: data as Loose }), presentation)
  }) as (data: unknown) => void)
  const client = t.router.client as unknown as { call: (...args: unknown[]) => Promise<unknown> }
  const call = client.call.bind(client)
  vi.spyOn(client, 'call').mockImplementation(async (...args: unknown[]) => {
    const [, method, params] = args as [string, string, Loose]
    if (method === 'thread.snapshot' && params?.transcript === false && holdMetadata) await holdMetadata
    const answer = await call(...args)
    if (method === 'thread.snapshot' && params?.transcript === false && holdAnswer) {
      answerRead?.()
      await holdAnswer
    }
    return answer
  })
  const hub = (t.router.attached as unknown as { options: { hub: { attach: (...args: unknown[]) => Promise<unknown> } } }).options.hub
  const attach = hub.attach.bind(hub)
  vi.spyOn(hub, 'attach').mockImplementation((...args: unknown[]) => {
    attaches += 1
    return attach(...args)
  })
}, 120_000)

afterAll(async () => {
  vi.restoreAllMocks()
  await cleanupAll()
})

function ownerThread(name: string, ids: string[]) {
  const thread = t.thread(name)
  const session = t.owner.orchestrator.getOrCreateSession(thread.id)
  const say = (id: string) => {
    const row = { id, role: 'user', content: id, timestamp: new Date().toISOString() }
    session.messages.push(row as never)
    t.owner.orchestrator.emit('thread-message', { threadId: thread.id, message: row })
  }
  for (const id of ids) say(id)
  return { id: t.qualified(thread.id), say }
}

/** The transcript the window was given for a thread, by the channel that carried it: as soon as it is in, or its view. */
const transcripts = (threadId: string, from = 0) =>
  received.slice(from).flatMap(({ channel, data }, index) =>
    data?.threadId === threadId && (channel === 'thread:view' || (channel === 'orchestrator:thread-messages' && data.replace === true))
      ? [{ at: from + index, channel, ids: (data.messages as Loose[]).map((row) => row.id) }]
      : [])

describe('opening a thread of another computer whose metadata is slow', () => {
  it('gives the window its transcript before the rest of its view, and a message that arrives meanwhile stays in it', async () => {
    const { id, say } = ownerThread('Slow metadata', ['one'])
    let release!: () => void
    holdMetadata = new Promise<void>((resolve) => (release = resolve))
    const from = received.length
    const selecting = invoke('threads:select', id)
    // The transcript reaches the window while the owner has not answered about the rest.
    await vi.waitFor(() => expect(transcripts(id, from)).toHaveLength(1), { timeout: 10_000 })
    expect(transcripts(id, from)[0]).toMatchObject({ channel: 'orchestrator:thread-messages', ids: ['one'] })
    expect(received.slice(from).some(({ channel }) => channel === 'thread:view')).toBe(false)
    // A message arrives live while the rest is still coming.
    say('two')
    await vi.waitFor(() => expect(received.slice(from).some(({ channel, data }) => channel === 'orchestrator:thread-message' && data.message?.id === 'two')).toBe(true), { timeout: 10_000 })
    release()
    await selecting
    holdMetadata = undefined
    // The view that follows brings the rest, and is never older than what the window was given live.
    const view = transcripts(id, from).at(-1)!
    expect(view).toMatchObject({ channel: 'thread:view', ids: ['one', 'two'] })
    expect(received.slice(from).find(({ channel, data }) => channel === 'thread:view' && data.threadId === id)!.data).toMatchObject({ agents: [], tasks: [] })
  }, 60_000)

  it('keeps agents the owner reported after reading its answer, when that answer arrives later', async () => {
    const thread = t.thread('Agents change')
    const id = t.qualified(thread.id)
    let release!: () => void
    holdAnswer = new Promise<void>((resolve) => (release = resolve))
    const read = new Promise<void>((resolve) => (answerRead = resolve))
    const from = received.length
    const selecting = invoke('threads:select', id)
    await vi.waitFor(() => expect(transcripts(id, from)).toHaveLength(1), { timeout: 10_000 })
    // The owner has answered (no agents yet); an agent starts there before the answer arrives here.
    await read
    t.owner.threadRuntimes.emit('agents.updated', { threadId: thread.id, agents: [{ id: 'agent-new', cliType: 'claude', worktreePath: '/w', branch: 'b', executionMode: 'worktree' }] })
    await vi.waitFor(() => expect(received.slice(from).some(({ channel, data }) => channel === 'agents:updated' && (data as unknown as Loose[])?.[0]?.id === 'agent-new')).toBe(true), { timeout: 10_000 })
    release()
    await selecting
    holdAnswer = undefined
    const view = received.slice(from).find(({ channel, data }) => channel === 'thread:view' && data.threadId === id)!.data
    expect((view.agents as Loose[]).map((agent) => agent.id)).toEqual(['agent-new'])
  }, 60_000)

  it('drops the view of a thread the window moved away from while it opened', async () => {
    const first = ownerThread('Left behind', ['a1'])
    const second = ownerThread('Chosen next', ['b1'])
    let release!: () => void
    holdMetadata = new Promise<void>((resolve) => (release = resolve))
    const from = received.length
    const opening = invoke('threads:select', first.id)
    await vi.waitFor(() => expect(transcripts(first.id, from)).toHaveLength(1), { timeout: 10_000 })
    const next = invoke('threads:select', second.id)
    release()
    holdMetadata = undefined
    await Promise.all([opening, next])
    // Only the thread now chosen gets a view; the one left behind had its transcript only (the window keeps it aside).
    expect(transcripts(first.id, from).map((entry) => entry.channel)).toEqual(['orchestrator:thread-messages'])
    expect(transcripts(second.id, from).map((entry) => entry.channel)).toEqual(['orchestrator:thread-messages', 'thread:view'])
  }, 60_000)
})

describe('opening a thread of a computer that cannot be reached', () => {
  it('tries its stream once per opening, and once more for a Retry', async () => {
    const { id } = ownerThread('Offline', ['x'])
    const status = t.statusIs('offline')
    try {
      const before = attaches
      await expect(invoke('threads:select', id)).rejects.toMatchObject({ code: 'computer_offline' })
      expect(attaches - before).toBe(1)
      // Retry opens it again: a new attempt.
      await expect(invoke('threads:select', id)).rejects.toMatchObject({ code: 'computer_offline' })
      expect(attaches - before).toBe(2)
    } finally {
      status.restore()
    }
    // Back online: the next opening attaches and shows it.
    const from = received.length
    await invoke('threads:select', id)
    expect(transcripts(id, from).at(-1)).toMatchObject({ channel: 'thread:view', ids: ['x'] })
  }, 60_000)
})
