import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { decodeEnvelope } from '../../../../src/mms/net/sync/codec'
import { systemClock } from '../../../../src/mms/net/clock'
import {
  LISTS_STREAM_THREAD_ID,
  MmsListsSource,
  ThreadStreamAdapter,
  type ThreadSourceEvent
} from '../../../../src/mms/bridge/remote'
import type { ListsServices } from '../../../../src/mms/bridge/remote/MmsListsSource'
import type { StreamId } from '../../../../src/shared/net'
import { fixture as netFixture } from '../../store/helpers'
import type { ChatSummary } from '../../../../src/shared/chats'
import type { Project, Thread, ThreadActivityState, TurnState } from '../../../../src/shared/types'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
})

const AT = '2026-12-08T19:14:00.000Z'

function spyWriteTransactions(db: NetDatabase): { count: () => number; reset: () => void } {
  let commits = 0
  const rawExec = db.database.exec.bind(db.database)
  db.database.exec = ((sql: string) => {
    if (sql.trim().toUpperCase().startsWith('BEGIN IMMEDIATE')) commits++
    return rawExec(sql)
  }) as typeof db.database.exec
  return {
    count: () => commits,
    reset: () => {
      commits = 0
    }
  }
}

async function makeNetFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-snap-amp-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => db.close())
  const keys = new FileKeyStore(dir)
  const identity = new NetIdentityService({ database: db.database, keys, clock: systemClock, coordinator: db })
  await identity.bootstrapAuthority('host')
  const store = new SqliteStreamStore(db)
  cleanups.push(() => store.close())
  return { dir, db, keys, identity, store }
}

function fakeListsServices() {
  const threads = Object.assign(new EventEmitter(), { list: [] as Thread[], listAllThreads: () => threads.list })
  const projects = { list: [] as Project[], listProjects: () => projects.list }
  const orchestrator = Object.assign(new EventEmitter(), {
    turns: {} as Record<string, TurnState>,
    getTurnSnapshot: () => orchestrator.turns
  })
  const runtimes = Object.assign(new EventEmitter(), {
    activity: {} as Record<string, ThreadActivityState>,
    getActivitySnapshot: () => runtimes.activity
  })
  const chats = {
    list: [] as ChatSummary[],
    snapshot: () => ({ chats: chats.list }),
    onChange: () => () => undefined
  }
  const services = {
    threads,
    projects,
    orchestrator,
    threadRuntimes: runtimes,
    questions: new EventEmitter(),
    events: new EventEmitter(),
    platform: { chats }
  } as unknown as ListsServices
  return { services, threads, projects, orchestrator, runtimes }
}

function makeManualTimers() {
  const timeouts = new Map<number, () => void>()
  let next = 1
  return {
    setTimeout: (run: () => void) => (timeouts.set(next, run), next++),
    clearTimeout: (handle: unknown) => timeouts.delete(handle as number),
    setInterval: () => next++,
    clearInterval: () => undefined,
    flush() {
      for (const [handle, run] of [...timeouts.entries()]) {
        timeouts.delete(handle)
        run()
      }
    }
  }
}

