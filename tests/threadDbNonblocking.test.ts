import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { IDLE_CHECKPOINT_RETRIES, ThreadDbClient } from '../src/mms/data/threadDb/threadDbClient'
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
        // The reader keeps part of the WAL out of the database: the checkpoint says so rather than that it ran.
        expect(await outcome).toBe('partial')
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

  // An idle notice the write worker sent before a quiesce, still waiting on its port when the quiesce returns, must
  // not start a checkpoint of a folder that may be moving. Both a single folder's quiesce and the bulk one.
  const quiesces: Array<[string, (client: ThreadDbClient, dir: string) => void]> = [
    ['quiesce of the folder', (client, dir) => client.quiesce(dir)],
    ['bulk quiesce (quiesceAllThreadStorage)', (client) => storeOver(client).quiesceAllThreadStorage()]
  ]
  it.each(quiesces)('an idle notice queued before a %s starts no checkpoint', async (_name, quiesce) => {
    const dir = join(out, `queued-notice-${quiesces.findIndex(([name]) => name === _name)}`)
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, writeIdleCloseMs: 20 })
    try {
      client.callSync('create', dir)
      new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'data', timestamp: 't' } as ChatMessage] })
      const asked: string[] = []
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (...args) => { asked.push(args[0]); return schedule(...args) }
      const writer = (client as unknown as { writer: { on: (event: 'message', listener: (message: { dir?: string }) => void) => void } }).writer
      const noticed = new Promise<void>((resolve) => writer.on('message', (message) => { if (message?.dir === dir) resolve() }))
      // The event loop is held while the write worker's idle time passes, so its notice waits on the port.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
      quiesce(client, dir)
      await noticed
      await new Promise((resolve) => setImmediate(resolve))
      expect(asked).toEqual([])
      expect(client.workerRoles()).not.toContain('maintenance')
    } finally {
      await client.close()
    }
  })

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
        client.scheduleCheckpoint = (...args) => {
          const outcome = schedule(...args)
          if (args[0] === dir) resolve({ db: size(db), wal: size(wal), outcome })
          return outcome
        }
      })
      const atNotice = await noticed
      expect(atNotice).toMatchObject({ db: before.db, wal: before.wal })
      expect(await atNotice.outcome).toBe('ran')
      // Answered after the idle close sent behind the checkpoint: the connection is closed by now.
      await new Promise((resolve) => setImmediate(resolve))
      client.callSync('exists', dir)
      expect(size(db)).toBeGreaterThan(before.db)
      expect(size(wal)).toBe(0)
    } finally {
      await client.close()
    }
  })

  // A save after the checkpoint was asked for, while its reply is still on its way: the next idle close waits for a
  // checkpoint of the database as it is after that save, so it still has nothing to copy.
  it('an idle close never relies on a checkpoint asked for before the last save', async () => {
    const dir = join(out, 'idle-close-generation')
    const spare = join(out, 'idle-close-generation-spare')
    for (const folder of [dir, spare]) mkdirSync(folder, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, writeIdleCloseMs: 20 })
    const db = join(dir, 'thread.db')
    const wal = join(dir, 'thread.db-wal')
    const size = (path: string): number => (existsSync(path) ? statSync(path).size : 0)
    const rows = (from: number, count: number): ChatMessage[] => Array.from({ length: count }, (_, i) => ({ id: `m${from + i}`, role: 'user', content: String(i).repeat(32_000), timestamp: 't' }) as ChatMessage)
    try {
      for (const folder of [dir, spare]) client.callSync('create', folder)
      // Starts the maintenance worker, then holds its replies: each checkpoint runs, but its answer waits.
      await client.scheduleCheckpoint(spare)
      const maintenance = (client as unknown as { maintenance: { callCancellable: (op: string, args: unknown[]) => { state: Int32Array; promise: Promise<unknown> } } }).maintenance
      const call = maintenance.callCancellable.bind(maintenance)
      const ran: Array<Promise<unknown>> = []
      const release: Array<() => void> = []
      maintenance.callCancellable = (op, args) => {
        const sent = call(op, args)
        if (args[0] !== dir) return sent
        ran.push(sent.promise.catch(() => undefined))
        return { state: sent.state, promise: new Promise((resolve) => release.push(() => resolve(sent.promise))) }
      }
      const asked: Array<Promise<unknown>> = []
      let heard: () => void = () => undefined
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (...args) => {
        const outcome = schedule(...args)
        if (args[0] !== dir) return outcome
        asked.push(outcome)
        heard()
        return outcome
      }
      const notice = (): Promise<void> => new Promise((resolve) => { heard = resolve })
      const store = new ThreadDbStore(client)
      let next = notice()
      store.save(dir, { messages: rows(0, 4) })
      await next
      await Promise.all(ran)
      // A save after that checkpoint ran, before its answer came; then the database goes idle again.
      next = notice()
      store.save(dir, { messages: [...rows(0, 4), ...rows(4, 4)] })
      await next
      await Promise.all(ran)
      const checkpointed = size(db)
      for (const answer of release) answer()
      await Promise.all(asked)
      await new Promise((resolve) => setImmediate(resolve))
      client.callSync('exists', dir)
      // The write worker's close copied nothing: everything was already in the database.
      expect(size(wal)).toBe(0)
      expect(size(db)).toBe(checkpointed)
    } finally {
      await client.close()
    }
  })

  // A reader keeping part of the WAL out of the database: the write worker keeps its connection open and the checkpoint
  // is tried again after another idle time; once the reader is gone it completes and the connection closes.
  it('an idle connection stays open while a reader keeps the checkpoint from finishing', async () => {
    const dir = join(out, 'idle-close-partial')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, writeIdleCloseMs: 20 })
    const wal = join(dir, 'thread.db-wal')
    const size = (path: string): number => (existsSync(path) ? statSync(path).size : 0)
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      const first = [{ id: 'm1', role: 'user', content: 'x'.repeat(64_000), timestamp: 't' } as ChatMessage]
      store.save(dir, { messages: first })
      const reader = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
      reader.exec('BEGIN; SELECT count(*) FROM items;')
      const outcomes: Array<Promise<unknown>> = []
      let heard: () => void = () => undefined
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (...args) => {
        const outcome = schedule(...args)
        outcomes.push(outcome)
        heard()
        return outcome
      }
      const notice = (): Promise<void> => new Promise((resolve) => { heard = resolve })
      let next = notice()
      store.save(dir, { messages: [...first, { id: 'm2', role: 'user', content: 'y'.repeat(64_000), timestamp: 't' } as ChatMessage] })
      await next
      next = notice()
      expect(await outcomes[0]).toBe('partial')
      await new Promise((resolve) => setImmediate(resolve))
      client.callSync('exists', dir)
      expect((await client.diagnostics()).connections).toBe(1)
      reader.exec('ROLLBACK')
      reader.close()
      await next
      expect(await outcomes[1]).toBe('ran')
      await new Promise((resolve) => setImmediate(resolve))
      client.callSync('exists', dir)
      expect((await client.diagnostics()).connections).toBe(0)
      expect(size(wal)).toBe(0)
    } finally {
      await client.close()
    }
  })

  /** The client's maintenance worker, started, for a test to hold or change its answers. */
  type Maintenance = { stats: Int32Array; callCancellable: (op: string, args: unknown[]) => { state: Int32Array; promise: Promise<unknown> } }
  async function startedMaintenance(client: ThreadDbClient, spare: string): Promise<Maintenance> {
    mkdirSync(spare, { recursive: true })
    client.callSync('create', spare)
    await client.scheduleCheckpoint(spare)
    return (client as unknown as { maintenance: Maintenance }).maintenance
  }
  const size = (path: string): number => (existsSync(path) ? statSync(path).size : 0)

  // A checkpoint answer from before a quiesce must not match the connection opened again at the same path afterwards.
  it('an idle close never matches a checkpoint asked for before the database was quiesced and opened again', async () => {
    const dir = join(out, 'generation-reopen')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, writeIdleCloseMs: 20 })
    const wal = join(dir, 'thread.db-wal')
    try {
      const maintenance = await startedMaintenance(client, join(out, 'generation-reopen-spare'))
      client.callSync('create', dir)
      const call = maintenance.callCancellable.bind(maintenance)
      const release: Array<() => void> = []
      maintenance.callCancellable = (op, args) => {
        const sent = call(op, args)
        if (args[0] !== dir) return sent
        return { state: sent.state, promise: new Promise((resolve) => release.push(() => resolve(sent.promise))) }
      }
      let heard: () => void = () => undefined
      const outcomes: Array<Promise<unknown>> = []
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (...args) => {
        const outcome = schedule(...args)
        if (args[0] === dir) { outcomes.push(outcome); heard() }
        return outcome
      }
      const notice = (): Promise<void> => new Promise((resolve) => { heard = resolve })
      const store = new ThreadDbStore(client)
      let next = notice()
      store.save(dir, { messages: [{ id: 'm1', role: 'user', content: 'a', timestamp: 't' } as ChatMessage] })
      await next
      // The folder is quiesced while that checkpoint's answer is on its way, then used again with a large write.
      client.quiesce(dir)
      next = notice()
      client.callSync('info', dir)
      new ThreadDbStore(client).save(dir, { messages: Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, role: 'user', content: String(i).repeat(32_000), timestamp: 't' }) as ChatMessage) })
      await next
      // Only the old answer arrives.
      release[0]!()
      await outcomes[0]
      await new Promise((resolve) => setImmediate(resolve))
      client.callSync('exists', dir)
      expect((await client.diagnostics()).connections).toBe(1)
      expect(size(wal)).toBeGreaterThan(200_000)
      for (const answer of release) answer()
    } finally {
      await client.close()
    }
  })

  // SQLite can answer a checkpoint with busy (another checkpoint held it off): that is not a finished checkpoint.
  it('a checkpoint SQLite reports as busy does not let the idle connection close', async () => {
    const dir = join(out, 'checkpoint-busy')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, writeIdleCloseMs: 20 })
    try {
      const maintenance = await startedMaintenance(client, join(out, 'checkpoint-busy-spare'))
      client.callSync('create', dir)
      const call = maintenance.callCancellable.bind(maintenance)
      maintenance.callCancellable = (op, args) => {
        const sent = call(op, args)
        if (args[0] !== dir) return sent
        // What SQLite answered while a competing checkpoint ran.
        return { state: sent.state, promise: sent.promise.then(() => ({ busy: 1, log: -1, checkpointed: -1, vacuumed: false })) }
      }
      let heard: (outcome: Promise<unknown>) => void = () => undefined
      const first = new Promise<Promise<unknown>>((resolve) => { heard = resolve })
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (...args) => {
        const outcome = schedule(...args)
        if (args[0] === dir) heard(outcome)
        return outcome
      }
      new ThreadDbStore(client).save(dir, { messages: [{ id: 'm1', role: 'user', content: 'x'.repeat(64_000), timestamp: 't' } as ChatMessage] })
      expect(await (await first)).toBe('partial')
      await new Promise((resolve) => setImmediate(resolve))
      client.callSync('exists', dir)
      expect((await client.diagnostics()).connections).toBe(1)
    } finally {
      await client.close()
    }
  })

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
      const first = client.scheduleCheckpoint(dir, 1)
      const second = client.scheduleCheckpoint(dir, 2)
      client.quiesce(dir)
      expect(Atomics.load(older, 0)).toBe(3)
      await Promise.all([first, second])
    } finally {
      await client.close()
    }
  })

  // A reader that never lets the checkpoint finish does not keep the connection open for good: after the retries the
  // write worker closes it anyway.
  it('an idle connection closes once the checkpoint retries are used up', async () => {
    const dir = join(out, 'idle-close-retries')
    mkdirSync(dir, { recursive: true })
    const client = new ThreadDbClient({ script: workerScript, writeIdleCloseMs: 20 })
    try {
      client.callSync('create', dir)
      const store = new ThreadDbStore(client)
      const first = [{ id: 'm1', role: 'user', content: 'x'.repeat(64_000), timestamp: 't' } as ChatMessage]
      store.save(dir, { messages: first })
      const reader = new DatabaseSync(join(dir, 'thread.db'), { readOnly: true })
      reader.exec('BEGIN; SELECT count(*) FROM items;')
      const outcomes: Array<Promise<unknown>> = []
      let enough: () => void = () => undefined
      const tried = new Promise<void>((resolve) => { enough = resolve })
      const schedule = client.scheduleCheckpoint.bind(client)
      client.scheduleCheckpoint = (...args) => {
        const outcome = schedule(...args)
        if (args[0] === dir && outcomes.push(outcome) === IDLE_CHECKPOINT_RETRIES + 1) enough()
        return outcome
      }
      try {
        store.save(dir, { messages: [...first, { id: 'm2', role: 'user', content: 'y'.repeat(64_000), timestamp: 't' } as ChatMessage] })
        await tried
        expect(await Promise.all(outcomes)).toEqual(Array(IDLE_CHECKPOINT_RETRIES + 1).fill('partial'))
        await new Promise((resolve) => setImmediate(resolve))
        client.callSync('exists', dir)
        expect((await client.diagnostics()).connections).toBe(0)
      } finally {
        reader.exec('ROLLBACK')
        reader.close()
      }
    } finally {
      await client.close()
    }
  })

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
