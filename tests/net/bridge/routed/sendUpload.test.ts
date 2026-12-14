/**
 * A message with images to a thread on another computer is one send (`routed.send.open`, the bulk lane, then the call
 * that names the values): no separate upload step, a lost link goes on from the bytes the other computer saved, a retry
 * of the same request finds the original receipt, messages to one thread keep their order, and an older computer keeps
 * the upload path it knows.
 *
 * Inputs the rules are held to (the rows below):
 * - sender state: reserving, sending, complete, accepted, failed × reserved (receiving, complete, accepted), held, lost,
 *   damaged, refused, answered
 * - a send that keeps moving past the stall time; one that stops
 * - the link dropping mid-send; the sender giving up mid-send and the same request sent again; the same request sent
 *   again after it was accepted
 * - a short message sent while a long one to the same thread uploads; one to another thread meanwhile
 * - an owner from before `send.open`; a session without the bulk lane; a value damaged once, twice; an owner out of room
 * - a message with files to a bot there: sent once, the link dropping mid-send, the same message sent again once taken
 * - values read a range at a time: a file of no bytes among others, the same request again, a file changed before it
 *   goes, a value over 25 MiB with and without the caller's allowance (the large file itself: stagedUpload.test.ts)
 */
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { SEND_READ_BYTES, sendTransition, sendWithValues, valueOfBytes, valueOfFile, type SendDeps, type SendEvent, type SendState } from '../../../../src/mms/bridge/routed/sendUpload'
import { remoteBotVersions } from '../../../../src/mms/bridge/remote/RemoteBots'
import { DomainRpcError } from '../../../../src/mms/protocol/domainRegistry'
import { ROUTED_STAGE_ITEM_BYTES, routedVersions, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { NetError, type NodeId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'
import { pngData } from '../../../support/imageData'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

const OK: RoutedReply = { ok: true, result: { receiptId: 'r1' } }

describe('the state of a send on the sending computer', () => {
  const sizes = [10, 20]
  const reserving: SendState = { kind: 'reserving', damaged: 0 }
  const sending: SendState = { kind: 'sending', held: [10, 5], damaged: 0 }
  const complete: SendState = { kind: 'complete' }
  const accepted: SendState = { kind: 'accepted', reply: OK }
  const failed: SendState = { kind: 'failed', error: new Error('x') }
  const refusal = new Error('refused')
  const events: Record<string, SendEvent> = {
    'reserved receiving': { kind: 'reserved', state: 'receiving', held: [10, 5] },
    'reserved all held': { kind: 'reserved', state: 'receiving', held: [10, 20] },
    'reserved accepted': { kind: 'reserved', state: 'accepted', held: [10, 20] },
    'reserved unreadable': { kind: 'reserved', state: 'receiving', held: [10] },
    held: { kind: 'held', item: 1, received: 12 },
    'held last': { kind: 'held', item: 1, received: 20 },
    'held older': { kind: 'held', item: 1, received: 3 },
    lost: { kind: 'lost' },
    damaged: { kind: 'damaged' },
    refused: { kind: 'refused', error: refusal },
    answered: { kind: 'answered', reply: OK }
  }
  // state → event → what it moves to (`=` stays as it is).
  const table: Record<string, [SendState, Record<string, string>]> = {
    reserving: [
      reserving,
      {
        'reserved receiving': 'sending',
        'reserved all held': 'complete',
        'reserved accepted': 'complete',
        'reserved unreadable': 'failed',
        held: '=',
        'held last': '=',
        'held older': '=',
        lost: '=',
        damaged: '=',
        refused: 'failed',
        answered: '='
      }
    ],
    sending: [
      sending,
      {
        'reserved receiving': '=',
        'reserved all held': '=',
        'reserved accepted': '=',
        'reserved unreadable': '=',
        held: 'sending',
        'held last': 'complete',
        'held older': '=',
        lost: 'reserving',
        damaged: 'reserving',
        refused: 'failed',
        answered: '='
      }
    ],
    complete: [
      complete,
      Object.fromEntries(Object.keys(events).map((name) => [name, name === 'answered' ? 'accepted' : name === 'refused' ? 'failed' : '=']))
    ],
    accepted: [accepted, Object.fromEntries(Object.keys(events).map((name) => [name, '=']))],
    failed: [failed, Object.fromEntries(Object.keys(events).map((name) => [name, '=']))]
  }
  for (const [name, [state, row]] of Object.entries(table))
    for (const [eventName, want] of Object.entries(row))
      it(`${name} on ${eventName} → ${want === '=' ? name : want}`, () => {
        const next = sendTransition(state, events[eventName]!, sizes)
        if (want === '=') expect(next).toBe(state)
        else expect(next.kind).toBe(want)
      })

  it('takes one damaged value again, and ends at the second', () => {
    const once = sendTransition({ kind: 'sending', held: [0, 0], damaged: 0 }, { kind: 'damaged' }, sizes)
    expect(once).toEqual({ kind: 'reserving', damaged: 1 })
    const again = sendTransition({ kind: 'sending', held: [0, 0], damaged: 1 }, { kind: 'damaged' }, sizes)
    expect(again).toMatchObject({ kind: 'failed', error: expect.objectContaining({ code: 'stage_corrupt' }) })
    // Held more than before carries what it held, and the count of damaged values, on.
    expect(sendTransition({ kind: 'sending', held: [10, 5], damaged: 1 }, events.held!, sizes)).toEqual({ kind: 'sending', held: [10, 12], damaged: 1 })
  })
})

/** Fake deps for `sendWithValues`: the owner holds what `put` writes, saying so every `step` bytes after `delayMs`. */
function deps(options: { delayMs: number; stallMs: number; saysHeld?: boolean }): SendDeps & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    open: async () => {
      calls.push('open')
      return { ok: true, result: { state: 'receiving', items: [{ stage: `stg_${'1'.repeat(32)}`, received: 0 }] } }
    },
    put: async (_stage, offset, bytes, onHeld, signal) => {
      calls.push('put')
      for (let at = offset; at < offset + bytes.length; at += 100) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs))
        if (signal.aborted) throw new NetError('cancelled')
        if (options.saysHeld !== false) onHeld(Math.min(offset + bytes.length, at + 100))
      }
      if (options.saysHeld === false) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new NetError('cancelled'))))
      return offset + bytes.length
    },
    reconnected: async () => undefined,
    call: async (stages) => {
      calls.push(`call ${JSON.stringify(stages)}`)
      return OK
    },
    stallMs: options.stallMs,
    stalled: () => new DomainRpcError('deadline_exceeded', 'ANIMATRIX did not answer in time.'),
    explain: (error) => error
  }
}

