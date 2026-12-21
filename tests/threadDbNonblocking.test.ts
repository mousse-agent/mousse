import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
import * as threadDbEngine from '../src/mms/data/threadDb/threadDbEngine'
import { ThreadDbStore } from '../src/mms/data/threadDb/threadDbStore'
import type { ChatMessage } from '../src/shared/types'

describe('thread.db maintenance lane and quiesce', () => {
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

  // A reader holding an older snapshot keeps the WAL from being fully checkpointed. The idle checkpoint, running on the
  // maintenance worker, must not hold the write lock while it waits for that reader: writes go on meanwhile.
  it('a writer is never blocked while the idle checkpoint runs and a reader holds an older snapshot', async () => {
    const dir = join(out, 'maint-passive')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    const dbPath = join(dir, 'thread.db')
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      const messages = [{ id: 'm1', role: 'user', content: 'x'.repeat(2048), timestamp: 't' } as ChatMessage]
      store.save(dir, { messages })
      const reader = new DatabaseSync(dbPath, { readOnly: true })
      reader.exec('BEGIN; SELECT count(*) FROM items;')
      // A commit after the reader's snapshot, so the WAL cannot be checkpointed to its end while the reader stays.
      store.save(dir, { messages: [...messages, { id: 'm2', role: 'user', content: 'y'.repeat(2048), timestamp: 't' } as ChatMessage] })
      const writer = new DatabaseSync(dbPath)
      writer.exec('PRAGMA busy_timeout=100;')
      let settled = false
      const outcome = client.scheduleCheckpoint(dir).finally(() => { settled = true })
      const blocked: string[] = []
      let tries = 0
      try {
        while (!settled) {
          tries += 1
          try {
            writer.exec('BEGIN IMMEDIATE;')
            writer.exec('ROLLBACK;')
          } catch (error) {
            blocked.push(String(error))
          }
          await new Promise((resolve) => setImmediate(resolve))
        }
        expect(await outcome).toBe('ran')
        expect(tries).toBeGreaterThan(0)
        expect(blocked).toEqual([])
      } finally {
        reader.exec('ROLLBACK')
        reader.close()
        writer.close()
      }
    } finally {
      await client.close()
    }
  }, 30_000)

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

  // R11. Shutdown checkpoints the write worker's open thread databases. Without that, SQLite truncates the WAL only
  // when the last connection closes, so another open connection (a reader, another process) leaves it behind.
  const shutdowns: Array<[string, (client: ThreadDbClient) => Promise<void>]> = [
    ['client close', (client) => client.close()],
    ['profile shutdown (closeThreadStorage)', async (client) => {
      const store = new ThreadDataStore(new ProjectManager())
      ;(store as unknown as { threadDbStore: ThreadDbStore }).threadDbStore = new ThreadDbStore(client)
      store.closeThreadStorage()
    }],
    ['bulk quiesce before folders move or are purged (quiesceAllThreadStorage)', async (client) => {
      const store = new ThreadDataStore(new ProjectManager())
      ;(store as unknown as { threadDbStore: ThreadDbStore }).threadDbStore = new ThreadDbStore(client)
      store.quiesceAllThreadStorage()
    }]
  ]
  // SQLite checkpoints a database when its last connection closes. The write worker's idle close must not be that
  // checkpoint: it would copy the WAL into the database on the write worker, behind every other thread's save. The
  // maintenance worker checkpoints first, with the write worker's connection still open; then that connection closes.
  it('the write worker keeps its idle connection open until the maintenance worker has checkpointed', async () => {
    const dir = join(out, 'idle-close-order')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, writeIdleCloseMs: 20 })
    const db = join(dir, 'thread.db')
    const wal = join(dir, 'thread.db-wal')
    const size = (path: string): number => (existsSync(path) ? statSync(path).size : 0)
    try {
      client.callSync('create', dir)
      new ThreadDbStore(client).save(dir, { messages: Array.from({ length: 8 }, (_, i) => ({ id: `m${i}`, role: 'user', content: String(i).repeat(32_000), timestamp: 't' }) as ChatMessage) })
      const before = { db: size(db), wal: size(wal) }
      expect(before.wal).toBeGreaterThan(200_000)
      // The write worker's idle notice: what is on disk when the maintenance checkpoint is asked for.
      const schedule = client.scheduleCheckpoint.bind(client)
      const noticed = new Promise<{ db: number; wal: number; outcome: ReturnType<ThreadDbClient['scheduleCheckpoint']> }>((resolve) => {
        client.scheduleCheckpoint = (target: string) => {
          const outcome = schedule(target)
          if (target === dir) resolve({ db: size(db), wal: size(wal), outcome })
          return outcome
        }
      })
      const atNotice = await noticed
      expect(atNotice).toMatchObject({ db: before.db, wal: before.wal })
      expect(await atNotice.outcome).toBe('ran')
      // Answered after the idle close sent behind the checkpoint: the connection is closed by now.
      client.callSync('exists', dir)
      expect(size(db)).toBeGreaterThan(before.db)
      expect(size(wal)).toBe(0)
    } finally {
      await client.close()
    }
  })

  it.each(shutdowns)('%s checkpoints the WAL while another connection is open', async (_name, shutdown) => {
    const dir = join(out, `shutdown-${shutdowns.findIndex(([name]) => name === _name)}`)
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    client.callSync('create', dir)
    new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'x'.repeat(4096), timestamp: 't' } as ChatMessage] })
    const wal = join(dir, 'thread.db-wal')
    expect(statSync(wal).size).toBeGreaterThan(0)
    const other = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
    try {
      expect(other.prepare("SELECT count(*) AS n FROM items WHERE coll = 'm'").get()?.n).toBe(1)
      await shutdown(client)
      expect(statSync(wal).size).toBe(0)
    } finally {
      other.close()
      await client.close()
    }
  })

  // R11. A checkpoint queued on a maintenance worker that is still starting never runs after `quiesce` returns, so the
  // folder can move or be removed right after without the worker reaching for it.
  it('a checkpoint on a maintenance worker that is still starting never runs after quiesce', async () => {
    const dir = join(out, 'quiesce-starting')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      expect(client.workerRoles()).not.toContain('maintenance')
      const outcome = client.scheduleCheckpoint(dir)
      client.quiesce(dir)
      rmSync(dir, { recursive: true, force: true })
      // It ran before quiesce returned, or was fenced off; it never reached for the removed folder.
      expect(await outcome).not.toBe('failed')
    } finally {
      await client.close()
    }
  })

  // R11. Quiescing one folder fences off only that folder's queued checkpoint: another folder's still runs.
  it('quiescing one folder leaves another folder\'s queued checkpoint to run', async () => {
    const dirA = join(out, 'quiesce-other-a')
    const dirB = join(out, 'quiesce-other-b')
    const client = new ThreadDbClient({ script: workerScript })
    try {
      for (const dir of [dirA, dirB]) {
        mkdirSync(dir, { recursive: true })
        client.callSync('create', dir)
        new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      }
      const a = client.scheduleCheckpoint(dirA)
      const b = client.scheduleCheckpoint(dirB)
      client.quiesce(dirB)
      rmSync(dirB, { recursive: true, force: true })
      expect(await a).toBe('ran')
      expect(await b).not.toBe('failed')
    } finally {
      await client.close()
    }
  })

  // R11. A maintenance worker that fails before it starts never answers; quiesce must not wait for it.
  it('quiesce does not wait for a maintenance worker that failed to start', async () => {
    const dir = join(out, 'quiesce-failed-start')
    mkdirSync(dir, { recursive: true })
    const failing = join(out, 'maintenanceFailsToStart.mjs')
    writeFileSync(failing, [
      "import { workerData } from 'node:worker_threads'",
      "if (workerData.role === 'maintenance') throw new Error('maintenance worker failed to start')",
      `await import(${JSON.stringify(pathToFileURL(workerScript).href)})`
    ].join('\n'))
    // A deadline far above what the assertion allows, as production's 120 s is.
    const client = new ThreadDbClient({ script: failing, syncTimeoutMs: 20_000 })
    try {
      client.callSync('create', dir)
      new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      const outcome = client.scheduleCheckpoint(dir)
      const started = performance.now()
      client.quiesce(dir)
      expect(performance.now() - started).toBeLessThan(2_000)
      expect(await outcome).toBe('failed')
    } finally {
      await client.close()
    }
  }, 40_000)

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
})
