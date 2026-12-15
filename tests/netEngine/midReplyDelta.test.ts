/**
 * A reader that catches up on a thread whose reply is still streaming is sent the reply's latest delta, after
 * everything the stream stored. A snapshot stored while the replay drained is older than that text: sent after it,
 * the reader would apply the old snapshot over the newer text.
 */
import { describe, expect, it, vi } from 'vitest'
import { newId, type NodeId, type StreamId } from '../../src/shared/net'
import { EngineHost } from '../../src/mms/netEngine/session/host'
import { Channel } from '../../src/mms/netEngine/session/transport'
import { fakeLink, helloFirst } from './fakeLink'

function owner(store: object, latest: Array<{ data: unknown; key: string }>) {
  const caller = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: newId('node') as NodeId, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  helloFirst(link.outbound)
  new EngineHost(link.inbound, {
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Owner',
    assertReadable: () => undefined,
    latestDeltas: () => latest,
    store
  } as never)
  const subscribe = (stream: StreamId) => {
    const channel = new Channel(link.outbound.open('mousse.sub'))
    channel.onMessage(() => undefined)
    channel.send({ t: 'subscribe', stream, after: { epoch: 1, seq: 0 } })
  }
  const sent = () => link.crossed.filter((m) => m.from === 'owner' && m.label !== 'mousse.hello').map((m) => String(m.header.t))
  return { subscribe, sent }
}

const record = (epoch: number, seq: number) => ({
  epoch,
  seq,
  recvTs: 0,
  envelope: new Uint8Array([1]),
  sig: new Uint8Array([2])
})
const reply = [{ key: 'message:m1', data: { type: 'thread.message-updated', data: { message: { content: 'Hello wor' } } } }]

describe('a reader that catches up mid-reply', () => {
  it('gets the reply so far right after it caught up', async () => {
    const store = {
      snapshotReason: () => undefined,
      head: () => ({ epoch: 1, seq: 1 }),
      read: () => ({ records: [record(1, 1)] })
    }
    const o = owner(store, reply)
    o.subscribe(newId('str') as StreamId)
    await vi.waitFor(() => expect(o.sent()).toEqual(['subscribed', 'records', 'caughtUp', 'delta']))
  })

  it('a snapshot stored while the replay drained goes first, and the older-than-reply delta is not sent over it', async () => {
    let head = { epoch: 1, seq: 1 }
    const store = {
      snapshotReason: () => undefined,
      head: () => head,
      read: () => {
        // The last replay page leaves, and a fresh snapshot is stored meanwhile (a new epoch).
        const page = { records: [record(1, 1)] }
        head = { epoch: 2, seq: 1 }
        return page
      }
    }
    const o = owner(store, reply)
    o.subscribe(newId('str') as StreamId)
    await vi.waitFor(() => expect(o.sent()).toContain('snapshotRequired'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(o.sent()).toEqual(['subscribed', 'records', 'caughtUp', 'snapshotRequired'])
  })
})
