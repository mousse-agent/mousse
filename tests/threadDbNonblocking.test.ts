import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getThreadDbWorkerBuildOptions } from '../scripts/build-cli.mjs'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { ThreadRuntimeManager } from '../src/mms/runtime/ThreadRuntimeManager'
import { UnseenDoneStore } from '../src/mms/runtime/UnseenDoneStore'
import { PtyManager } from '../src/mms/terminals/PtyManager'
import { createOrchestrator } from './run/testOrchestrator'
import type { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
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

  // R9. What a reader shows after `thread.snapshot` of a loaded session and `thread.changesSince` from its `seq` must be
  // the committed transcript. Writers of the thread: the session (its own saves, which it holds), and writes it never
  // saw: another writer of the same database (another process; here a second store with its own cache), and the same
  // store written around the session (`mutateThreadData`, as a scheduled result is delivered). Changes: a new message,
  // an edit of one the session holds, and a removal of one it holds. The session's own copy that it changed and has
  // not saved yet (a new object, or the same one changed in place) still wins over another writer's edit (its save
  // comes next); one it saved unchanged does not.
  const m2: ChatMessage = { id: 'm2', role: 'user', content: 'second', timestamp: '2026-12-21T12:00:01.000Z' }
  const elsewhere = (store: ThreadDataStore): ThreadDataStore => {
    store.flushStandaloneIndex()
    return new ThreadDataStore(new ProjectManager())
  }
  const editElsewhere = (store: ThreadDataStore, id: string): void => {
    elsewhere(store).mutateThreadData(id, (current) => ({ messages: current.messages.map((m) => (m.id === 'm1' ? { ...m, content: 'first, edited' } : m)) }))
  }
  const commitsAroundTheSession: Array<[string, (store: ThreadDataStore, id: string, orch: OrchestratorService) => void | Promise<void>, Record<string, string>]> = [
    ['another store adds a message', (store, id) => {
      elsewhere(store).mutateThreadData(id, (current) => ({ messages: [...current.messages, m2] }))
    }, { m1: 'first', m2: 'second' }],
    ['the same store adds a message around the session', (store, id) => {
      store.mutateThreadData(id, (current) => ({ messages: [...current.messages, m2] }))
    }, { m1: 'first', m2: 'second' }],
    ['another store edits a message the session holds', (store, id) => {
      elsewhere(store).mutateThreadData(id, (current) => ({ messages: current.messages.map((m) => (m.id === 'm1' ? { ...m, content: 'first, edited' } : m)) }))
    }, { m1: 'first, edited' }],
    ['another store edits a message the session changed and has not saved', (store, id, orch) => {
      const session = orch.getOrCreateSession(id)
      session.messages = session.messages.map((m) => (m.id === 'm1' ? { ...m, content: 'first, unsaved' } : m))
      elsewhere(store).mutateThreadData(id, (current) => ({ messages: current.messages.map((m) => (m.id === 'm1' ? { ...m, content: 'first, edited' } : m)) }))
    }, { m1: 'first, unsaved' }],
    ['another store edits a message after the session saved an unchanged copy of it', (store, id, orch) => {
      const session = orch.getOrCreateSession(id)
      session.messages = session.messages.map((m) => ({ ...m }))
      store.mutateThreadData(id, () => orch.transcriptForSave(id))
      editElsewhere(store, id)
    }, { m1: 'first, edited' }],
    ['another store edits a message the session changed in place and has not saved', (store, id, orch) => {
      orch.getOrCreateSession(id).messages[0]!.content = 'first, unsaved'
      editElsewhere(store, id)
    }, { m1: 'first, unsaved' }],
    ['another store edits a message the session changed while its save was being written', async (store, id, orch) => {
      const m1 = orch.getOrCreateSession(id).messages[0]!
      m1.content = 'first, saving'
      await store.mutateThreadDataInBackground(id, () => {
        const patch = orch.transcriptForSave(id)
        // Right after the save worked out what to write and sent it, before the write is answered.
        void Promise.resolve().then(() => { m1.content = 'first, unsaved' })
        return patch
      })
      editElsewhere(store, id)
    }, { m1: 'first, unsaved' }],
    ['another store removes a message the session holds', (store, id) => {
      elsewhere(store).mutateThreadData(id, (current) => ({ messages: current.messages.filter((m) => m.id !== 'm1') }))
    }, {}]
  ]
  it.each(commitsAroundTheSession)('thread.snapshot of a loaded session, then catch-up, shows the transcript when %s', async (_name, commit, expected) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-snapshot-cursor-')))
    const previousHome = process.env.MOUSSE_HOME
    process.env.MOUSSE_HOME = home
    const store = new ThreadDataStore(new ProjectManager())
    const orch = createOrchestrator(home, store)
    const questions = new UserQuestionService()
    const ptyManager = new PtyManager()
    const runtimes = new ThreadRuntimeManager()
    runtimes.attach({ threadStore: store, orchestrator: orch, ptyManager, questions, unseenDone: new UnseenDoneStore(home) })
    const ctx = {
      mms: { threads: store, threadRuntimes: runtimes, orchestrator: orch, questions, ptyManager, runEngine: (orch as unknown as { runEngine: unknown }).runEngine },
      globalSequence: () => 1
    } as never
    type Snapshot = { messages: ChatMessage[]; seq?: number; epoch?: number }
    type Changes = { messages: ChatMessage[]; removed: string[]; reset: boolean }
    // What a reader shows: the snapshot, then the changes since its cursor (removals first, then upserts).
    const shown = async (threadId: string): Promise<{ snapshot: Snapshot; transcript: Record<string, string> }> => {
      const snapshot = await dispatchMethod(ctx, 'thread.snapshot', { threadId }) as Snapshot
      expect(snapshot.seq).toBeTypeOf('number')
      const changes = await dispatchMethod(ctx, 'thread.changesSince', { threadId, seq: snapshot.seq, epoch: snapshot.epoch }) as Changes
      expect(changes.reset).toBe(false)
      const transcript = new Map(snapshot.messages.map((m) => [m.id, String(m.content)]))
      for (const removed of changes.removed) transcript.delete(removed)
      for (const m of changes.messages) transcript.set(m.id, String(m.content))
      return { snapshot, transcript: Object.fromEntries(transcript) }
    }
    try {
      const id = store.createThread('Cursor', undefined, undefined, { started: true }).id
      const session = orch.getOrCreateSession(id)
      // An own save: the session adds m1 and the profile saves it, as `persistOrchestratorThread` does.
      session.messages = [...session.messages, { id: 'm1', role: 'user', content: 'first', timestamp: '2026-12-21T12:00:00.000Z' }]
      store.mutateThreadData(id, () => orch.transcriptForSave(id))
      const own = await shown(id)
      expect(own.transcript).toEqual({ m1: 'first' })
      expect(own.snapshot.seq).toBe(store.threadDbPosition(id).seq)

      await commit(store, id, orch)
      // The loaded session never saw the change.
      expect(orch.getMessages(id).map((m) => m.id)).toEqual(['m1'])
      expect((await shown(id)).transcript).toEqual(expected)
    } finally {
      store.closeThreadStorage()
      if (previousHome === undefined) delete process.env.MOUSSE_HOME
      else process.env.MOUSSE_HOME = previousHome
      rmSync(home, { recursive: true, force: true })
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

  // R11. Shutdown checkpoints the write worker's open thread databases. Without that, SQLite truncates the WAL only
  // when the last connection closes, so another open connection (a reader, another process) leaves it behind.
  const shutdowns: Array<[string, (client: ThreadDbClient) => Promise<void>]> = [
    ['client close', (client) => client.close()],
    ['profile shutdown (closeThreadStorage)', async (client) => {
      const store = new ThreadDataStore(new ProjectManager())
      ;(store as unknown as { threadDbStore: ThreadDbStore }).threadDbStore = new ThreadDbStore(client)
      store.closeThreadStorage()
    }]
  ]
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
