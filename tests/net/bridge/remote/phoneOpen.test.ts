/**
 * A phone opening a thread: the computer reads the newest messages of a thread kept in thread.db in the read worker,
 * without loading the thread, builds the display snapshot once, and serves that snapshot to the phone's read.
 *
 * When a reader's open must publish a fresh snapshot instead of the one already published, as rows:
 * - nothing happened since it was published: no;
 * - a stored event followed it: no, the reader gets the snapshot and the event;
 * - the source replaced it (`{ snapshot: true }`, or an event too large to store): no, it is the fresh one;
 * - a display-only delta went out since (a question, streaming text): yes, a delta is never stored;
 * - a private stream's note went out since (its workspace changed): no, a snapshot does not carry what a note says;
 * - a snapshot larger than the ring lost its first records when an event was stored: yes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { decodeEnvelope } from '../../../../src/mms/net/sync/codec'
import { systemClock } from '../../../../src/mms/net/clock'
import { ThreadDisplayProjection } from '../../../../src/mms/bridge/remote/ThreadDisplayProjection'
import { ThreadStreamAdapter, type ThreadSourceEvent } from '../../../../src/mms/bridge/remote/ThreadStreamAdapter'
import { newId, type StreamId } from '../../../../src/shared/net'

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) dispose()
})

const KIB = 1024,
  MIB = 1024 * KIB

async function adapterFixture(content: () => string, { stored }: { stored?: (outer: boolean) => void } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-phone-open-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => db.close())
  if (stored) {
    // Says, for each transaction, whether it is one of its own or inside another.
    const transaction = db.transaction.bind(db)
    db.transaction = ((work: () => unknown) => {
      stored(!db.database.isTransaction)
      return transaction(work)
    }) as typeof db.transaction
  }
  const keys = new FileKeyStore(dir),
    identity = new NetIdentityService({ database: db.database, keys, clock: systemClock, coordinator: db })
  await identity.bootstrapAuthority('Phone open')
  const store = new SqliteStreamStore(db)
  cleanups.push(() => store.close())
  let emit: (event: ThreadSourceEvent) => void = () => undefined
  let builds = 0
  const adapter = new ThreadStreamAdapter({
    db,
    store,
    generations: store,
    identity,
    keys,
    clock: systemClock,
    source: {
      snapshot: (threadId) => {
        builds++
        return { threadId, content: content() }
      },
      onThread: (_threadId, listener) => {
        emit = listener
        return () => undefined
      }
    },
    onDelta: () => undefined
  })
  cleanups.push(() => adapter.close())
  /** What a reader that opens the stream now is sent: the snapshot it rebuilds, and the events after it. */
  const read = (stream: StreamId) => {
    const reader = adapter.store.openSnapshot(stream),
      projection = new ThreadDisplayProjection('t1')
    let snapshot: any
    const events: string[] = []
    try {
      for (;;) {
        const page = reader.next(4 * MIB)
        for (const record of page.records) {
          const update = projection.accept(decodeEnvelope(record.envelope).envelope)
          if (update?.kind === 'snapshot') snapshot = update.value
          if (update?.kind === 'event') events.push(update.type)
        }
        if (page.done) return { snapshot, events }
      }
    } finally {
      reader.close()
    }
  }
  return { adapter, db, read, emit: (event: ThreadSourceEvent) => emit(event), builds: () => builds }
}

describe('what a reader that opens a thread stream is served', () => {
  // `replaced`: the stream published a new snapshot when it happened. `fresh`: the reader's open publishes another.
  const rows: Array<{
    name: string
    size: number
    between: ThreadSourceEvent[]
    replaced?: true
    fresh?: true
    events: string[]
    /** Read by another computer of the user, through a stream of its own. */
    private?: true
  }> = [
    { name: 'nothing happened since', size: 100, between: [], events: [] },
    { name: 'a stored event followed', size: 100, between: [{ type: 'turn.started', data: {} }], events: ['turn.started'] },
    { name: 'the source replaced the snapshot', size: 100, between: [{ snapshot: true }], replaced: true, events: [] },
    {
      name: 'an event too large to store replaced it',
      size: 100,
      between: [{ type: 'thread.messages', data: { messages: ['x'.repeat(64 * KIB)] } }],
      replaced: true,
      events: []
    },
    {
      name: 'a display-only delta went out',
      size: 100,
      between: [{ type: 'questions.updated', data: { pending: [] }, ephemeral: true }],
      fresh: true,
      events: []
    },
    {
      name: 'a private stream sent a note that its workspace changed',
      size: 100,
      between: [{ type: 'workspace.updated', data: { threadId: 't1' }, ephemeral: true }],
      events: [],
      private: true
    },
    {
      name: 'a private stream sent streaming text',
      size: 100,
      between: [{ type: 'thread.message-updated', data: { message: { id: 'm-1', content: 'partial' } }, ephemeral: true }],
      fresh: true,
      events: [],
      private: true
    },
    {
      name: 'a snapshot larger than the ring lost its first records to a stored event',
      size: 3 * MIB,
      between: [{ type: 'turn.started', data: {} }],
      fresh: true,
      events: []
    },
    { name: 'a snapshot larger than the ring, with nothing after it', size: 3 * MIB, between: [], events: [] }
  ]
  for (const row of rows)
    it(`${row.name}: ${row.fresh ? 'a fresh snapshot' : 'the one published'}`, async () => {
      let version = 0
      const f = await adapterFixture(() => `${++version}:`.padEnd(row.size, 'x'))
      const descriptor = row.private
        ? f.adapter.openPrivate({ reader: newId('node'), kind: 'thread', subject: 't1' })
        : f.adapter.activate('t1')
      expect(f.builds()).toBe(1)
      for (const event of row.between) f.emit(event)
      const served = f.read(descriptor.id)
      expect(f.builds()).toBe(1 + (row.replaced ? 1 : 0) + (row.fresh ? 1 : 0))
      // Either way the reader has the newest snapshot whole, and what was stored after it.
      expect(served.snapshot?.content.startsWith(`${version}:`)).toBe(true)
      expect(served.events).toEqual(row.events)
      // A second reader, with nothing new in between, is served that snapshot again.
      const builds = f.builds()
      expect(f.read(descriptor.id).snapshot.content.startsWith(`${version}:`)).toBe(true)
      expect(f.builds()).toBe(builds)
    })
})

describe('a large snapshot', () => {
  it('is stored a few chunks to a transaction, within what one may hold, and read back whole', async () => {
    let outer = 0
    const f = await adapterFixture(() => '1:'.padEnd(3 * MIB, 'x'), { stored: (own) => (own ? outer++ : undefined) })
    const descriptor = f.adapter.activate('t1')
    const records = f.adapter.store.head(descriptor.id).seq
    // A begin, 3 MiB in 32 KiB chunks, and an end. Stored one at a time, each would be a transaction of its own; a
    // transaction past the store's limits (STORE_TXN_MAX_BYTES, STORE_TXN_MAX_ROWS) would have failed the open.
    expect(records).toBeGreaterThanOrEqual(98)
    expect(outer).toBeLessThan(records / 5)
    expect(f.read(descriptor.id).snapshot.content).toBe('1:'.padEnd(3 * MIB, 'x'))
  }, 60_000)
})
