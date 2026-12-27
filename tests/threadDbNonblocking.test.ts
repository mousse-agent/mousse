import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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

  /** A profile's thread store over `client` (the store otherwise uses the process's shared client). */
  function storeOver(client: ThreadDbClient): ThreadDataStore {
    const store = new ThreadDataStore(new ProjectManager())
    ;(store as unknown as { threadDbStore: ThreadDbStore }).threadDbStore = new ThreadDbStore(client)
    return store
  }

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

  // Quiesce makes the writes already admitted first, in every mode: a save sent in the background before the bulk
  // quiesce of an in-process client is on disk when it returns.
  it('the bulk quiesce of an in-process client makes an admitted save first', async () => {
    const dir = join(out, 'inline-bulk-quiesce')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: null })
    try {
      client.callSync('create', dir)
      const store = storeOver(client)
      const saving = (store as unknown as { threadDbStore: ThreadDbStore }).threadDbStore.saveInBackground(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      store.quiesceAllThreadStorage()
      const db = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
      try {
        expect(db.prepare("SELECT count(*) AS n FROM items WHERE coll = 'm'").get()?.n).toBe(1)
      } finally {
        db.close()
      }
      await saving
    } finally {
      await client.close()
    }
  })

  // R11. Shutdown checkpoints the write worker's open thread databases. Without that, SQLite truncates the WAL only
  // when the last connection closes, so another open connection (a reader, another process) leaves it behind.
  const shutdowns: Array<[string, (client: ThreadDbClient) => Promise<void>]> = [
    ['client close', (client) => client.close()],
    ['profile shutdown (closeThreadStorage)', async (client) => storeOver(client).closeThreadStorage()],
    ['bulk quiesce before folders move or are purged (quiesceAllThreadStorage)', async (client) => storeOver(client).quiesceAllThreadStorage()]
  ]
  type Maintenance = { stats: Int32Array; callCancellable: (op: string, args: unknown[]) => { state: Int32Array; promise: Promise<unknown> } }
  async function startedMaintenance(client: ThreadDbClient, spare: string): Promise<Maintenance> {
    mkdirSync(spare, { recursive: true })
    client.callSync('create', spare)
    await client.scheduleCheckpoint(spare)
    return (client as unknown as { maintenance: Maintenance }).maintenance
  }
  const size = (path: string): number => (existsSync(path) ? statSync(path).size : 0)

  // A newer request for a folder does not hide an older checkpoint the worker is already running: quiesce waits for it.
  it('quiesce waits for an older checkpoint of the folder still running after a newer one was asked for', async () => {
    const dir = join(out, 'quiesce-superseded')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      const maintenance = await startedMaintenance(client, join(out, 'quiesce-superseded-spare'))
      client.callSync('create', dir)
      const call = maintenance.callCancellable.bind(maintenance)
      const older = new Int32Array(new SharedArrayBuffer(4))
      let finisher: Worker | undefined
      maintenance.callCancellable = (op, args) => {
        if (args[0] !== dir || finisher) return call(op, args)
        // The older request, as the worker holds it while it opens the database: taken, not answered. Another thread
        // finishes it 300 ms later, as the worker would.
        Atomics.store(older, 0, 1)
        finisher = new Worker("const { workerData } = require('node:worker_threads'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); Atomics.store(workerData, 0, 3); Atomics.notify(workerData, 0)", { eval: true, workerData: older })
        const done = new Promise((resolve) => finisher!.once('exit', () => resolve({ busy: 0, log: 0, checkpointed: 0 })))
        return { state: older, promise: done }
      }
      const first = client.scheduleCheckpoint(dir)
      const second = client.scheduleCheckpoint(dir)
      client.quiesce(dir)
      expect(Atomics.load(older, 0)).toBe(3)
      await Promise.all([first, second])
    } finally {
      await client.close()
    }
  })

  // A save while the maintenance worker checkpoints, with a reader holding an older snapshot so the checkpoint cannot
  // finish at once: the save goes through, through the write worker as every save does.
  it('a save is never blocked while the maintenance worker checkpoints', async () => {
    const dir = join(out, 'save-during-checkpoint')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      let messages = [{ id: 'm0', role: 'user', content: 'x'.repeat(64_000), timestamp: 't' } as ChatMessage]
      store.save(dir, { messages })
      const reader = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
      reader.exec('BEGIN; SELECT count(*) FROM items;')
      // A commit after the reader's snapshot, so the WAL cannot be checkpointed to its end while the reader stays.
      messages = [...messages, { id: 'm1', role: 'user', content: 'y'.repeat(64_000), timestamp: 't' } as ChatMessage]
      store.save(dir, { messages })
      let settled = false
      const outcome = client.scheduleCheckpoint(dir).finally(() => { settled = true })
      const took: number[] = []
      try {
        while (!settled) {
          messages = [...messages, { id: `s${took.length}`, role: 'user', content: 'z', timestamp: 't' } as ChatMessage]
          const started = performance.now()
          store.save(dir, { messages })
          took.push(performance.now() - started)
          await new Promise((resolve) => setImmediate(resolve))
        }
        expect(await outcome).toBe('ran')
        expect(took.length).toBeGreaterThan(0)
        // Far below the 5 s a save waits for a lock before it fails.
        expect(Math.max(...took)).toBeLessThan(1_000)
      } finally {
        reader.exec('ROLLBACK')
        reader.close()
      }
    } finally {
      await client.close()
    }
  }, 30_000)

  // Soon after a save, the maintenance worker checkpoints the WAL; the write worker's close (the idle close, as here)
  // then has nothing left to copy into the database.
  it('the write worker\'s close after a save copies nothing the maintenance worker had not already', async () => {
    const dir = join(out, 'close-after-checkpoint')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, checkpointAfterSaveMs: 20 })
    const db = join(dir, 'thread.db')
    const wal = join(dir, 'thread.db-wal')
    try {
      client.callSync('create', dir)
      const asked: Array<Promise<unknown>> = []
      let heard: () => void = () => undefined
      const checkpointed = new Promise<void>((resolve) => { heard = resolve })
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (target: string) => {
        const outcome = schedule(target)
        asked.push(outcome)
        heard()
        return outcome
      }
      new ThreadDbStore(client).save(dir, { messages: Array.from({ length: 8 }, (_, i) => ({ id: `m${i}`, role: 'user', content: String(i).repeat(32_000), timestamp: 't' }) as ChatMessage) })
      expect(size(wal)).toBeGreaterThan(200_000)
      await Promise.race([checkpointed, new Promise((resolve) => setTimeout(resolve, 5_000))])
      expect(asked).toHaveLength(1)
      expect(await asked[0]).toBe('ran')
      const before = size(db)
      // The write worker closes the database as its idle close does: no checkpoint of its own, SQLite's at the last close.
      client.callSync('closeAll')
      expect(size(wal)).toBe(0)
      expect(size(db)).toBe(before)
    } finally {
      await client.close()
    }
  })

  // A checkpoint due soon after a save is dropped by a quiesce of the folder: it never starts after the folder moved.
  it('quiesce drops the checkpoint due after a save', async () => {
    const dir = join(out, 'quiesce-due-checkpoint')
    const other = join(out, 'quiesce-due-checkpoint-other')
    const client = new ThreadDbClient({ script: workerScript, checkpointAfterSaveMs: 20 })
    try {
      for (const folder of [dir, other]) {
        mkdirSync(folder, { recursive: true })
        client.callSync('create', folder)
      }
      const asked: string[] = []
      let heard: () => void = () => undefined
      const otherAsked = new Promise<void>((resolve) => { heard = resolve })
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (target: string) => {
        asked.push(target)
        if (target === other) heard()
        return schedule(target)
      }
      const message = [{ id: 'm1', role: 'user', content: 'a', timestamp: 't' } as ChatMessage]
      new ThreadDbStore(client).save(dir, { messages: message })
      client.quiesce(dir)
      // A save to another folder after it, due as long after: timers due alike run in order, so once this one has
      // come, the quiesced folder's would have too.
      new ThreadDbStore(client).save(other, { messages: message })
      await otherAsked
      expect(asked).toEqual([other])
    } finally {
      await client.close()
    }
  })

  // The reviewer's case: the maintenance worker took a checkpoint and paused before opening the database; quiesce gave
  // up waiting, the folder was replaced, then the worker went on. It must not touch the replacement.
  it('a checkpoint quiesce gave up waiting for never runs on the database that replaced the folder', async () => {
    const dir = join(out, 'abandoned-checkpoint')
    mkdirSync(dir, { recursive: true })
    // Only quiesce's own wait runs out here: the timer that ends an unanswered checkpoint's worker never fires.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const client = new ThreadDbClient({ script: workerScript })
    const held = new Int32Array(new SharedArrayBuffer(4))
    // Short only while the checkpoint is held: a busy computer may need longer for the worker's start or a save.
    const usual = (client as unknown as { syncTimeoutMs: number }).syncTimeoutMs
    Object.defineProperty(client, 'syncTimeoutMs', { get: () => (Atomics.load(held, 0) === 1 ? 300 : usual) })
    try {
      const maintenance = await startedMaintenance(client, join(out, 'abandoned-checkpoint-spare'))
      client.callSync('create', dir)
      new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'a', timestamp: 't' } as ChatMessage] })
      client.quiesce(dir)
      const call = maintenance.callCancellable.bind(maintenance)
      let resume: (() => Promise<unknown>) | undefined
      maintenance.callCancellable = (op, args) => {
        if (args[0] !== dir) return call(op, args)
        // Taken by the worker, paused before it opens the database; released by `resume`.
        Atomics.store(held, 0, 1)
        let answer!: (value: unknown) => void
        const promise = new Promise((resolve) => { answer = resolve })
        resume = () => {
          const sent = call(op, args)
          return sent.promise.then((value) => { answer(value); return value })
        }
        return { state: held, promise }
      }
      const outcome = client.scheduleCheckpoint(dir)
      client.quiesce(dir)
      // Quiesce gave up waiting: the request is marked so a worker that has not reached the database drops it.
      expect(Atomics.load(held, 0)).toBe(4)
      // Moved, not removed: the disk could give the new database the removed one's number (its inode).
      renameSync(dir, `${dir}-moved`)
      mkdirSync(dir, { recursive: true })
      new threadDbEngine.ThreadDbEngine({ idleCloseMs: 0 }).create(dir)
      const replaced = statSync(join(dir, 'thread.db'))
      expect(await resume!()).toEqual({ skipped: true })
      expect(await outcome).toBe('cancelled')
      expect(statSync(join(dir, 'thread.db')).mtimeMs).toBe(replaced.mtimeMs)
    } finally {
      vi.useRealTimers()
      await client.close()
    }
  })

  // Profile shutdown drops the checkpoint due after a save: it never reopens a database after the profile closed.
  it('profile shutdown drops the checkpoint due after a save', async () => {
    const dir = join(out, 'shutdown-due-checkpoint')
    const other = join(out, 'shutdown-due-checkpoint-other')
    const client = new ThreadDbClient({ script: workerScript, checkpointAfterSaveMs: 20 })
    try {
      for (const folder of [dir, other]) {
        mkdirSync(folder, { recursive: true })
        client.callSync('create', folder)
      }
      const asked: string[] = []
      let heard: () => void = () => undefined
      const otherAsked = new Promise<void>((resolve) => { heard = resolve })
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (target: string) => {
        asked.push(target)
        if (target === other) heard()
        return schedule(target)
      }
      const message = [{ id: 'm1', role: 'user', content: 'a', timestamp: 't' } as ChatMessage]
      new ThreadDbStore(client).save(dir, { messages: message })
      storeOver(client).closeThreadStorage()
      // Timers due alike run in order: once the later save's checkpoint is asked for, the earlier one would have been.
      new ThreadDbStore(client).save(other, { messages: message })
      await otherAsked
      expect(asked).toEqual([other])
    } finally {
      await client.close()
    }
  })

  // A database the write worker closed with its WAL left behind (another connection kept SQLite from checkpointing it
  // at the close, here after the open-connection cap closed it) is still checkpointed at shutdown.
  it('shutdown checkpoints a database the write worker already closed with its WAL left', () => {
    const a = join(out, 'evicted-a')
    const b = join(out, 'evicted-b')
    const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 60_000, checkpointOnClose: false, maxOpen: 1 })
    for (const dir of [a, b]) {
      mkdirSync(dir, { recursive: true })
      engine.create(dir)
    }
    engine.appendConsumed(a, { msgId: 'm1', transcript: [{ id: 'm1', role: 'user', content: 'x'.repeat(20_000), timestamp: 't' }] })
    const reader = new DatabaseSync(join(a, 'thread.db'), { readOnly: true })
    try {
      reader.prepare('SELECT count(*) FROM items').get()
      engine.info(b)
      expect(engine.openCount()).toBe(1)
      expect(size(join(a, 'thread.db-wal'))).toBeGreaterThan(0)
      engine.closeAll(true)
      expect(size(join(a, 'thread.db-wal'))).toBe(0)
    } finally {
      reader.close()
      engine.closeAll(true)
    }
  })

  // A maintenance worker that is slow to start, or stalled, never piles up requests: one is on its way at a time, and a
  // folder saved again, or cancelled and saved again, keeps one place in line.
  it('a stalled maintenance worker has at most one checkpoint request on its way', async () => {
    const stalled = join(out, 'maintenanceStalls.mjs')
    writeFileSync(stalled, [
      "import { workerData } from 'node:worker_threads'",
      "if (workerData.role === 'maintenance') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000)",
      `await import(${JSON.stringify(pathToFileURL(workerScript).href)})`
    ].join('\n'))
    const client = new ThreadDbClient({ script: stalled, checkpointAfterSaveMs: 1 })
    try {
      const dirs = Array.from({ length: 4 }, (_, i) => join(out, `stalled-${i}`))
      for (const dir of dirs) {
        mkdirSync(dir, { recursive: true })
        client.callSync('create', dir)
      }
      let asked = 0
      let heard: () => void = () => undefined
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (target: string) => { asked += 1; heard(); return schedule(target) }
      const store = new ThreadDbStore(client)
      for (let round = 0; round < 3; round++) {
        const all = new Promise<void>((resolve) => { heard = () => { if (asked === (round + 1) * dirs.length) resolve() } })
        for (const dir of dirs) store.save(dir, { messages: [{ id: `m${round}`, role: 'user', content: 'a', timestamp: 't' } as ChatMessage] })
        await all
        client.quiesceAll()
      }
      const maintenance = (client as unknown as { maintenance: { pending: Map<number, unknown> } }).maintenance
      expect(maintenance.pending.size).toBeLessThanOrEqual(1)
    } finally {
      await client.close()
    }
  }, 30_000)

  it('the write engine keeps at most its cap of databases open', () => {
    const dirs = Array.from({ length: 5 }, (_, i) => join(out, `cap-${i}`))
    const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 60_000, checkpointOnClose: false, onIdle: () => undefined, maxOpen: 3 })
    try {
      for (const dir of dirs) {
        mkdirSync(dir, { recursive: true })
        engine.create(dir)
      }
      for (const dir of dirs) engine.info(dir)
      expect(engine.openCount()).toBe(3)
    } finally {
      engine.closeAll(true)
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
      // The database is still there, as the folder is before it moves: the worker, once started, skips the request
      // quiesce cancelled rather than checkpointing it.
      expect(await outcome).toBe('cancelled')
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

  const hasVisibleOrderIndex = (dir: string): boolean => {
    const db = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
    try {
      return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'items_visible_order'").get() !== undefined
    } finally {
      db.close()
    }
  }
  /** A database from before `items_visible_order`, which the next save or read adds as it opens it. */
  function createWithoutIndex(dir: string): void {
    mkdirSync(dir, { recursive: true })
    const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 0 })
    engine.create(dir)
    engine.closeAll()
    const db = new DatabaseSync(join(dir, 'thread.db'))
    db.exec('DROP INDEX items_visible_order')
    db.close()
  }

  it('a maintenance checkpoint never changes the schema', async () => {
    const dir = join(out, 'checkpoint-no-ddl')
    createWithoutIndex(dir)
    const client = new ThreadDbClient({ script: workerScript })
    try {
      expect(await client.scheduleCheckpoint(dir)).toBe('ran')
      expect(hasVisibleOrderIndex(dir)).toBe(false)
    } finally {
      await client.close()
    }
  })

  // The database is replaced between the checkpoint's own checks (Windows refuses to move one that is open).
  it.skipIf(process.platform === 'win32')('a database that takes the folder\'s place while a checkpoint opens is left as it was', () => {
    const dir = join(out, 'checkpoint-swapped')
    const next = join(out, 'checkpoint-swapped-next')
    createWithoutIndex(dir)
    createWithoutIndex(next)
    const replacement = readFileSync(join(next, 'thread.db'))
    const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
    let swapped = false
    const swap = (): boolean => {
      if (!swapped) {
        renameSync(join(dir, 'thread.db'), join(out, 'checkpoint-swapped-moved.db'))
        renameSync(join(next, 'thread.db'), join(dir, 'thread.db'))
        swapped = true
      }
      return false
    }
    expect(engine.checkpoint(dir, statSync(join(dir, 'thread.db'), { bigint: true }).ino, swap)).toEqual({ skipped: true })
    engine.closeAll()
    expect(swapped).toBe(true)
    expect(readFileSync(join(dir, 'thread.db')).equals(replacement)).toBe(true)
  })

  it('a checkpoint of a folder whose database is gone creates nothing', () => {
    const dir = join(out, 'checkpoint-missing')
    mkdirSync(dir, { recursive: true })
    const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 0, checkpointOnClose: false })
    expect(engine.checkpoint(dir, 1n)).toEqual({ skipped: true })
    expect(existsSync(join(dir, 'thread.db'))).toBe(false)
  })

  // The names SQLite needs help with: past 260 characters (Windows), characters a `file:` URI gives a meaning, and a
  // folder on a network share (the runner's own administrative share).
  const paths: Array<[string, () => string]> = [
    ['a path over 260 characters', () => join(out, 'a'.repeat(120), 'b'.repeat(120), 'c'.repeat(60))],
    ['a folder named with % and #', () => join(out, 'half %41 #1')],
    ...(process.platform === 'win32' ? [['a network share', () => `\\\\localhost\\${out.replace(':', '$')}\\shared`] as [string, () => string]] : [])
  ]
  it.each(paths)('a maintenance checkpoint reaches a database in %s', async (_name, folder) => {
    const dir = folder()
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'x'.repeat(60_000), timestamp: 't' } as ChatMessage] })
      const before = size(join(dir, 'thread.db'))
      expect(await client.scheduleCheckpoint(dir)).toBe('ran')
      expect(size(join(dir, 'thread.db'))).toBeGreaterThan(before + 40_000)
    } finally {
      await client.close()
    }
  })

  // Each reader holds an older snapshot, so its database's WAL cannot be emptied while it stays. Waiting for one takes
  // the whole 5 s lock timeout. Two of the databases are still open at shutdown, two were closed by the cap.
  it('shutdown never waits for a reader, and still empties the WALs no reader holds', () => {
    const dirs = Array.from({ length: 4 }, (_, i) => join(out, `shutdown-pinned-${i}`))
    const pinned = [dirs[0]!, dirs[2]!]
    const engine = new threadDbEngine.ThreadDbEngine({ idleCloseMs: 60_000, checkpointOnClose: false, maxOpen: 2 })
    const append = (dir: string, id: string) => engine.appendConsumed(dir, { msgId: id, transcript: [{ id, role: 'user', content: 'x'.repeat(20_000), timestamp: 't' }] })
    const readers: DatabaseSync[] = []
    try {
      for (const dir of dirs) {
        mkdirSync(dir, { recursive: true })
        engine.create(dir)
        append(dir, 'm1')
        const reader = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
        readers.push(reader)
        if (pinned.includes(dir)) reader.exec('BEGIN')
        reader.prepare('SELECT count(*) FROM items').get()
        append(dir, 'm2')
      }
      const started = performance.now()
      engine.closeAll(true)
      expect(performance.now() - started).toBeLessThan(2_500)
      expect(dirs.map((dir) => size(join(dir, 'thread.db-wal')) > 0)).toEqual([true, false, true, false])
    } finally {
      for (const reader of readers) reader.close()
      engine.closeAll(true)
    }
    for (const dir of dirs) {
      const db = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
      expect(db.prepare("SELECT count(*) AS n FROM items WHERE coll = 'm'").get()?.n).toBe(2)
      db.close()
    }
  }, 60_000)

  it('a long line of checkpoints that cannot run is answered to its end', async () => {
    const dir = join(out, 'long-line')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript })
    try {
      client.callSync('create', dir)
      const first = client.scheduleCheckpoint(dir)
      let answered = 0
      for (let i = 0; i < 12_000; i++) void client.scheduleCheckpoint(join(out, `gone-${i}`)).then(() => { answered += 1 })
      expect(await first).toBe('ran')
      await new Promise((resolve) => setImmediate(resolve))
      expect(answered).toBe(12_000)
    } finally {
      await client.close()
    }
  }, 30_000)

  it('a checkpoint the maintenance worker never answers times out, and the next one runs on a new worker', async () => {
    const dirs = [join(out, 'unanswered-a'), join(out, 'unanswered-b')]
    const hung = join(out, 'maintenance-hung')
    const script = join(out, 'maintenanceHangsOnce.mjs')
    // It hangs at its first start only, and not for good, so a client that waits for it still closes.
    writeFileSync(script, [
      "import { existsSync, writeFileSync } from 'node:fs'",
      "import { workerData } from 'node:worker_threads'",
      `if (workerData.role === 'maintenance' && !existsSync(${JSON.stringify(hung)})) {`,
      `  writeFileSync(${JSON.stringify(hung)}, '')`,
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000)',
      '}',
      `await import(${JSON.stringify(pathToFileURL(workerScript).href)})`
    ].join('\n'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const client = new ThreadDbClient({ script })
    try {
      for (const dir of dirs) {
        mkdirSync(dir, { recursive: true })
        client.callSync('create', dir)
      }
      const [first, second] = dirs.map((dir) => client.scheduleCheckpoint(dir))
      while (!existsSync(hung)) await new Promise((resolve) => setImmediate(resolve))
      vi.advanceTimersByTime(120_000)
      const waiting = new Promise((resolve) => setImmediate(() => resolve('still waiting')))
      expect(await Promise.race([first, waiting])).toBe('failed')
      expect(await second).toBe('ran')
    } finally {
      vi.useRealTimers()
      await client.close()
    }
  }, 30_000)
})
