import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { decodeEnvelope } from '../../../../src/mms/net/sync/codec'
import { systemClock } from '../../../../src/mms/net/clock'
import { ThreadStreamAdapter, type ThreadSourceEvent } from '../../../../src/mms/bridge/remote'

// A large snapshot the source sends is stored across turns of the event loop. What must hold:
// - timers run while it is stored (it pauses at least once);
// - its records stay begin, chunks 0..n-1, end, with nothing between them, and an event sent meanwhile follows the end;
// - a reader opening the stream mid-way is served it whole;
// - a closed adapter stores nothing more of it.

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
})

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
/** About 6 MiB as canonical JSON: some 190 chunks of 32 KiB. */
const large = (): unknown => ({ text: 'x'.repeat(6 * 1024 * 1024) })

interface Seen {
  type: string
  index?: number
  eventType?: string
}

async function setup(initial: () => unknown = () => ({ text: 'small' }), openNow = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-snap-turns-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => db.close())
  const keys = new FileKeyStore(dir)
  const identity = new NetIdentityService({ database: db.database, keys, clock: systemClock, coordinator: db })
  await identity.bootstrapAuthority('host')
  const store = new SqliteStreamStore(db)
  cleanups.push(() => store.close())
  let emit!: (event: ThreadSourceEvent) => void
  const seen: Seen[] = []
  const adapter = new ThreadStreamAdapter({
    db,
    store,
    generations: store,
    identity,
    keys,
    clock: systemClock,
    source: {
      snapshot: initial,
      onThread: (_threadId, listener) => {
        emit = listener
        return () => undefined
      }
    },
    onRecord: (_stream, record) => {
      const { envelope } = decodeEnvelope(record.envelope)
      const body = envelope.body as { index?: number; type?: string }
      seen.push({ type: envelope.type, ...(typeof body.index === 'number' ? { index: body.index } : {}), ...(body.type ? { eventType: body.type } : {}) })
    }
  })
  cleanups.push(() => adapter.close())
  if (!openNow) return { adapter, descriptor: null as unknown as Awaited<ReturnType<ThreadStreamAdapter['open']>>, emit: (event: ThreadSourceEvent) => emit(event), seen }
  const descriptor = await adapter.open('thread-1')
  seen.length = 0
  return { adapter, descriptor, emit: (event: ThreadSourceEvent) => emit(event), seen }
}

async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; !done(); tries++) {
    if (tries > 10_000) throw new Error('the snapshot was never stored')
    await turn()
  }
}

/** Begin, every chunk once in order, end: nothing between them. */
function expectWhole(records: readonly Seen[]): void {
  expect(records[0]?.type).toBe('thread.snapshot.begin')
  expect(records.at(-1)?.type).toBe('thread.snapshot.end')
  const chunks = records.slice(1, -1)
  expect(chunks.every((record) => record.type === 'thread.snapshot.chunk')).toBe(true)
  expect(chunks.map((record) => record.index)).toEqual(chunks.map((_, index) => index))
}

describe('a large snapshot stored across turns', () => {
  it('lets timers run while it is stored, and stores an event sent meanwhile after its last chunk', async () => {
    const { emit, seen } = await setup()
    let storedWhenTimerRan = -1
    setImmediate(() => { storedWhenTimerRan = seen.length })
    emit({ snapshot: true, value: large() })
    // Sent while the snapshot is being stored.
    emit({ type: 'turn.started', data: { turnId: 'turn-1' } })
    await until(() => seen.some((record) => record.type === 'thread.event'))
    const end = seen.findIndex((record) => record.type === 'thread.snapshot.end')
    expect(storedWhenTimerRan).toBeGreaterThan(0)
    expect(storedWhenTimerRan).toBeLessThan(end + 1)
    expectWhole(seen.slice(0, end + 1))
    expect(seen.slice(end + 1)).toEqual([{ type: 'thread.event', eventType: 'turn.started' }])
  })

  it('serves a reader that opens the stream mid-way the whole snapshot', async () => {
    const { adapter, descriptor, emit, seen } = await setup()
    emit({ snapshot: true, value: large() })
    expect(seen.some((record) => record.type === 'thread.snapshot.end')).toBe(false)
    adapter.store.openSnapshot(descriptor.id)
    // Stored whole before the open returned, and only once.
    expectWhole(seen)
    await turn()
    await turn()
    expect(seen.filter((record) => record.type === 'thread.snapshot.begin')).toHaveLength(1)
  })

  it('opens a large initial snapshot across turns of the event loop before returning', async () => {
    const { adapter, seen } = await setup(large, false)
    let storedWhenTimerRan = -1
    setImmediate(() => { storedWhenTimerRan = seen.length })
    const descriptor = await adapter.open('thread-1')
    expect(storedWhenTimerRan).toBeGreaterThan(0)
    expect(storedWhenTimerRan).toBeLessThan(seen.length)
    expectWhole(seen)
    // Already published in full: openSnapshot afterwards does not publish a second snapshot.
    adapter.store.openSnapshot(descriptor.id)
    expect(seen.filter((record) => record.type === 'thread.snapshot.begin')).toHaveLength(1)
  })

  it('rejects open when the first snapshot slice fails in storage instead of returning a dead descriptor', async () => {
    const { adapter } = await setup(large, false)
    const realStore = adapter.store
    const origAppend = Object.getPrototypeOf(realStore).append
    // Inject a storage failure during the first snapshot slice.
    let failNext = true
    const proto = Object.getPrototypeOf((adapter as unknown as { options: { store: object } }).options.store)
    const orig = proto.append
    proto.append = function (...args: unknown[]) {
      if (failNext) {
        failNext = false
        throw new Error('disk full')
      }
      return orig.apply(this, args)
    }
    try {
      await expect(adapter.open('thread-fail')).rejects.toThrow('disk full')
    } finally {
      proto.append = orig
      void origAppend
    }
  })

  it('stores nothing more once the adapter is closed mid-way', async () => {
    const { adapter, emit, seen } = await setup()
    emit({ snapshot: true, value: large() })
    await until(() => seen.length > 0)
    adapter.close()
    const stored = seen.length
    for (let index = 0; index < 20; index++) await turn()
    expect(seen.length).toBe(stored)
    expect(seen.some((record) => record.type === 'thread.snapshot.end')).toBe(false)
  })
})