describe('net.db snapshot refresh and truncate write amplification', () => {
  it('refreshes a lists snapshot with one source.snapshot() build and one SQLite write transaction', async () => {
    const { db, keys, identity, store } = await makeNetFixture()
    const f = fakeListsServices()
    // Build a realistic ~100 KiB lists payload (~4 chunks, 6 rows) like live Mousse profiles.
    f.threads.list = Array.from({ length: 220 }, (_, i) => ({
      id: `thread-${i}`,
      name: `Thread ${i} ${'x'.repeat(300)}`,
      createdAt: AT,
      updatedAt: AT,
      order: i,
      startedAt: AT
    }))

    const timers = makeManualTimers()
    const lists = new MmsListsSource(f.services, timers)
    let snapshotCalls = 0
    const origSnapshot = lists.snapshot.bind(lists)
    lists.snapshot = () => {
      snapshotCalls++
      return origSnapshot()
    }

    const published: number[] = []
    let sawRecordInTxn = false
    const adapter = new ThreadStreamAdapter({
      db,
      store,
      generations: store,
      identity,
      keys,
      clock: systemClock,
      source: {
        snapshot: () => lists.snapshot(),
        onThread: (_threadId, listener, onError) =>
          lists.watch((value?: unknown) => listener({ snapshot: true, value } as ThreadSourceEvent), onError)
      },
      onRecord: (_stream, record) => {
        if (db.inTransaction) sawRecordInTxn = true
        published.push(record.seq)
      }
    })
    cleanups.push(() => adapter.close())

    const descriptor = await adapter.open(LISTS_STREAM_THREAD_ID)
    const txns = spyWriteTransactions(db)

    // Mutate one thread name and flush the lists watcher -> triggers refreshSnapshot.
    snapshotCalls = 0
    published.length = 0
    txns.reset()
    f.threads.list[0] = { ...f.threads.list[0], name: 'Renamed thread' }
    f.threads.emit('updated')
    timers.flush()

    // 1. Source snapshot must be built once (inside MmsListsSource.check), not rebuilt in refreshSnapshot.
    expect(snapshotCalls).toBe(1)
    // 2. Single-batch snapshot append + small prefix truncate must commit in 1 write transaction (1 fsync), not 5.
    expect(txns.count()).toBe(1)
    // 3. Callbacks still fire strictly outside the transaction, and stored head/retained reflect the new snapshot.
    expect(sawRecordInTxn).toBe(false)
    expect(published.length).toBeGreaterThanOrEqual(3)
    const head = store.head(descriptor.id)
    expect(head.seq).toBe(published.at(-1))
    const retained = Number(
      (db.database.prepare('SELECT retained FROM net_streams WHERE id=?').get(descriptor.id) as { retained: number })
        .retained
    )
    expect(retained).toBe(published[0] - 1)
    // Old snapshot rows are physically removed, only the new snapshot remains.
    const remaining = store.read(descriptor.id, { epoch: head.epoch, seq: retained }, head.seq, 1024 * 1024).records
    expect(remaining.length).toBe(published.length)
    expect(decodeEnvelope(remaining[0].envelope).envelope.type).toBe('thread.snapshot.begin')
    expect(decodeEnvelope(remaining.at(-1)!.envelope).envelope.type).toBe('thread.snapshot.end')
  })

  it('truncate skips redundant write transactions across small, empty, tombstone, and multi-batch cases', async () => {
    const { db, store } = await makeNetFixture()
    const f = netFixture()
    const stream = f.descriptor.id as StreamId
    store.createStream(
      {
        id: stream,
        kind: 'node.thread',
        authority: f.node,
        createdAt: systemClock.now()
      },
      1
    )

    const appendOne = (n: number) => {
      const rec = f.record(n)
      const id = decodeEnvelope(rec.envelope).envelope.id
      return store.appendAsAuthority(stream, { ...rec, id })
    }

    for (let i = 1; i <= 10; i++) appendOne(i)
    const txns = spyWriteTransactions(db)

    // Case 1: small prefix with forgetIds: true and no tombstones/blobs -> 1 write transaction (not 4).
    txns.reset()
    store.truncate(stream, 6, { forgetIds: true })
    expect(txns.count()).toBe(1)
    expect(
      (db.database.prepare('SELECT retained FROM net_streams WHERE id=?').get(stream) as { retained: number }).retained
    ).toBe(6)

    // Case 2: already-truncated prefix -> 0 write transactions (not 3).
    txns.reset()
    store.truncate(stream, 6, { forgetIds: true })
    expect(txns.count()).toBe(0)

    // Case 3: forgetIds: false writes tombstones in 1 transaction; later forgetIds: true removes them cleanly.
    txns.reset()
    store.truncate(stream, 8, { forgetIds: false })
    expect(txns.count()).toBe(1)
    const tombstonesBefore = Number(
      (db.database.prepare('SELECT COUNT(*) AS c FROM net_event_ids WHERE stream=?').get(stream) as { c: number }).c
    )
    expect(tombstonesBefore).toBe(2)

    txns.reset()
    store.truncate(stream, 8, { forgetIds: true })
    expect(txns.count()).toBe(1)
    const tombstonesAfter = Number(
      (db.database.prepare('SELECT COUNT(*) AS c FROM net_event_ids WHERE stream=?').get(stream) as { c: number }).c
    )
    expect(tombstonesAfter).toBe(0)

    // Case 4: multi-batch (>200 rows) still bounds each transaction and removes all rows through throughSeq.
    for (let i = 11; i <= 260; i++) appendOne(i)
    txns.reset()
    store.truncate(stream, 250, { forgetIds: true })
    // 242 rows -> 2 delete batches (200 + 42), no redundant retained/forgetIds/blobRef transactions.
    expect(txns.count()).toBe(2)
    expect(
      (db.database.prepare('SELECT COUNT(*) AS c FROM net_records').get() as { c: number }).c
    ).toBe(10)
    expect(
      (db.database.prepare('SELECT retained FROM net_streams WHERE id=?').get(stream) as { retained: number }).retained
    ).toBe(250)
  })

  it('stores display records that arrive close together in one write transaction, published after it commits', async () => {
    const { db, keys, identity, store } = await makeNetFixture()
    let emit!: (event: ThreadSourceEvent) => void
    const published: number[] = []
    let sawRecordInTxn = false
    const adapter = new ThreadStreamAdapter({
      db,
      store,
      generations: store,
      identity,
      keys,
      clock: systemClock,
      eventBatchMs: 20,
      source: {
        snapshot: () => ({ messages: [] }),
        onThread: (_threadId, listener) => {
          emit = listener
          return () => undefined
        }
      },
      onRecord: (_stream, record) => {
        if (db.inTransaction) sawRecordInTxn = true
        published.push(record.seq)
      }
    })
    cleanups.push(() => adapter.close())
    const descriptor = await adapter.open('thread-1')
    const before = store.head(descriptor.id).seq
    const txns = spyWriteTransactions(db)
    published.length = 0
    for (let i = 0; i < 5; i++) emit({ type: 'thread.message', data: { id: `m${i}`, content: `reply ${i}` } } as ThreadSourceEvent)
    // Nothing is stored or published until the batch commits.
    expect(txns.count()).toBe(0)
    expect(published).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(txns.count()).toBe(1)
    expect(sawRecordInTxn).toBe(false)
    expect(published).toEqual([1, 2, 3, 4, 5].map((n) => before + n))
    const head = store.head(descriptor.id)
    const records = store.read(descriptor.id, { epoch: head.epoch, seq: before }, head.seq, 1024 * 1024).records
    expect(records.map((record) => (decodeEnvelope(record.envelope).envelope.body as { data: { id: string } }).data.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
  })
})
