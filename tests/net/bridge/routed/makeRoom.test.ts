/**
 * A private thread stream is a display cache its reader can open again, so a full quota closes one and tells its
 * reader, rather than refusing the open. A phone that moves through many threads is never refused.
 *
 * Who reads what, as the inputs here:
 * - a phone already shipped: subscribes to the thread on screen and keeps the ones it left subscribed for a while
 *   (warm), never closes any; some of its threads run a turn;
 * - a second computer that keeps one thread open and read throughout;
 * - a computer whose subscription is still receiving its snapshot (read, not caught up);
 * - a computer holding many streams it does not read;
 * - a stream opened moments ago, before its reader subscribed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PRIVATE_STREAM_QUOTA, PRIVATE_THREAD_STREAMS_TOTAL } from '../../../../src/mms/bridge/remote/privateStreams'
import type { RoutedStreamOpened } from '../../../../src/shared/bridge/routed'
import { newId, type NodeId, type StreamId } from '../../../../src/shared/net'
import { cleanup } from '../hub/fixture'
import { routedOwner, testClock } from './routedFixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
})

/** Subscriptions as the engine hosts see them: `caught` are caught up, `reading` have not ended (caught up or not). */
function readers() {
  const caught = new Set<StreamId>()
  const reading = new Set<StreamId>()
  const ended: StreamId[] = []
  return {
    caught,
    reading,
    ended,
    subscribe(stream: StreamId, caughtUp = true) {
      reading.add(stream)
      if (caughtUp) caught.add(stream)
    },
    unsubscribe(stream: StreamId) {
      reading.delete(stream)
      caught.delete(stream)
    },
    options: {
      isSubscribed: (stream: StreamId) => caught.has(stream),
      isRead: (stream: StreamId) => reading.has(stream),
      // As the Bridge service: the reader's subscription ends.
      onEvicted: (stream: StreamId) => {
        ended.push(stream)
        reading.delete(stream)
        caught.delete(stream)
      },
      ended: (stream: StreamId) => {
        ended.push(stream)
        reading.delete(stream)
        caught.delete(stream)
      }
    }
  }
}

