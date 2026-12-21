import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import * as threadDbEngine from '../src/mms/data/threadDb/threadDbEngine'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import type { ChatMessage } from '../src/shared/types'

describe('thread.db non-blocking hot paths and maintenance lane', () => {
  let out: string
  let workerScript: string

  beforeAll(async () => {
    out = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-threaddb-nonblock-')))
    const options = getThreadDbWorkerBuildOptions(resolve(__dirname, '..'), 'out/cli')
    workerScript = join(out, 'threadDbWorker.js')
    await build({ ...options, outfile: workerScript, logLevel: 'silent' })
  }, 60_000)

  afterAll(() => {
    rmSync(out, { recursive: true, force: true })
  })

  it('uses a longer idle close window (>= 60 s) instead of 2 s', () => {
    const idleMs = (threadDbEngine as unknown as { THREAD_DB_WRITE_IDLE_CLOSE_MS?: number }).THREAD_DB_WRITE_IDLE_CLOSE_MS
    expect(idleMs).toBeGreaterThanOrEqual(60_000)
  })

  it('reads cached thread position from memory without callSync / Atomics.wait', async () => {
    const dir = join(out, 'cached-pos')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      const msg: ChatMessage = { id: 'm1', role: 'user', content: 'hello', timestamp: 't' }
      store.save(dir, { messages: [msg] })
      const syncSpy = vi.spyOn(client, 'callSync')
      const pos = store.cachedInfo(dir)
      expect(pos).toBeDefined()
      expect(pos!.seq).toBeGreaterThan(0)
      expect(syncSpy).not.toHaveBeenCalled()
      syncSpy.mockRestore()
    } finally {
      await client.close()
    }
  })

  it('infoAsync reads cold threads on the read worker without callSync / Atomics.wait', async () => {
    const dir = join(out, 'cold-pos')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const writer = new ThreadDbStore(client)
      writer.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'hello', timestamp: 't' } as ChatMessage] })
      const cold = new ThreadDbStore(client)
      const syncSpy = vi.spyOn(client, 'callSync')
      const info = await cold.infoAsync(dir)
      expect(info.seq).toBeGreaterThan(0)
      expect(syncSpy).not.toHaveBeenCalled()
      syncSpy.mockRestore()
    } finally {
      await client.close()
    }
  })

  it('thread.snapshot never returns a position or mark ahead of the snapshotted messages', async () => {
    const messages: ChatMessage[] = [{ id: 'm1', role: 'user', content: 'first', timestamp: 't1' }]
    let seq = 1
    let commitDuringPosition: (() => void) | undefined = () => {
      messages.push({ id: 'm2', role: 'user', content: 'second', timestamp: 't2' })
      seq = 2
    }
    const ctx = {
      globalSequence: () => seq,
      mms: {
        threads: {
          getThread: (id: string) => ({ id, title: 'T', kind: 'thread', createdAt: 't1', updatedAt: 't1' }),
          warmThread: async () => undefined,
          readThreadRegistriesAsync: async () => ({ agents: [], tasks: [], seq, epoch: 1 }),
          threadDbPositionAsync: async () => {
            await Promise.resolve()
            commitDuringPosition?.()
            commitDuringPosition = undefined
            return { seq, epoch: 1 }
          }
        },
        threadRuntimes: {
          get: () => ({ isHydrated: true, activity: 'idle', connectionFailed: false }),
          getOrHydrate: () => ({
            agents: { list: () => [] },
            tasks: { list: () => [] },
            activity: 'idle',
            connectionFailed: false
          })
        },
        orchestrator: {
          hasSession: () => true,
          isTurnActive: () => false,
          isActiveTurnRunning: () => false,
          getTurnState: () => undefined,
          getTurnSnapshot: () => ({}),
          getOrCreateSession: () => ({ queue: [], failedConnectionRequest: null }),
          getMessages: () => messages.map((m) => ({ ...m })),
          transcriptMark: () => `mark:${messages.length}`,
          listQueue: () => []
        },
        runEngine: { getActiveRun: () => undefined, store: { getPausedRun: () => undefined } },
        questions: { listShownForThread: () => [] },
        ptyManager: { list: () => [] }
      }
    } as unknown as Parameters<typeof dispatchMethod>[0]

    const result = await dispatchMethod(ctx, 'thread.snapshot', { threadId: 't-1' }) as {
      messages: ChatMessage[]
      seq?: number
      messagesMark?: string
    }
    // If seq advanced to 2 (or messagesMark to mark:2), m2 MUST be included in messages.
    if ((result.seq ?? 0) >= 2 || result.messagesMark === 'mark:2') {
      expect(result.messages.map((m) => m.id)).toContain('m2')
    }
    expect(result.messagesMark).toBe(`mark:${result.messages.length}`)
  })

  it('infoAsync reads fresh position after another connection commits', async () => {
    const dir = join(out, 'external-pos')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const warm = new ThreadDbStore(client)
      const other = new ThreadDbStore(client)
      warm.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'first', timestamp: 't' } as ChatMessage] })
      const seq1 = await warm.infoAsync(dir)
      // An independent store commits seq 2 while `warm` stays cached at seq 1.
      const loaded = other.load(dir)
      loaded.messages.push({ id: 'm2', role: 'user', content: 'second', timestamp: 't' } as ChatMessage)
      other.save(dir, { messages: loaded.messages })
      const seq2 = await warm.infoAsync(dir)
      expect(seq2.seq).toBeGreaterThan(seq1.seq)
    } finally {
      await client.close()
    }
  })

  it('runs idle WAL checkpoint without blocking a concurrent writer while a reader holds a snapshot', async () => {
    const dir = join(out, 'maint-passive')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'x'.repeat(2048), timestamp: 't' } as ChatMessage] })
      const dbPath = join(dir, 'thread.db')
      // Hold an open WAL read snapshot like a concurrent reader.
      const reader = new DatabaseSync(dbPath, { readOnly: true })
      reader.exec('BEGIN; SELECT count(*) FROM items;')
      const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
      const writer = new DatabaseSync(dbPath)
      writer.exec('PRAGMA busy_timeout=100;')
      try {
        const res = engine.checkpoint(dir)
        // With a reader holding a snapshot, PASSIVE reports busy=0 without holding an exclusive lock.
        expect(() => {
          writer.exec('BEGIN IMMEDIATE;')
          writer.exec('ROLLBACK;')
        }).not.toThrow()
        expect(res.log).toBeGreaterThanOrEqual(0)
        // The maintenance lane itself must still spin up via scheduleCheckpoint.
        await client.scheduleCheckpoint(dir)
        expect(client.workerRoles()).toContain('maintenance')
      } finally {
        reader.exec('ROLLBACK')
        reader.close()
        writer.close()
        engine.closeAll()
      }
    } finally {
      await client.close()
    }
  })

  it('does not reopen a quiesced thread database from a late maintenance checkpoint notice', async () => {
    const dir = join(out, 'quiesce-fence')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      client.quiesce(dir)
      // Simulate deleting/moving the folder right after quiesce returned, then a late idle notice arrives.
      rmSync(dir, { recursive: true, force: true })
      await client.scheduleCheckpoint(dir)
      expect(existsSync(dir)).toBe(false)
      expect(client.workerRoles()).not.toContain('maintenance')
    } finally {
      await client.close()
    }
  })

  it('checkpoints open write-worker handles on explicit closeAll(true)', async () => {
    const dir = join(out, 'close-checkpoint')
    mkdirSync(dir, { recursive: true })
    const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
    engine.create(dir)
    const info = engine.info(dir)
    engine.save(dir, {
      epoch: info.epoch,
      expectedSeq: info.seq,
      inserts: [{ coll: 'm', ord: 1024, id: 'm1', payload: JSON.stringify({ id: 'm1', role: 'user', content: 'x'.repeat(2048), timestamp: 't' }), blobs: [] }],
      updates: [],
      deletes: [],
      state: []
    })
    ;(engine.closeAll as (checkpoint?: boolean) => void)(true)
    const wal = join(dir, 'thread.db-wal')
    const walBytes = existsSync(wal) ? statSync(wal).size : 0
    expect(walBytes).toBe(0)
  })

  it('runs idle WAL checkpoint on the maintenance worker lane, not the write worker', async () => {
    const dir = join(out, 'maint-lane')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'x'.repeat(2048), timestamp: 't' } as ChatMessage] })
      await client.scheduleCheckpoint(dir)
      expect(client.workerRoles()).toContain('maintenance')
      // Quiesce still truncates the WAL file down to 0 bytes synchronously.
      client.quiesce(dir)
      const wal = join(dir, 'thread.db-wal')
      const walBytes = existsSync(wal) ? statSync(wal).size : 0
      expect(walBytes).toBe(0)
    } finally {
      await client.close()
    }
  })

  it('quiesce still checkpoints synchronously before returning', async () => {
    const dir = join(out, 'quiesce-sync')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      client.quiesce(dir)
      const db = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
      try {
        expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
      } finally {
        db.close()
      }
      const wal = join(dir, 'thread.db-wal')
      const walBytes = existsSync(wal) ? (await import('node:fs')).statSync(wal).size : 0
      expect(walBytes).toBe(0)
    } finally {
      await client.close()
    }
  })

  it('keeps cached position accurate when a background save finishes', async () => {
    const dir = join(out, 'bg-pos')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'one', timestamp: 't' } as ChatMessage] })
      const before = store.cachedInfo(dir)!
      const messages = store.load(dir).messages
      messages.push({ id: 'm2', role: 'user', content: 'two', timestamp: 't' } as ChatMessage)
      await store.saveInBackground(dir, { messages })
      const after = store.cachedInfo(dir)!
      expect(after.seq).toBeGreaterThan(before.seq)
      expect(after.epoch).toBe(before.epoch)
    } finally {
      await client.close()
    }
  })
})
