/**
 * A paged routed reply (a picture, a file, a long history page) is read whole on the bulk lane (`mousse.blob`
 * `{ t: 'reply', id }`) from a computer that says `replyBlob` in `net.info`: one stream, not a `routed.page` call per
 * 45 KiB. A computer that does not say so, or whose bulk read fails, is read in pages as before; a result it no longer
 * holds is "expired" either way.
 *
 * The calls go through a real `RoutedClient` and `EngineClient` over a fake link to a real `EngineHost`, whose held
 * replies are a real `ReplyPages`.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { ROUTED_METHODS, ROUTED_REPLY_BLOB_VERSION, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { ReplyPages, readPagedReply } from '../../../../src/mms/bridge/routed/pages'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost, type HeldReplyRead } from '../../../../src/mms/netEngine/session/host'
import { acceptHello, fakeLink, helloFirst } from '../../../netEngine/fakeLink'
import { engineLimits } from '../../../../src/mms/netEngine/limits'
import { encodeMessage } from '../../../../src/mms/netEngine/session/frame'
import { Channel, type EngineStream } from '../../../../src/mms/netEngine/session/transport'
import { cleanupAll, linked } from './routerFixture'
import { BOT_FILE_BLOB_VERSION } from '../../../../src/shared/bots/personal/remoteFiles'

afterAll(cleanupAll)

const versions = Object.fromEntries(Object.entries(ROUTED_METHODS).map(([method, row]) => [method, row.version]))
/** A picture of about 1 MiB as a thread reply image answers it: far more than one RPC reply carries. */
const picture = { mime: 'image/png', dataB64: Buffer.alloc(1024 * 1024, 7).toString('base64') }

/**
 * A computer that answers `thread.replyImage` with a paged reply. `blob`: it says `replyBlob` in `net.info`;
 * `serves`: its host reads a held reply whole (`heldReply`); `forget`: it lets go of every held reply before it is read.
 */
function computer(options: { blob: boolean; serves: boolean; forget?: boolean; blockedAfterFirst?: boolean }) {
  const caller = newId('node') as NodeId
  const node = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: node, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const pages = new ReplyPages({ now: () => Date.now() })
  const dispatched: string[] = []
  new EngineHost(link.inbound, {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    store: {},
    ...(options.serves
      ? {
          // As the owner's Bridge serves it: its checks again before each chunk.
          heldReply: (who: { node: NodeId }, id: string) => {
            const read = pages.read(who.node, id)
            if (!read) return undefined
            return {
              bytes: read.bytes,
              check: () => {
                // Blocked once the stream has started: every later check refuses, as `routed.page`'s would.
                if (options.blockedAfterFirst) throw new NetError('forbidden')
                if (!read.held()) throw new NetError('stream_unknown')
              },
              release: read.release
            }
          }
        }
      : {}),
    rpc: {
      dispatch: async (method: string, params: { id: string; index: number }) => {
        dispatched.push(method)
        if (method === 'net.info')
          return { routed: versions, ...(options.blob ? { replyBlob: ROUTED_REPLY_BLOB_VERSION } : {}) }
        if (method === 'routed.thread.replyImage') {
          const paged = pages.hold(caller, { ok: true, result: picture } satisfies RoutedReply)
          if (options.forget) pages.dropCaller(caller)
          return { ok: true, paged }
        }
        if (method === 'routed.page') {
          const page = pages.page(caller, params.id, params.index)
          return page
            ? { ok: true, result: page }
            : { ok: false, error: { code: 'page_expired', message: 'That result is no longer held. Ask for it again.' } }
        }
        throw new NetError('forbidden')
      },
      result: async () => null,
      cancel: async () => undefined
    }
  } as never)
  helloFirst(link.outbound)
  const session = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
  const routed = new RoutedClient({
    session: () => session,
    changed: () => new Promise(() => undefined),
    computer: () => ({ node, name: 'ANIMATRIX' }),
    signal: new AbortController().signal
  })
  const read = () => routed.call(node, 'thread.replyImage', { threadId: 't1', messageId: 'm1', src: 'C:\\shot.png' })
  const blobStreams = () => link.crossed.filter((message) => message.from === 'caller' && message.label === 'mousse.blob')
  return { read, dispatched, blobStreams, session, pages, caller }
}