describe('making room for a private thread stream', () => {
  it('lets a shipped phone open 40 threads without closing any, and never refuses a computer that reads its streams', async () => {
    const clock = testClock()
    const subs = readers()
    const running = new Set<string>()
    const { ok, thread, adapter, f } = await routedOwner({
      clock,
      streams: { ...subs.options, isTurnActive: (threadId: string) => running.has(threadId) }
    })
    const phone = f.callerNode
    const threads = Array.from({ length: 40 }, (_, i) => thread(`T${i}`))
    // Some threads run a turn the whole time, the last one among them.
    for (const [i, t] of threads.entries()) if (i % 5 === 0 || i === 39) running.add(t.id)

    // A second computer keeps one thread open and caught up; a third is still receiving its snapshot.
    const [second, third, idle] = [newId('node'), newId('node'), newId('node')] as NodeId[]
    const kept = adapter!.openPrivate({ reader: second, kind: 'thread', subject: threads[0].id })
    subs.subscribe(kept.id)
    const loading = adapter!.openPrivate({ reader: third, kind: 'thread', subject: threads[1].id })
    subs.subscribe(loading.id, false)
    // A fourth holds streams it does not read, so the computers together are at their total.
    const unreadElsewhere = threads.slice(2, 16).map((t) => adapter!.openPrivate({ reader: idle, kind: 'thread', subject: t.id }).id)
    clock.advance(6_000)

    const opened: StreamId[] = []
    for (const t of threads) {
      const reply = (await ok('stream.open', { kind: 'thread', threadId: t.id })) as RoutedStreamOpened
      const stream = (reply.descriptor as { id: StreamId }).id
      opened.push(stream)
      // The thread on screen and the four left last stay subscribed (warm); older ones lapse.
      subs.subscribe(stream)
      if (opened.length > 5) subs.unsubscribe(opened[opened.length - 6])
      clock.advance(6_000)
      // The second computer opens its thread again now and then, and is never refused.
      if (opened.length % 10 === 0)
        expect(adapter!.openPrivate({ reader: second, kind: 'thread', subject: threads[0].id }).id).toBe(kept.id)
    }

    // The phone holds no more than its quota, and every stream it lost was ended for it.
    const held = threads.filter((t) => adapter!.privateHead(phone, t.id))
    expect(held.length).toBeLessThanOrEqual(PRIVATE_STREAM_QUOTA.thread)
    for (const [i, stream] of opened.entries())
      if (!adapter!.privateHead(phone, threads[i].id)) expect(subs.ended).toContain(stream)
    // The streams it still reads are open.
    for (const t of threads.slice(-5)) expect(adapter!.privateHead(phone, t.id)).toBeDefined()
    // The other computers' read streams were never touched; unread ones made room.
    expect(adapter!.privateAccess(kept.id)).toMatchObject({ open: true })
    expect(adapter!.privateAccess(loading.id)).toMatchObject({ open: true })
    expect(subs.ended).not.toContain(kept.id)
    expect(subs.ended).not.toContain(loading.id)

    // The last thread's reply still streams to the phone.
    const last = threads[39]
    const before = adapter!.privateHead(phone, last.id)!
    f.mms.orchestrator.emit('thread-messages', {
      threadId: last.id,
      messages: [{ id: 'm-1', role: 'assistant', content: 'still writing', timestamp: new Date().toISOString() }]
    })
    expect(adapter!.privateHead(phone, last.id)!.seq).toBeGreaterThan(before.seq)

    // At the total, a new computer is let in by closing a stream another computer does not read.
    expect(adapter!.privateAccess(kept.id)).toMatchObject({ open: true })
    const newcomer = newId('node')
    expect(() => adapter!.openPrivate({ reader: newcomer, kind: 'thread', subject: threads[20].id })).not.toThrow()
    expect(subs.ended.filter((stream) => unreadElsewhere.includes(stream))).toHaveLength(1)
    expect(subs.ended).not.toContain(kept.id)
    expect(subs.ended).not.toContain(loading.id)
  }, 180_000)

  it('closes the device’s unread streams with no turn first, then those with one, then the read stream it opened longest ago', async () => {
    const clock = testClock()
    const subs = readers()
    const running = new Set<string>()
    const { thread, adapter } = await routedOwner({
      clock,
      streams: { ...subs.options, isTurnActive: (threadId: string) => running.has(threadId) }
    })
    const reader = newId('node')
    const threads = Array.from({ length: 20 }, (_, i) => thread(`T${i}`))
    const streams = threads
      .slice(0, 16)
      .map((t) => adapter!.openPrivate({ reader, kind: 'thread', subject: t.id }).id)
    // Read: all but 2, 3 and 4. Unread with a turn: 2. Unread without one: 3, then 4 (opened later).
    for (const [i, stream] of streams.entries()) if (![2, 3, 4].includes(i)) subs.subscribe(stream)
    running.add(threads[2].id)
    // Opening 0 again makes it the most recently opened.
    adapter!.openPrivate({ reader, kind: 'thread', subject: threads[0].id })
    clock.advance(6_000)

    for (const t of threads.slice(16, 20)) {
      adapter!.openPrivate({ reader, kind: 'thread', subject: t.id })
      subs.subscribe(adapter!.privateHead(reader, t.id)!.stream)
      clock.advance(6_000)
    }
    // 3 and 4 (no turn) went first, then 2 (its turn runs on), then the read stream opened longest ago: 1, not 0.
    expect(subs.ended).toEqual([streams[3], streams[4], streams[2], streams[1]])
    expect(running.has(threads[2].id)).toBe(true)
  }, 120_000)

  it('counts a stream opened moments ago as read, and refuses only when every stream is read by another computer', async () => {
    const clock = testClock()
    const subs = readers()
    const { thread, adapter } = await routedOwner({ clock, streams: subs.options })
    const threads = Array.from({ length: PRIVATE_THREAD_STREAMS_TOTAL + 1 }, (_, i) => thread(`T${i}`))
    const [a, b, c] = [newId('node'), newId('node'), newId('node')] as NodeId[]
    // Two computers hold 16 each, not subscribed yet: within five seconds of opening they still count as read.
    for (const t of threads.slice(0, 16)) adapter!.openPrivate({ reader: a, kind: 'thread', subject: t.id })
    for (const t of threads.slice(16, 32)) adapter!.openPrivate({ reader: b, kind: 'thread', subject: t.id })
    expect(() => adapter!.openPrivate({ reader: c, kind: 'thread', subject: threads[32].id })).toThrow(
      expect.objectContaining({ code: 'rate_limited' })
    )
    expect(subs.ended).toEqual([])
    // Once they are read for real, still refused; b stops reading one, and it makes room.
    clock.advance(6_000)
    for (const t of threads.slice(0, 32)) {
      const owner = threads.indexOf(t) < 16 ? a : b
      subs.subscribe(adapter!.privateHead(owner, t.id)!.stream)
    }
    expect(() => adapter!.openPrivate({ reader: c, kind: 'thread', subject: threads[32].id })).toThrow(
      expect.objectContaining({ code: 'rate_limited' })
    )
    const dropped = adapter!.privateHead(b, threads[20].id)!.stream
    subs.unsubscribe(dropped)
    expect(() => adapter!.openPrivate({ reader: c, kind: 'thread', subject: threads[32].id })).not.toThrow()
    expect(subs.ended).toEqual([dropped])
  }, 120_000)

  it('counts opens still being prepared, shares one preparation between duplicate opens, and ends a closed stream for its reader', async () => {
    const clock = testClock()
    const subs = readers()
    const { thread, adapter, ok } = await routedOwner({ clock, streams: subs.options })
    const reader = newId('node')
    const threads = Array.from({ length: 17 }, (_, i) => thread(`T${i}`))
    for (const t of threads.slice(0, 15)) {
      subs.subscribe(adapter!.openPrivate({ reader, kind: 'thread', subject: t.id }).id)
    }
    clock.advance(6_000)
    // Two opens of thread 15 at once share one read, and count once.
    const source = (adapter as unknown as { options: { source: { warm(key: string): Promise<void> } } }).options.source
    const warm = vi.spyOn(source, 'warm')
    const spec = { reader, kind: 'thread' as const, subject: threads[15].id }
    // The first caller is no longer allowed once the read is done; the second still is, and still gets the stream.
    const first = adapter!.openPrivateWarm(spec, () => {
      throw new Error('no longer allowed')
    })
    const second = adapter!.openPrivateWarm(spec, () => undefined)
    expect(warm).toHaveBeenCalledTimes(1)
    // While it is prepared, the device is at its quota: thread 16 makes room by closing its oldest read stream.
    adapter!.openPrivate({ reader, kind: 'thread', subject: threads[16].id })
    expect(subs.ended).toHaveLength(1)
    await expect(first).rejects.toThrow('no longer allowed')
    expect((await second).id).toBe(adapter!.privateHead(reader, threads[15].id)!.stream)

    // A close from the reader ends what it was subscribed to.
    const closing = (await ok('stream.open', { kind: 'thread', threadId: threads[3].id })) as RoutedStreamOpened
    const stream = (closing.descriptor as { id: StreamId }).id
    subs.subscribe(stream)
    await ok('stream.close', { kind: 'thread', threadId: threads[3].id })
    expect(subs.ended).toContain(stream)
  }, 120_000)

  it('at the total, closes the opening computer’s own unread stream when every other computer reads all it holds', async () => {
    const clock = testClock()
    const subs = readers()
    const { thread, adapter } = await routedOwner({ clock, streams: subs.options })
    const threads = Array.from({ length: 33 }, (_, i) => thread(`T${i}`))
    const [a, b, c] = [newId('node'), newId('node'), newId('node')] as NodeId[]
    const mine = adapter!.openPrivate({ reader: a, kind: 'thread', subject: threads[0].id }).id
    for (const [i, t] of threads.slice(1, 32).entries())
      subs.subscribe(adapter!.openPrivate({ reader: i < 16 ? b : c, kind: 'thread', subject: t.id }).id)
    clock.advance(6_000)
    expect(() => adapter!.openPrivate({ reader: a, kind: 'thread', subject: threads[32].id })).not.toThrow()
    expect(subs.ended).toEqual([mine])
  }, 120_000)

  it('never opens a stream closed while it was being prepared, and lets an open sent after the close through', async () => {
    const clock = testClock()
    const subs = readers()
    const { thread, adapter } = await routedOwner({ clock, streams: subs.options })
    const source = (adapter as unknown as { options: { source: { warm(key: string): Promise<void> } } }).options.source
    const reads: Array<() => void> = []
    vi.spyOn(source, 'warm').mockImplementation(() => new Promise<void>((resolve) => reads.push(resolve)))
    const reader = newId('node')
    const spec = { reader, kind: 'thread' as const, subject: thread('T').id }

    // Closed while the read runs; an open sent after the close gets a read of its own and the stream.
    const before = adapter!.openPrivateWarm(spec)
    adapter!.closePrivate({ reader })
    const after = adapter!.openPrivateWarm(spec)
    expect(reads).toHaveLength(2)
    reads.forEach((resolve) => resolve())
    await expect(before).rejects.toMatchObject({ code: 'cancelled' })
    expect((await after).id).toBe(adapter!.privateHead(reader, spec.subject)!.stream)

    // Closed after the read is done but before the waiting open resumes: the stream stays closed.
    adapter!.closePrivate({ reader })
    reads.length = 0
    const late = adapter!.openPrivateWarm(spec)
    reads[0]()
    adapter!.closePrivate({ reader })
    await expect(late).rejects.toMatchObject({ code: 'cancelled' })
    expect(adapter!.privateHead(reader, spec.subject)).toBeUndefined()
  }, 120_000)
})