describe('a send that takes a long time', () => {
  it('goes on as long as the other computer keeps holding more, however long it takes in all', async () => {
    const d = deps({ delayMs: 30, stallMs: 100 })
    const started = Date.now()
    // 1 KB in 100-byte steps of 30 ms: about three times the stall time in all.
    await expect(sendWithValues([valueOfBytes(Buffer.alloc(1000, 120))], { send: 'snd_1', method: 'orchestrator.send' }, d, new AbortController().signal)).resolves.toEqual(OK)
    expect(Date.now() - started).toBeGreaterThan(250)
    expect(d.calls).toEqual(['open', 'put', `call ["stg_${'1'.repeat(32)}"]`])
  })

  it('ends as not answered when the other computer stops holding more for the stall time, and the message never goes', async () => {
    const d = deps({ delayMs: 1, stallMs: 100, saysHeld: false })
    await expect(sendWithValues([valueOfBytes(Buffer.alloc(1000, 120))], { send: 'snd_1', method: 'orchestrator.send' }, d, new AbortController().signal)).rejects.toMatchObject({
      code: 'deadline_exceeded'
    })
    expect(d.calls.some((call) => call.startsWith('call'))).toBe(false)
  })
})

/**
 * A `RoutedClient` that reaches a real owner: routed calls go to its dispatcher, and the bulk lane (`putStaged`) writes
 * into its staging as the engine's host does, a chunk at a time. The link can be cut and brought back.
 */
