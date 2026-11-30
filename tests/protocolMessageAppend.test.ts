/**
 * Streamed text as appends (`MESSAGE_APPEND_CAPABILITY`): a client that asks for them is sent the text a reply or a
 * thought added, on top of the update it holds; every other client (the CLI, an older app) is sent whole messages,
 * and the asking client's listeners still see whole messages. Each event is encoded once for all subscribers.
 */
import { createConnection, type Socket } from 'net'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MousseMainService } from '../src/mms/MousseMainService'
import { MmsProtocolServer } from '../src/mms/protocol/server'
import { LocalMmsClient } from '../src/mms/protocol/client'
import { encodeFrame, FrameDecoder } from '../src/mms/protocol/framing'
import { MMS_PROTOCOL_VERSION, PARTIAL_MESSAGES_CAPABILITY, type ProtocolEvent } from '../src/mms/protocol/types'
import { parseEnvelope } from '../src/mms/protocol/validators'
import { appendBetween, applyAppend, MESSAGE_APPEND_CAPABILITY, MESSAGE_APPENDED_EVENT, streamedText } from '../src/mms/protocol/messageAppend'

const reply = (content: string, patch: Record<string, unknown> = {}) =>
  ({ id: 'a1', role: 'assistant', content, timestamp: '2026-11-30T00:00:00.000Z', streaming: true, ...patch })
const thought = (content: string, status = 'streaming') =>
  ({ id: 't1', role: 'assistant', kind: 'thinking', content: '', timestamp: '2026-11-30T00:00:00.000Z', thinking: { content, status } })
const long = 'word '.repeat(80)

describe('the append that turns one update of a message into the next', () => {
  // Each row: the message before, the message after, and whether only text was added.
  const rows: Array<[string, Record<string, unknown>, Record<string, unknown>, boolean]> = [
    ['a reply that grew', reply('Hello'), reply('Hello, world'), true],
    ['a reply that grew and finished', reply('Hello'), reply('Hello, world', { streaming: false, completedAt: 'x' }), true],
    ['a long reply that only finished', reply(long), reply(long, { streaming: false }), true],
    ['a thought that grew', thought('Let me'), thought('Let me check'), true],
    ['a long thought that only finished', thought(long), thought(long, 'complete'), true],
    ['a reply that was rewritten', reply('Hello'), reply('Goodbye'), false],
    ['a reply that was cut', reply('Hello, world'), reply('Hello'), false],
    ['a thought that was rewritten', thought('Let me'), thought('Maybe'), false],
    ['another message', reply('Hello'), { ...reply('Hello, world'), id: 'a2' }, false],
    ['a short reply where only a flag changed', reply('Hello'), reply('Hello', { streaming: false }), false],
    ['a tool row whose output grew', { id: 'x', toolCall: { response: 'a' } }, { id: 'x', toolCall: { response: 'ab' } }, false]
  ]
  it.each(rows)('%s', (_name, before, after, appends) => {
    const append = appendBetween(before, after, 7)
    expect(append !== undefined).toBe(appends)
    if (!append) return
    expect(append.base).toBe(7)
    expect(applyAppend(before, append)).toEqual(after)
    // Applied on top of anything but the update it follows, it makes nothing.
    expect(applyAppend({ ...before, content: `${String(before.content)}?`, thinking: before.thinking && { ...(before.thinking as object), content: '?' } }, append)).toBeUndefined()
  })
})

