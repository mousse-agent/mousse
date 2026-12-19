import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { decodeEnvelope } from '../../../../src/mms/net/sync/codec'
import { systemClock } from '../../../../src/mms/net/clock'
import type { Clock } from '../../../../src/mms/net/contracts'
import { LISTS_STREAM_THREAD_ID } from '../../../../src/mms/bridge/remote/MmsListsSource'
import { ThreadStreamAdapter, type ThreadStreamOptions } from '../../../../src/mms/bridge/remote/ThreadStreamAdapter'
import type { StreamId } from '../../../../src/shared/net'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
})

function manualClock(): Clock & {
  advance(ms: number): void
  pending(): number
  delays(): number[]
  fire(): void
} {
  let now = Date.now()
  const timers = new Map<object, { callback: () => void; ms: number }>()
  return {
    now: () => now,
    monotonic: () => now,
    setTimeout(callback, ms) {
      const handle = {}
      timers.set(handle, { callback, ms })
      return { cancel: () => timers.delete(handle) }
    },
    advance(ms) {
      now += ms
    },
    pending: () => timers.size,
    delays: () => [...timers.values()].map((timer) => timer.ms),
    fire() {
      const due = [...timers.entries()]
      timers.clear()
      for (const [, timer] of due) timer.callback()
    }
  }
}

async function fixture(
  options: Partial<ThreadStreamOptions> = {},
  before?: (db: NetDatabase) => void
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-bounded-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(() => db.close())
  const keys = new FileKeyStore(dir),
    identity = new NetIdentityService({
      database: db.database,
      keys,
      clock: systemClock,
      coordinator: db
    })
  await identity.bootstrapAuthority('Bounded streams')
  const store = new SqliteStreamStore(db)
  cleanups.push(() => store.close())
  before?.(db)
  const clock = manualClock(),
    watching = new Map<string, number>(),
    subscribed = new Set<string>(),
    running = new Set<string>()
  const adapter = new ThreadStreamAdapter({
    db,
    store,
    generations: store,
    identity,
    keys,
    clock,
    source: {
      snapshot: (threadId) => ({ kind: 'test', threadId }),
      onThread: (threadId) => {
        watching.set(threadId, (watching.get(threadId) ?? 0) + 1)
        return () => watching.set(threadId, (watching.get(threadId) ?? 1) - 1)
      }
    },
    unmetered: (threadId) => threadId === LISTS_STREAM_THREAD_ID,
    isSubscribed: (stream, holder) =>
      holder === undefined
        ? [...subscribed].some((key) => key.startsWith(stream + '|'))
        : subscribed.has(`${stream}|${holder}`),
    isTurnActive: (threadId) => running.has(threadId),
    ...options
  })
  cleanups.push(() => adapter.close())
  const records = (stream: StreamId) => {
    const reader = adapter.store.openSnapshot(stream)
    try {
      return reader
        .next(1024 * 1024)
        .records.map((record) => decodeEnvelope(record.envelope).envelope)
    } finally {
      reader.close()
    }
  }
  return { adapter, clock, watching, subscribed, running, db, store, records }
}

describe('thread stream table upgrade', () => {
  it('adds the idle columns to a table from an earlier version and starts its rows now', async () => {
    const f = await fixture({}, (db) =>
      db.database.exec(
        "CREATE TABLE bridge_thread_streams(thread_id TEXT PRIMARY KEY,stream TEXT NOT NULL UNIQUE,boot TEXT NOT NULL) STRICT;INSERT INTO bridge_thread_streams VALUES('old-thread','stm_old','boot-1')"
      )
    )
    const columns = () =>
      f.db.database
        .prepare('PRAGMA table_info(bridge_thread_streams)')
        .all()
        .map((row) => String(row.name))
    expect(columns()).toEqual(['thread_id', 'stream', 'boot', 'last_active', 'dropped'])
    const row = f.db.database
      .prepare("SELECT last_active,dropped FROM bridge_thread_streams WHERE thread_id='old-thread'")
      .get() as { last_active: number; dropped: number }
    expect(row.dropped).toBe(0)
    expect(row.last_active).toBeGreaterThan(Date.now() - 60 * 1000)
    // A second opener of the same database finds the columns and leaves the row alone.
    const second = new ThreadStreamAdapter({
      db: f.db,
      store: f.store,
      generations: f.store,
      identity: undefined as never,
      keys: undefined as never,
      clock: f.clock,
      source: { snapshot: () => ({}), onThread: () => () => undefined }
    })
    second.close()
    expect(columns()).toHaveLength(5)
  })
})

describe('long threads', () => {
  // About 30 nodes a message, like a real transcript row with a tool call.
  const transcript = (count: number) => ({
    messages: Array.from({ length: count }, (_, n) => ({
      id: `m${n}`,
      role: 'system',
      kind: 'mcp_tool_call',
      content: '',
      toolCall: { title: 'Bash', status: 'complete', input: { command: `echo ${n}`, flags: [1, 2, 3, 4, 5, 6] } },
      tags: Array.from({ length: 16 }, (_, i) => i)
    }))
  })

  it('opens a thread with far more nodes than one wire message carries', async () => {
    const f = await fixture({
      source: { snapshot: () => transcript(1000), onThread: () => () => undefined }
    })
    const descriptor = f.adapter.activate('long', 'nod_phone')
    expect(f.records(descriptor.id).map((entry) => entry.type)).toContain('thread.snapshot.end')
  })

  it('turns an event with more nodes than a record carries into a fresh snapshot instead of failing the stream', async () => {
    let emit: ((event: { type: string; data: unknown }) => void) | undefined
    const errors: unknown[] = []
    const f = await fixture({
      source: {
        snapshot: () => ({ kind: 'test' }),
        onThread: (_threadId, listener) => {
          emit = listener as never
          return () => undefined
        }
      },
      onError: (_thread, error) => errors.push(error)
    })
    const descriptor = f.adapter.activate('busy', 'nod_phone')
    // A fresh snapshot replaces the records before it, so the one stored now is a new one.
    const snapshotId = () =>
      f
        .records(descriptor.id)
        .filter((entry) => entry.type === 'thread.snapshot.end')
        .map((entry) => (entry.body as { snapshot: string }).snapshot)
    const before = snapshotId()
    // Under 48 KiB, but 20,000 nodes.
    emit!({ type: 'thread.messages', data: { messages: Array.from({ length: 20_000 }, () => 0) } })
    expect(errors).toEqual([])
    const after = snapshotId()
    expect(after).toHaveLength(1)
    expect(after[0]).not.toBe(before[0])
    expect(f.records(descriptor.id).map((entry) => entry.type)).not.toContain('thread.event')
    expect(() => f.adapter.ringStats(descriptor.id)).not.toThrow()
  })
})