async function routedPair(options: { versions?: Record<string, number>; bulk?: boolean; staging?: Record<string, number>; bots?: boolean } = {}) {
  const owner = await routedOwner({ staging: options.staging ?? {}, ...(options.bots ? { bots: {} } : {}) })
  const { f, staging } = owner
  const node = 'nod_0123456789abcdefghjkmnpqrs' as NodeId
  let up = true
  let waiters: Array<() => void> = []
  const methods: string[] = []
  const bulk = { bytes: 0, writes: 0 }
  /** Hooks a test sets: before each chunk is written (it may throw), and a gate before a write starts. */
  const hooks: { chunk?: (written: number) => void; started?: () => void; gate?: Promise<void>; corrupt?: number } = {}
  const bringBack = () => {
    up = true
    for (const wake of waiters.splice(0)) wake()
  }
  const session = {
    state: () => (up ? 'open' : 'closed'),
    rpc: async (method: string, params: unknown, opts: { id: string; idem?: string; deadlineMs: number; signal?: AbortSignal }) => {
      if (!up) throw new NetError('peer_offline')
      if (method === 'net.info') return { routed: options.versions ?? routedVersions(), bots: options.bots ? remoteBotVersions() : {} }
      methods.push(method)
      return f.caller().rpc(method, params, opts as never)
    },
    rpcResult: (id: string, opts: { deadlineMs: number; signal?: AbortSignal }) => f.caller().rpcResult(id as never, opts),
    ...(options.bulk === false
      ? {}
      : {
          putStaged: async (stage: string, offset: number, bytes: Uint8Array, opts: { signal?: AbortSignal; onHeld?: (received: number) => void } = {}) => {
            if (!up) throw new NetError('peer_offline')
            hooks.started?.()
            if (hooks.gate) await hooks.gate
            bulk.writes += 1
            let held = offset
            const write = staging!.beginWrite(f.callerNode, stage, offset, bytes.length, undefined, {
              held: (received) => {
                held = received
                opts.onHeld?.(received)
              }
            })
            // The link goes, or the caller gives up, after `at` bytes were sent: the owner has written and saved what it
            // got by then (the bytes past its last save it drops), as the bulk lane's owner would before the stream ends.
            const ended = async (at: number, error: NetError): Promise<never> => {
              const save = 256 * 1024
              await vi.waitFor(() => expect(held).toBeGreaterThanOrEqual(offset + at - ((offset + at) % save)))
              throw error
            }
            try {
              for (let at = 0; at < bytes.length; at += 32 * 1024) {
                hooks.chunk?.(at)
                if (!up) await ended(at, new NetError('peer_offline'))
                if (opts.signal?.aborted) await ended(at, new NetError('cancelled'))
                const part = Buffer.from(bytes.subarray(at, at + 32 * 1024))
                if (hooks.corrupt && at === 0) {
                  part[0] = part[0]! ^ 1
                  hooks.corrupt -= 1
                }
                bulk.bytes += part.length
                write.write(part)
                await new Promise((resolve) => setImmediate(resolve))
              }
              return await write.commit()
            } catch (error) {
              write.abort()
              throw error
            }
          }
        })
  }
  const client = new RoutedClient({
    session: () => {
      if (!up) throw new NetError('peer_offline')
      return session as never
    },
    changed: (_node, signal) =>
      new Promise<void>((resolve) => {
        waiters.push(resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal
  })
  const cut = () => {
    up = false
  }
  return { ...owner, client, node, methods, bulk, hooks, cut, bringBack, waiters: () => waiters }
}

const IMAGES = [{ name: 'shot.png', mimeType: 'image/png', data: pngData(800_000) }]
const IMAGES_BYTES = Buffer.byteLength(JSON.stringify(IMAGES))

describe('a message with images to a thread on another computer', () => {
  it('goes as one send: its bytes on the bulk lane, no upload step, one message', async () => {
    const { f, client, node, methods, bulk, thread } = await routedPair()
    const t = thread()
    const send = vi.spyOn(f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    await expect(client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })).resolves.toMatchObject({ runId: 'run-1' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toMatchObject({ content: 'look', images: IMAGES })
    expect(bulk.bytes).toBe(IMAGES_BYTES)
    expect(methods).toEqual(['routed.send.open', 'routed.orchestrator.send'])
  }, 120_000)

  it('goes on from what the other computer saved when the link drops mid-send', async () => {
    const { f, client, node, bulk, hooks, cut, bringBack, thread } = await routedPair()
    const t = thread()
    const send = vi.spyOn(f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    // The link goes after 12 parts (384 KiB) are written; the owner saved every 256 KiB.
    let cutDone = false
    hooks.chunk = (at) => {
      if (!cutDone && at === 12 * 32 * 1024) {
        cutDone = true
        cut()
        setTimeout(bringBack, 50)
      }
    }
    await expect(client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })).resolves.toMatchObject({ runId: 'run-1' })
    expect(send).toHaveBeenCalledTimes(1)
    // Only what was written past the last save went twice.
    expect(bulk.bytes).toBe(IMAGES_BYTES + (12 - 8) * 32 * 1024)
  }, 120_000)

  it('sent again with the same request after the sender gave up mid-send, goes on from what the other computer saved', async () => {
    const { f, client, node, bulk, hooks, thread } = await routedPair()
    const t = thread()
    const send = vi.spyOn(f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    const window = new AbortController()
    hooks.chunk = (at) => {
      if (at === 10 * 32 * 1024) window.abort()
    }
    await expect(
      client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1', signal: window.signal })
    ).rejects.toMatchObject({ code: 'cancelled' })
    expect(send).not.toHaveBeenCalled()
    hooks.chunk = undefined
    const before = bulk.bytes
    await expect(client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })).resolves.toMatchObject({ runId: 'run-1' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(bulk.bytes - before).toBe(IMAGES_BYTES - 8 * 32 * 1024)
  }, 120_000)

  it('sent again with the same request after it was accepted, is answered with the first receipt and sends nothing', async () => {
    const { f, client, node, bulk, methods, thread } = await routedPair()
    const t = thread()
    const send = vi.spyOn(f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    const first = await client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })
    const before = bulk.bytes
    methods.length = 0
    // The reply was lost: the window sends the same request again.
    await expect(client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })).resolves.toEqual(first)
    expect(send).toHaveBeenCalledTimes(1)
    expect(bulk.bytes).toBe(before)
    expect(methods).toEqual(['routed.send.open', 'routed.orchestrator.send'])
  }, 120_000)

  it('keeps messages to one thread in order while another thread does not wait', async () => {
    const { f, client, node, hooks, thread } = await routedPair()
    const a = thread('A')
    const b = thread('B')
    const order: string[] = []
    // A message without images reaches the handler as its text; one with images as `{ content, images }`.
    vi.spyOn(f.mms.orchestrator, 'send').mockImplementation(async (input: unknown, _reuse?: boolean, opts?: { threadId?: string }) => {
      const content = typeof input === 'string' ? input : (input as { content: string }).content
      order.push(`${opts?.threadId === a.id ? 'A' : 'B'}:${content}`)
      return { message: '', actions: [], runId: 'run', accepted: true } as never
    })
    // The long message reaches its upload, which waits.
    let open!: () => void
    hooks.gate = new Promise<void>((resolve) => (open = resolve))
    const reached = new Promise<void>((resolve) => (hooks.started = resolve))
    const long = client.call(node, 'orchestrator.send', { threadId: a.id, content: 'long', images: IMAGES }, { idem: 'long' })
    await reached
    const short = client.call(node, 'orchestrator.send', { threadId: a.id, content: 'short' }, { idem: 'short' })
    // Another thread's message goes at once.
    await client.call(node, 'orchestrator.send', { threadId: b.id, content: 'other' }, { idem: 'other' })
    expect(order).toEqual(['B:other'])
    open()
    await Promise.all([long, short])
    expect(order).toEqual(['B:other', 'A:long', 'A:short'])
  }, 120_000)

  it('to an older computer, goes up the way that computer knows', async () => {
    const versions = Object.fromEntries(Object.entries(routedVersions()).filter(([method]) => method !== 'send.open'))
    const older = await routedPair({ versions })
    const t = older.thread()
    vi.spyOn(older.f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    await older.client.call(older.node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })
    expect(older.methods).toContain('routed.stage.open')
    expect(older.methods).not.toContain('routed.send.open')
    expect(older.bulk.writes).toBe(0)
  }, 120_000)

  it('over a link without the bulk lane, goes up the way it did', async () => {
    const v1 = await routedPair({ bulk: false })
    const t = v1.thread()
    vi.spyOn(v1.f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    await v1.client.call(v1.node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })
    expect(v1.methods).toContain('routed.stage.open')
    expect(v1.methods).not.toContain('routed.send.open')
  }, 120_000)

  it('sends a value that arrived damaged once more, and fails without a message when it arrives damaged again', async () => {
    const { f, client, node, hooks, thread } = await routedPair()
    const t = thread()
    const send = vi.spyOn(f.mms.orchestrator, 'send').mockResolvedValue({ message: '', actions: [], runId: 'run-1', accepted: true } as never)
    hooks.corrupt = 1
    await expect(client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })).resolves.toMatchObject({ runId: 'run-1' })
    hooks.corrupt = 2
    await expect(client.call(node, 'orchestrator.send', { threadId: t.id, content: 'again', images: IMAGES }, { idem: 'req-2' })).rejects.toMatchObject({ code: 'stage_corrupt' })
    expect(send).toHaveBeenCalledTimes(1)
  }, 120_000)

  it('is refused at once, with nothing sent, when the other computer has no room for it', async () => {
    const { f, client, node, bulk, thread } = await routedPair({ staging: { caller: 100 * 1024 } })
    const t = thread()
    const send = vi.spyOn(f.mms.orchestrator, 'send')
    // More than it may hold at once even with nothing else held: too large, never "try again".
    await expect(client.call(node, 'orchestrator.send', { threadId: t.id, content: 'look', images: IMAGES }, { idem: 'req-1' })).rejects.toMatchObject({ code: 'stage_too_large' })
    expect(bulk.bytes).toBe(0)
    expect(send).not.toHaveBeenCalled()
  }, 120_000)
})

