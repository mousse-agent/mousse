/**
 * The client's path switch (§3.6) at the level of its streams: every subscription moves to the renewed
 * connection, including one opened while the others were being prepared there.
 */
import { describe, expect, it } from 'vitest'
import type { NodeId, StreamId } from '../../src/shared/net'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { encodeMessage, MessageReader } from '../../src/mms/netEngine/session/frame'
import type {
  EngineConnection,
  EngineLabel,
  EngineStream
} from '../../src/mms/netEngine/session/transport'

/** A connection whose streams the test answers: what this side wrote on each, and a way to reply. */
function connection(id: string) {
  const streams: Array<{
    headers: Array<Record<string, unknown>>
    reply(header: Record<string, unknown>): void
    /** Whether this side ended its half (FIN) or reset the stream: either gives its place back. */
    closed: boolean
  }> = []
  const closers: Array<(reason: string) => void> = []
  let open = true
  const conn: EngineConnection = {
    id,
    peer: 'node' as NodeId,
    direction: 'outbound',
    open(label: EngineLabel): EngineStream {
      const reader = new MessageReader()
      const headers: Array<Record<string, unknown>> = []
      let data: (bytes: Uint8Array) => void = () => undefined
      const ends: Array<(reason?: string) => void> = []
      const entry = { headers, reply: (header: Record<string, unknown>) => data(encodeMessage(header as never)), closed: false }
      streams.push(entry)
      return {
        label,
        write: (bytes) => void headers.push(...reader.push(bytes).map((message) => message.header)),
        end: () => void (entry.closed = true),
        reset: () => void (entry.closed = true),
        onData: (listener) => void (data = listener),
        onEnd: (listener) => void ends.push(listener)
      }
    },
    onStream: () => undefined,
    onClose: (listener) => void closers.push(listener),
    close: (reason) => {
      open = false
      for (const close of closers.splice(0)) close(reason)
    },
    isOpen: () => open
  }
  const subscribedTo = (stream: string) =>
    streams.find((s) => s.headers.some((h) => h.t === 'subscribe' && h.stream === stream))
  return { conn, streams, subscribedTo }
}

describe('path switch', () => {
  it('moves a subscription opened while the others were being prepared on the new path', async () => {
    const old = connection('1'),
      next = connection('2')
    const client = new EngineClient(old.conn, {
      store: { cursor: () => ({ epoch: 1, seq: 0 }) },
      verify: () => undefined
    } as never)
    const errors: string[] = []
    const handlers = (name: string) => ({
      onRecord: () => undefined,
      onCaughtUp: () => undefined,
      onSnapshotInstalled: () => undefined,
      onError: (code: string) => void errors.push(`${name} ${code}`)
    })
    const subscribed = { t: 'subscribed', head: { epoch: 1, seq: 0 }, replayThrough: 0 }
    client.subscribe('a' as StreamId, handlers('a'))
    const switching = client.switchTo(next.conn, 5_000)
    expect(next.subscribedTo('a')).toBeDefined()
    // Opened during the handoff: it starts on the old path.
    client.subscribe('b' as StreamId, handlers('b'))
    next.subscribedTo('a')!.reply(subscribed)
    await new Promise((resolve) => setImmediate(resolve))
    next.subscribedTo('b')?.reply(subscribed)
    await switching
    expect(client.connection).toBe(next.conn)
    expect(next.subscribedTo('b')).toBeDefined()
    // The old path closing ends neither subscription.
    old.conn.close('path_replaced')
    expect(errors).toEqual([])
  })

  it('ends the new path\'s stream of a subscription closed while it was being moved', async () => {
    const old = connection('1'),
      next = connection('2')
    const client = new EngineClient(old.conn, {
      store: { cursor: () => ({ epoch: 1, seq: 0 }) },
      verify: () => undefined
    } as never)
    const handlers = { onRecord: () => undefined, onCaughtUp: () => undefined, onSnapshotInstalled: () => undefined, onError: () => undefined }
    const a = client.subscribe('a' as StreamId, handlers)
    const switching = client.switchTo(next.conn, 5_000)
    // Its window closes the thread while the owner has not answered on the new path yet.
    a.close()
    next.subscribedTo('a')!.reply({ t: 'subscribed', head: { epoch: 1, seq: 0 }, replayThrough: 0 })
    await switching
    expect(client.connection).toBe(next.conn)
    // Nothing is left open on the new path: the place it took there is given back.
    expect(next.subscribedTo('a')!.closed).toBe(true)
  })

  it('ends every stream a failed switch opened on the new path, also one the owner answers after the failure', async () => {
    const old = connection('1'),
      next = connection('2')
    const client = new EngineClient(old.conn, {
      store: { cursor: () => ({ epoch: 1, seq: 0 }) },
      verify: () => undefined
    } as never)
    const handlers = { onRecord: () => undefined, onCaughtUp: () => undefined, onSnapshotInstalled: () => undefined, onError: () => undefined }
    client.subscribe('a' as StreamId, handlers)
    client.subscribe('b' as StreamId, handlers)
    const switching = client.switchTo(next.conn, 5_000).catch((error: unknown) => error)
    // The owner refuses one subscription on the new path: nothing moves.
    next.subscribedTo('a')!.reply({ t: 'error', error: { code: 'forbidden' } })
    await expect(switching).resolves.toMatchObject({ code: 'forbidden' })
    expect(client.connection).toBe(old.conn)
    // The other one's answer comes after: its stream there ends too.
    next.subscribedTo('b')!.reply({ t: 'subscribed', head: { epoch: 1, seq: 0 }, replayThrough: 0 })
    await new Promise((resolve) => setImmediate(resolve))
    expect(next.streams.map((stream) => stream.closed)).toEqual([true, true])
  })
})