describe('a paged reply from a computer that reads it whole on the bulk lane', () => {
  it('comes as one stream, with no page calls, and is the same reply', async () => {
    const c = computer({ blob: true, serves: true })
    expect(await c.read()).toEqual(picture)
    expect(c.dispatched.filter((method) => method === 'routed.page')).toEqual([])
    expect(c.blobStreams().map((message) => message.header)).toEqual([{ t: 'reply', id: expect.any(String) }])
  })

  it('is read in pages from a computer that does not say it serves that', async () => {
    const c = computer({ blob: false, serves: true })
    expect(await c.read()).toEqual(picture)
    expect(c.blobStreams()).toEqual([])
    // About 1.33 MiB of JSON in 45 KiB pages.
    expect(c.dispatched.filter((method) => method === 'routed.page').length).toBeGreaterThan(25)
  })

  it('is read in pages when the bulk read is refused there', async () => {
    const c = computer({ blob: true, serves: false })
    expect(await c.read()).toEqual(picture)
    expect(c.blobStreams()).toHaveLength(1)
    expect(c.dispatched.filter((method) => method === 'routed.page').length).toBeGreaterThan(25)
  })

  it('says the answer expired when the computer no longer holds it', async () => {
    const c = computer({ blob: true, serves: true, forget: true })
    await expect(c.read()).rejects.toMatchObject({ code: 'result_expired' })
  })
})