describe('a message with files to a bot on another computer', () => {
  const FILE = Buffer.alloc(800 * 1024, 9)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(FILE)
  const message = (botId: string, request: string) => ({
    botId,
    params: { botId, text: 'Look', clientRequestId: request },
    files: [{ name: 'shot.png', value: valueOfBytes(FILE) }]
  })
  type Sent = { message: { text: string; attachments: Array<{ name: string; path: string }> } }
  const chat = (bots: { f: { bots: { service: { chatList(botId: string, options: object): { messages: Array<{ text: string }> } } } }; botId: string }) =>
    bots.f.bots.service.chatList(bots.botId, {}).messages.filter((row) => row.text === 'Look')

  it('goes as one send: no file goes ahead of it, its bytes on the bulk lane, and the bot has the file', async () => {
    const { client, node, methods, bulk, bots } = await routedPair({ bots: true })
    await expect(client.takesBotSends(node)).resolves.toBe(true)
    const sent = (await client.sendToBot(node, message(bots!.botId, 'bot-req-1'))) as Sent
    expect(methods).toEqual(['bots.send.open', 'bots.chat.send'])
    expect(bulk.bytes).toBe(FILE.length)
    expect(sent.message.attachments.map((file) => file.name)).toEqual(['shot.png'])
    expect(readFileSync(join(bots!.f.bots.service.filesFolderOf(bots!.botId), sent.message.attachments[0]!.path)).equals(FILE)).toBe(true)
  }, 120_000)

  it('goes on from what the bot computer saved when the link drops mid-send', async () => {
    const { client, node, bulk, hooks, cut, bringBack, bots } = await routedPair({ bots: true })
    // The link goes after 12 parts (384 KiB) are written; the bot's computer saved every 256 KiB.
    let cutDone = false
    hooks.chunk = (at) => {
      if (!cutDone && at === 12 * 32 * 1024) {
        cutDone = true
        cut()
        setTimeout(bringBack, 50)
      }
    }
    await client.sendToBot(node, message(bots!.botId, 'bot-req-1'))
    expect(chat(bots!)).toHaveLength(1)
    // Only what was written past the last save went twice.
    expect(bulk.bytes).toBe(FILE.length + (12 - 8) * 32 * 1024)
  }, 120_000)

  it('sent again with the same request after it was taken, gets the same message and sends no bytes', async () => {
    const { client, node, bulk, methods, bots } = await routedPair({ bots: true })
    const first = await client.sendToBot(node, message(bots!.botId, 'bot-req-1'))
    const before = bulk.bytes
    methods.length = 0
    // The reply was lost: the window sends the same message again.
    await expect(client.sendToBot(node, message(bots!.botId, 'bot-req-1'))).resolves.toEqual(first)
    expect(bulk.bytes).toBe(before)
    expect(methods).toEqual(['bots.send.open', 'bots.chat.send'])
    expect(chat(bots!)).toHaveLength(1)
  }, 120_000)
})

