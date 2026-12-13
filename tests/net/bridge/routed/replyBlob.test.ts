/**
 * A paged routed reply (a picture, a file, a long history page) is read whole on the bulk lane (`mousse.blob`
 * `{ t: 'reply', id }`) from a computer that says `replyBlob` in `net.info`: one stream, not a `routed.page` call per
 * 45 KiB. A computer that does not say so, or whose bulk read fails, is read in pages as before; a result it no longer
 * holds is "expired" either way.
 *
 * The calls go through a real `RoutedClient` and `EngineClient` over a fake link to a real `EngineHost`, whose held
 * replies are a real `ReplyPages`.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { ROUTED_METHODS, ROUTED_REPLY_BLOB_VERSION, type RoutedReply } from '../../../../src/shared/bridge/routed'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { ReplyPages, readPagedReply } from '../../../../src/mms/bridge/routed/pages'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { fakeLink } from '../../../netEngine/fakeLink'
import { cleanupAll, linked } from './routerFixture'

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
  let asked = 0
  new EngineHost(link.inbound, {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    store: {},
    ...(options.serves
      ? {
          heldReply: (who: { node: NodeId }, id: string) => {
            // Blocked once the stream has started: every later check refuses, as `routed.page`'s would.
            if (options.blockedAfterFirst && (asked += 1) > 1) throw new NetError('forbidden')
            return pages.whole(who.node, id)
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
    const bytes = await c.session.getHeldReply(mine.id)
    expect(bytes.byteLength).toBe(mine.bytes)
    await expect(c.session.getHeldReply(theirs.id)).rejects.toMatchObject({ code: 'stream_unknown' })
    await expect(c.session.getHeldReply('never-issued')).rejects.toMatchObject({ code: 'stream_unknown' })
  })

  it('stops when the device is blocked while it streams, and sends nothing more', async () => {
    const c = computer({ blob: true, serves: true, blockedAfterFirst: true })
    const held = c.pages.hold(c.caller, { ok: true, result: 'b'.repeat(1024 * 1024) })
    await expect(c.session.getHeldReply(held.id)).rejects.toMatchObject({ code: 'forbidden' })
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
    const info = (await t.caller.net.session(t.node).rpc('net.info', {}, { id: newId('rpc'), deadlineMs: 15_000 })) as { replyBlob?: unknown }
    expect(info.replyBlob).toBe(ROUTED_REPLY_BLOB_VERSION)
    const bridge = t.owner.bridge as unknown as { heldReply(caller: unknown, id: string): Uint8Array | undefined }
    // The device as the owner's session with it knows it.
    const peer = (t.owner.net.session(t.callerNode as NodeId) as unknown as { peer: unknown }).peer
    const held = t.insideOwner.routes.pages.hold(t.callerNode as NodeId, { ok: true, result: 'p'.repeat(100_000) })
    expect(bridge.heldReply(peer, held.id)?.byteLength).toBe(held.bytes)
    // A blocked device reads nothing, held or not.
    await t.owner.net.request('bridge.policy', { node: t.callerNode, blocked: true })
    expect(() => bridge.heldReply(peer, held.id)).toThrow(expect.objectContaining({ code: 'forbidden' }))
  }, 120_000)
})