describe('streamed text on the wire', () => {
  let home: string
  let mms: MousseMainService
  let server: MmsProtocolServer
  let ownerToken: string
  let endpoint: string
  const sockets: Socket[] = []

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-append-'))
    process.env.MOUSSE_HOME = home
    mms = await MousseMainService.create({ homeDir: home, headless: true, ownerKind: 'test' })
    await mms.start()
    ownerToken = mms.getOwnerLease()!.owner.token
    server = new MmsProtocolServer({ mms, ownerToken, version: 'test' })
    endpoint = await server.start()
  })

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy()
    await server.stop()
    await mms.stop()
    rmSync(home, { recursive: true, force: true })
    delete process.env.MOUSSE_HOME
  })

  /** A subscriber that records the events exactly as they arrive. */
  async function wireReader(capabilities: string[], clientType = 'gui'): Promise<ProtocolEvent[]> {
    const events: ProtocolEvent[] = []
    const socket = createConnection(endpoint)
    sockets.push(socket)
    const decoder = new FrameDecoder()
    await new Promise<void>((resolve, reject) => {
      socket.on('error', reject)
      socket.on('connect', () => socket.write(encodeFrame({ kind: 'hello', protocolVersion: MMS_PROTOCOL_VERSION, ownerToken, clientType, requestedCapabilities: capabilities })))
      socket.on('data', (bytes) => {
        decoder.push(bytes)
        for (const raw of decoder.shiftAll()) {
          const env = parseEnvelope(raw)
          if (env?.kind === 'hello_ok') socket.write(encodeFrame({ kind: 'req', id: 'sub', method: 'events.subscribe', params: { afterSequence: 0 } }))
          if (env?.kind === 'res' && env.id === 'sub') resolve()
          if (env?.kind === 'event') events.push(env)
        }
      })
    })
    return events
  }

  const emitStream = (threadId: string) => {
    const emit = (type: string, message: unknown) => mms.orchestrator.emit(type, { threadId, message })
    emit('thread-message', reply(''))
    for (const text of [long, `${long}Hello, wor`, `${long}Hello, world.`]) emit('thread-message-updated', reply(text))
    emit('thread-message-updated', reply('Rewritten'))
    emit('thread-message-updated', reply('Rewritten, then grown', { streaming: false }))
  }
  const updatesOf = (events: ProtocolEvent[]) => events.filter((event) => event.type.startsWith('thread.message'))

  it('sends a client that asks for appends the added text, and every other client whole messages', async () => {
    const appends = await wireReader([MESSAGE_APPEND_CAPABILITY])
    const whole = await wireReader([], 'cli')
    emitStream('t1')
    const final = reply('Rewritten, then grown', { streaming: false })
    // A client of whole messages gets only whole messages (a burst may leave it just the latest).
    await vi.waitFor(() => expect((updatesOf(whole).at(-1)?.data as { message?: unknown })?.message).toEqual(final))
    expect(updatesOf(whole).every((event) => event.type === 'thread.message' || event.type === 'thread.message-updated')).toBe(true)
    // The asking client gets every update in order: the rewrite whole, everything that only added text as an append.
    await vi.waitFor(() => expect(updatesOf(appends)).toHaveLength(6))
    expect(updatesOf(appends).map((event) => event.type)).toEqual([
      'thread.message', MESSAGE_APPENDED_EVENT, MESSAGE_APPENDED_EVENT, MESSAGE_APPENDED_EVENT, 'thread.message-updated', MESSAGE_APPENDED_EVENT
    ])
    expect(updatesOf(appends).map((event) => event.sequence)).toEqual([...updatesOf(appends).map((event) => event.sequence)].sort((a, b) => a - b))
    const third = updatesOf(appends)[3]!
    expect(third.data).toMatchObject({ content: { offset: `${long}Hello, wor`.length, text: 'ld.' } })
    // The append carries the added text and the small fields, not the text the client already has.
    expect(JSON.stringify(third).length).toBeLessThan(long.length)
  })

  it("rebuilds whole messages for the client's listeners, the same as an older client sees them", async () => {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui', requestedCapabilities: [MESSAGE_APPEND_CAPABILITY] })
    await client.connect()
    try {
      await client.subscribe(0)
      const seen: unknown[] = []
      client.onEvent((event) => { if (event.type.startsWith('thread.message')) seen.push([event.type, (event.data as { message: unknown }).message]) })
      emitStream('t1')
      await vi.waitFor(() => expect(seen).toHaveLength(6))
      expect(seen).toEqual([
        ['thread.message', reply('')],
        ...[long, `${long}Hello, wor`, `${long}Hello, world.`, 'Rewritten'].map((text) => ['thread.message-updated', reply(text)]),
        ['thread.message-updated', reply('Rewritten, then grown', { streaming: false })]
      ])
      expect(client.requiresResnapshot).toBe(false)
    } finally {
      await client.close()
    }
  })

  it('sends a client that subscribes during a reply the whole message first, then appends', async () => {
    mms.orchestrator.emit('thread-message', { threadId: 't1', message: reply('') })
    mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello') })
    const late = await wireReader([MESSAGE_APPEND_CAPABILITY])
    late.length = 0
    mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello, wor') })
    mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello, world') })
    await vi.waitFor(() => expect(updatesOf(late)).toHaveLength(2))
    expect(updatesOf(late).map((event) => event.type)).toEqual(['thread.message-updated', MESSAGE_APPENDED_EVENT])
  })

  it('encodes each update once, however many clients it goes to', async () => {
    const readers = await Promise.all([wireReader([], 'cli'), wireReader([], 'cli'), wireReader([], 'cli')])
    const stringify = vi.spyOn(JSON, 'stringify')
    try {
      mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello') })
      await vi.waitFor(() => { for (const events of readers) expect(updatesOf(events)).toHaveLength(1) })
      const encodes = stringify.mock.calls.filter(([value]) => (value as { kind?: unknown; type?: unknown } | null)?.kind === 'event' && (value as { type?: unknown }).type === 'thread.message-updated')
      expect(encodes).toHaveLength(1)
    } finally {
      stringify.mockRestore()
    }
  })

  /** A window-like client: it asks for appends, and records the whole messages its listeners see. */
  async function appendClient(): Promise<{ client: LocalMmsClient; seen: Array<{ type: string; message?: { content?: string } }> }> {
    const client = new LocalMmsClient({ homeDir: home, ownerToken, endpoint, clientType: 'gui', requestedCapabilities: [MESSAGE_APPEND_CAPABILITY] })
    await client.connect()
    await client.subscribe(0)
    const seen: Array<{ type: string; message?: { content?: string } }> = []
    client.onEvent((event) => { if (event.type.startsWith('thread.message')) seen.push({ type: event.type, message: (event.data as { message?: { content?: string } }).message }) })
    return { client, seen }
  }
  const updated = (seen: Array<{ type: string; message?: { content?: string } }>) =>
    seen.filter((row) => row.type === 'thread.message-updated').map((row) => row.message?.content)

  it('reads a thread again at once after an append it cannot apply, and is then sent its next update whole', async () => {
    const { client, seen } = await appendClient()
    try {
      mms.orchestrator.emit('thread-message', { threadId: 't1', message: reply('') })
      mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello') })
      await vi.waitFor(() => expect(updated(seen)).toEqual(['Hello']))
      // The client loses what it held of the reply (any way a client and the service could disagree).
      ;(client as unknown as { streamedMessages: { clear(): void } }).streamedMessages.clear()
      mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello, wor') })
      // Listeners are told at once (a window checks for a resnapshot on each event), with nothing to apply.
      await vi.waitFor(() => expect(seen.at(-1)?.type).toBe(MESSAGE_APPENDED_EVENT))
      expect(client.requiresResnapshot).toBe(true)
      await client.request('thread.snapshot', { threadId: 't1' }).catch(() => undefined)
      mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello, world') })
      await vi.waitFor(() => expect(updated(seen).at(-1)).toBe('Hello, world'))
    } finally {
      await client.close()
    }
  })

  it('stops following a reply once it is finished: an update after that goes whole', async () => {
    const reader = await wireReader([MESSAGE_APPEND_CAPABILITY])
    mms.orchestrator.emit('thread-message', { threadId: 't1', message: reply('') })
    mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello') })
    mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello, world', { streaming: false }) })
    // An edit after the end (a reaction, a hidden flag) that keeps the text and adds to it.
    mms.orchestrator.emit('thread-message-updated', { threadId: 't1', message: reply('Hello, world!', { streaming: false }) })
    await vi.waitFor(() => expect(updatesOf(reader)).toHaveLength(4))
    expect(updatesOf(reader).map((event) => event.type)).toEqual(['thread.message', MESSAGE_APPENDED_EVENT, MESSAGE_APPENDED_EVENT, 'thread.message-updated'])
  })

  it("sends a turn's changed rows as they are only to a client that merges them; any other gets the newest page whole", async () => {
    const transcript = Array.from({ length: 250 }, (_, index) => ({ id: `m${index}`, role: 'assistant', content: `${index}`, timestamp: '2026-11-30T00:00:00.000Z' }))
    vi.spyOn(mms.orchestrator, 'getMessages').mockReturnValue(transcript as never)
    const merging = await wireReader([PARTIAL_MESSAGES_CAPABILITY])
    const older = await wireReader([], 'gui')
    mms.orchestrator.emit('thread-messages', { threadId: 't1', messages: transcript.slice(-2), partial: true })
    const lists = (events: ProtocolEvent[]) => events.filter((event) => event.type === 'thread.messages').map((event) => event.data as { messages: Array<{ id: string }>; partial?: boolean })
    await vi.waitFor(() => { expect(lists(merging)).toHaveLength(1); expect(lists(older)).toHaveLength(1) })
    expect(lists(merging)[0]).toEqual({ messages: transcript.slice(-2), partial: true })
    // An older app keeps the list it is sent as the whole transcript: it gets the newest 200, not just the turn's rows.
    expect(lists(older)[0]!.partial).toBeUndefined()
    expect(lists(older)[0]!.messages.map((row) => row.id)).toEqual(transcript.slice(-200).map((row) => row.id))
  })
})