describe('values read a range at a time', () => {
  /** A send's deps over a real staging: opens it there, writes what `put` brings, and its call uses the values once. */
  async function stagedDeps() {
    const owner = await routedOwner({ staging: {} })
    const { f, staging } = owner
    const seen = { puts: 0, calls: 0, bytes: [] as Buffer[] }
    const ledger = new Map<string, RoutedReply>()
    const d: SendDeps = {
      open: async (manifest) => staging!.openSend(manifest, f.callerNode),
      put: async (stage, offset, bytes, onHeld) => {
        seen.puts += 1
        const length = bytes instanceof Uint8Array ? bytes.length : bytes.byteLength
        const write = staging!.beginWrite(f.callerNode, stage, offset, length, undefined, { held: onHeld })
        for await (const chunk of bytes instanceof Uint8Array ? [bytes] : bytes.chunks()) write.write(chunk)
        return write.commit()
      },
      reconnected: async () => undefined,
      call: async (stages) => {
        const answered = ledger.get(stages.join())
        if (answered) return answered
        seen.calls += 1
        const paths = await staging!.claimFiles(f.callerNode, stages, 'orchestrator.send')
        seen.bytes = stages.map((stage) => readFileSync(paths.get(stage)!))
        staging!.consume(stages)
        ledger.set(stages.join(), OK)
        return OK
      },
      stallMs: 60_000,
      stalled: () => new Error('stalled'),
      explain: (error) => error
    }
    return { ...owner, d, seen }
  }

  it('sends a file of no bytes with none on the lane, keeps the order of the values, and a retry gets the first receipt', async () => {
    const { d, seen } = await stagedDeps()
    const dir = mkdtempSync(join(tmpdir(), 'send-values-'))
    const empty = join(dir, 'empty')
    const small = join(dir, 'notes')
    writeFileSync(empty, '')
    writeFileSync(small, 'some notes')
    const values = [await valueOfFile(empty, () => new Error('changed')), await valueOfFile(small, () => new Error('changed')), valueOfBytes(Buffer.from('"inline"'))]
    const request = { send: 'snd_1', method: 'orchestrator.send' }
    await expect(sendWithValues(values, request, d, new AbortController().signal)).resolves.toEqual(OK)
    // The empty file was held once its digest was checked; only the other two went on the lane, in order.
    expect(seen.puts).toBe(2)
    expect(seen.bytes.map((bytes) => bytes.toString())).toEqual(['', 'some notes', '"inline"'])
    // The same request again: the first receipt, nothing sent, no second call.
    await expect(sendWithValues(values, request, d, new AbortController().signal)).resolves.toEqual(OK)
    expect(seen).toMatchObject({ puts: 2, calls: 1 })
    rmSync(dir, { recursive: true, force: true })
  }, 120_000)

  it('ends without the message when the file changes size before its bytes go', async () => {
    const { d, seen } = await stagedDeps()
    const dir = mkdtempSync(join(tmpdir(), 'send-values-'))
    const path = join(dir, 'clip')
    writeFileSync(path, Buffer.alloc(3 * 1024 * 1024, 1))
    const value = await valueOfFile(path, () => new DomainRpcError('bot_attachment_refused', 'clip changed while it was sent.'))
    writeFileSync(path, Buffer.alloc(1024, 1))
    await expect(sendWithValues([value], { send: 'snd_2', method: 'orchestrator.send' }, d, new AbortController().signal)).rejects.toMatchObject({ code: 'bot_attachment_refused' })
    expect(seen.calls).toBe(0)
    rmSync(dir, { recursive: true, force: true })
  }, 120_000)

  it('sends no byte of a file written or replaced at the same size after its digest, before its bytes go or between them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'send-values-'))
    const path = join(dir, 'clip')
    const changed = () => new DomainRpcError('bot_attachment_refused', 'clip changed while it was sent.')
    // Each row changes the file to other bytes of the same size: in place, or a new file put in its place with its
    // write time set back to the old one's.
    const rows: Array<[string, () => void]> = [
      ['written in place', () => writeFileSync(path, Buffer.alloc(2 * SEND_READ_BYTES, 2))],
      ['replaced, times set back', () => {
        const before = statSync(path)
        writeFileSync(join(dir, 'other'), Buffer.alloc(2 * SEND_READ_BYTES, 3))
        renameSync(join(dir, 'other'), path)
        utimesSync(path, before.atime, before.mtime)
      }]
    ]
    for (const [label, change] of rows) {
      for (const when of ['before', 'between'] as const) {
        writeFileSync(path, Buffer.alloc(2 * SEND_READ_BYTES, 1))
        const value = await valueOfFile(path, changed)
        // Unchanged, a range reads; changed, the next one is refused.
        if (when === 'between') expect(Buffer.from(await value.range!(0, SEND_READ_BYTES)).equals(Buffer.alloc(SEND_READ_BYTES, 1))).toBe(true)
        change()
        await expect(value.range!(SEND_READ_BYTES, 2 * SEND_READ_BYTES), `${label}, ${when}`).rejects.toMatchObject({ code: 'bot_attachment_refused' })
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it('takes a value over 25 MiB only where the caller allows it, and only read a range at a time', async () => {
    const big = { size: ROUTED_STAGE_ITEM_BYTES + 1, blob: `blb_${'0'.repeat(64)}` as never, read: () => Promise.reject(new Error('read')) }
    const ranged = { ...big, range: () => Promise.reject(new Error('range')) }
    const d = deps({ delayMs: 1, stallMs: 1_000 })
    const signal = new AbortController().signal
    const request = { send: 'snd_3', method: 'orchestrator.send' }
    await expect(sendWithValues([ranged], request, d, signal)).rejects.toMatchObject({ code: 'too_large' })
    await expect(sendWithValues([big], request, d, signal, { item: 2 * ROUTED_STAGE_ITEM_BYTES })).rejects.toMatchObject({ code: 'too_large' })
    expect(d.calls).toEqual([])
  })
})