describe('the bulk read of a held reply', () => {
  it('reads only the caller’s own result, and refuses an id it does not hold', async () => {
    const c = computer({ blob: true, serves: true })
    const mine = c.pages.hold(c.caller, { ok: true, result: 'x'.repeat(100_000) })
    const theirs = c.pages.hold('nod_someoneelse' as NodeId, { ok: true, result: 'y'.repeat(100_000) })
    const bytes = await c.session.getHeldReply(mine.id, mine.bytes)
    expect(bytes.byteLength).toBe(mine.bytes)
    await expect(c.session.getHeldReply(theirs.id, theirs.bytes)).rejects.toMatchObject({ code: 'stream_unknown' })
    await expect(c.session.getHeldReply('never-issued', 100)).rejects.toMatchObject({ code: 'stream_unknown' })
  })

  it('stops when the device is blocked while it streams, and sends nothing more', async () => {
    const c = computer({ blob: true, serves: true, blockedAfterFirst: true })
    const held = c.pages.hold(c.caller, { ok: true, result: 'b'.repeat(1024 * 1024) })
    await expect(c.session.getHeldReply(held.id, held.bytes)).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('is refused by the caller when the owner says another length than the paged reply', async () => {
    const c = computer({ blob: true, serves: true })
    const held = c.pages.hold(c.caller, { ok: true, result: 'l'.repeat(100_000) })
    await expect(c.session.getHeldReply(held.id, held.bytes - 1)).rejects.toMatchObject({ code: 'bad_request' })
    await expect(c.session.getHeldReply(held.id, 64 * 1024 * 1024)).rejects.toMatchObject({ code: 'bad_request' })
    expect((await c.session.getHeldReply(held.id, held.bytes)).byteLength).toBe(held.bytes)
  })

  it('lets a caller have two under way, refuses a third busy, and frees the room when one ends', () => {
    const pages = new ReplyPages({ now: () => 0 })
    const node = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa' as NodeId
    const ids = [1, 2, 3].map(() => pages.hold(node, { ok: true, result: 'r'.repeat(70_000) }).id)
    const first = pages.read(node, ids[0])!
    pages.read(node, ids[1])
    expect(() => pages.read(node, ids[2])).toThrow(expect.objectContaining({ code: 'rate_limited' }))
    // Another computer is not held back by it.
    const other = pages.hold('nod_other' as NodeId, { ok: true, result: 'o' })
    expect(pages.read('nod_other' as NodeId, other.id)).toBeDefined()
    first.release()
    first.release()
    expect(pages.read(node, ids[2])).toBeDefined()
    expect(() => pages.read(node, ids[0])).toThrow(expect.objectContaining({ code: 'rate_limited' }))
  })

  it('keeps a result let go while it is read whole counted until the read ends', () => {
    const pages = new ReplyPages({ now: () => 0 })
    const node = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa' as NodeId
    const MIB = 1024 * 1024
    const first = pages.hold(node, { ok: true, result: 'a'.repeat(20 * MIB) })
    const read = pages.read(node, first.id)!
    // A newer result pushes the first out of what is held, but its read still has its bytes: they still count, so a
    // second 20 MiB does not fit the caller's 32 MiB and is refused busy.
    expect(() => pages.hold(node, { ok: true, result: 'b'.repeat(20 * MIB) })).toThrow(expect.objectContaining({ code: 'rate_limited' }))
    expect(read.held()).toBe(false)
    expect(pages.heldBytes()).toBe(first.bytes)
    read.release()
    expect(pages.heldBytes()).toBe(0)
    const second = pages.hold(node, { ok: true, result: 'b'.repeat(20 * MIB) })
    expect(pages.heldBytes()).toBe(second.bytes)
  })

  it('is refused by the caller as soon as the owner sends more than it said', async () => {
    const caller = newId('node') as NodeId
    const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
    // An owner that says 100,000 bytes and sends three 60 KiB chunks, never `done`.
    link.inbound.onStream((stream) => {
      const channel = new Channel(stream)
      channel.onMessage(() => {
        channel.send({ t: 'blob', bytes: 100_000 })
        for (let chunk = 0; chunk < 3; chunk += 1) {
          if (!channel.isOpen()) return
          channel.send({ t: 'bytes' }, [new Uint8Array(60 * 1024)])
        }
      })
    })
    helloFirst(link.outbound)
    const session = new EngineClient(link.outbound, { store: {} as never, verify: () => undefined })
    // Refused at the second chunk, which goes past 100,000, not at the end: no `done` ever comes, and the read would
    // otherwise wait out its two minutes.
    const started = Date.now()
    await expect(session.getHeldReply('r1', 100_000)).rejects.toMatchObject({ code: 'bad_request' })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('is checked against the paged reply’s length and hash, and a cancel is not retried in pages', async () => {
    const pages = new ReplyPages({ now: () => 0 })
    const node = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa' as NodeId
    const paged = pages.hold(node, { ok: true, result: 'z'.repeat(100_000) })
    const fetchPage = async (id: string, index: number) => pages.page(node, id, index)!
    const whole = pages.whole(node, paged.id)!
    await expect(readPagedReply(paged, fetchPage, async () => whole)).resolves.toEqual({ ok: true, result: 'z'.repeat(100_000) })
    const flipped = Buffer.from(whole)
    flipped[50] ^= 0xff
    await expect(readPagedReply(paged, fetchPage, async () => flipped)).rejects.toMatchObject({ code: 'bad_request' })
    await expect(readPagedReply(paged, fetchPage, async () => whole.subarray(1))).rejects.toMatchObject({ code: 'bad_request' })
    let paged_ = 0
    const counted = async (id: string, index: number) => (paged_ += 1, fetchPage(id, index))
    await expect(readPagedReply(paged, counted, async () => { throw new NetError('cancelled') })).rejects.toMatchObject({ code: 'cancelled' })
    expect(paged_).toBe(0)
    // Any other failure of the bulk read is read in pages.
    await expect(readPagedReply(paged, counted, async () => { throw new NetError('bad_request') })).resolves.toMatchObject({ ok: true })
    expect(paged_).toBe(paged.pages)
  })
})

describe('a computer of the user’s', () => {
  it('says in net.info that it reads a paged reply whole, and hands one over only to a device that may read pages', async () => {
    const t = await linked()
    const info = (await t.caller.net.session(t.node).rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 15_000 })) as { replyBlob?: unknown; botFileBlob?: unknown }
    expect(info.replyBlob).toBe(ROUTED_REPLY_BLOB_VERSION)
    // And that a bot's file may be read whole (tests/net/bridge/remote/botFileBlob.test.ts).
    expect(info.botFileBlob).toBe(BOT_FILE_BLOB_VERSION)
    const bridge = t.owner.bridge as unknown as { heldReply(caller: unknown, id: string): HeldReplyRead | undefined }
    // The device as the owner's session with it knows it.
    const peer = (t.owner.net.session(t.callerNode as NodeId) as unknown as { peer: unknown }).peer
    const held = t.insideOwner.routes.pages.hold(t.callerNode as NodeId, { ok: true, result: 'p'.repeat(100_000) })
    const read = bridge.heldReply(peer, held.id)!
    expect(read.bytes.byteLength).toBe(held.bytes)
    read.check()
    // A blocked device reads nothing, held or not, and a read under way stops at its next check.
    await t.owner.net.request('bridge.policy', { node: t.callerNode, blocked: true })
    expect(() => read.check()).toThrow(expect.objectContaining({ code: 'forbidden' }))
    read.release()
    expect(() => bridge.heldReply(peer, held.id)).toThrow(expect.objectContaining({ code: 'forbidden' }))
  }, 120_000)
})

describe('a reader that stops taking bytes', () => {
  it('has its read ended when the caller’s own would give up, and the read released', async () => {
    vi.useFakeTimers()
    try {
      const { blobDeadlineMs } = engineLimits()
      let data: (bytes: Uint8Array) => void = () => undefined
      const reset = vi.fn()
      const stream: EngineStream = {
        label: 'mousse.blob',
        write: () => undefined,
        end: () => undefined,
        reset,
        // It never takes more.
        ready: () => new Promise<void>(() => undefined),
        onData: (listener) => void (data = listener),
        onEnd: () => undefined
      }
      let accept: (stream: EngineStream) => void = () => undefined
      const release = vi.fn()
      new EngineHost({ id: '1', peer: 'node', direction: 'inbound', onStream: (listener: typeof accept) => void (accept = listener), onClose: () => undefined } as never, {
        caller: () => ({}) as never,
        name: () => 'Owner',
        heldReply: () => ({ bytes: new Uint8Array(1024 * 1024), check: () => undefined, release })
      } as never)
      acceptHello(accept)
      accept(stream)
      data(encodeMessage({ t: 'reply', id: 'r1' }))
      await vi.advanceTimersByTimeAsync(blobDeadlineMs - 1)
      expect(reset).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(reset).toHaveBeenCalledWith('deadline_exceeded')
      expect(release).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})