describe('what following a message for appends keeps', () => {
  it('keeps the id and the growing texts only, never images or tool output', () => {
    const image = { name: 'a.png', mimeType: 'image/png', data: 'A'.repeat(1000) }
    expect(streamedText(reply('Hello', { images: [image], toolCall: { response: 'x'.repeat(1000) } }))).toEqual({ id: 'a1', content: 'Hello' })
    expect(streamedText(thought('Let me'))).toEqual({ id: 't1', content: '', thinking: { content: 'Let me' } })
  })

  it('keeps nothing for a message that is no longer being written', () => {
    expect(streamedText(reply('Hello', { streaming: false }))).toBeUndefined()
    expect(streamedText(thought('Done', 'complete'))).toBeUndefined()
  })
})

describe("a client's appends and the events it is given again", () => {
  it('keeps following a reply while replayed messages come in: the service counts only live events, and so does the client', () => {
    const client = new LocalMmsClient({ homeDir: tmpdir(), ownerToken: 'x', clientType: 'gui' })
    const contents: Array<string | undefined> = []
    client.onEvent((event) => { if (event.type === 'thread.message-updated') contents.push((event.data as { message: { content?: string } }).message.content) })
    const deliver = (client as unknown as { deliverEvent(event: ProtocolEvent, opts?: { fromReplay?: boolean }): void }).deliverEvent.bind(client)
    const event = (sequence: number, type: string, data: unknown, threadId = 't1'): ProtocolEvent => ({ kind: 'event', sequence, type, ts: 'now', threadId, data }) as ProtocolEvent
    deliver(event(1, 'thread.message', { message: reply('') }))
    deliver(event(2, 'thread.message-updated', { message: reply('Hello') }))
    // A subscribe after a profile switch replays 300 messages being written in another thread, which this connection
    // was never sent live.
    for (let index = 0; index < 300; index += 1) deliver(event(3 + index, 'thread.message', { message: { ...reply('x'), id: `other-${index}` } }, 't2'), { fromReplay: true })
    deliver(event(303, MESSAGE_APPENDED_EVENT, appendBetween(reply('Hello'), reply('Hello, world'), 2)))
    expect(contents).toEqual(['Hello', 'Hello, world'])
    expect(client.requiresResnapshot).toBe(false)
  })
})
