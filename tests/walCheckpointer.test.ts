import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setDiagSink } from '../src/mms/log/diag'
import {
  WAL_CHECKPOINT_THRESHOLD_BYTES,
  WAL_LARGE_BYTES,
  WAL_WORKER_FAILURES_BEFORE_FOREGROUND,
  WalCheckpointer
} from '../src/mms/data/walCheckpointer'

/**
 * Inputs: a healthy worker, a worker that cannot start; a reader holding an old snapshot or none; a WAL under the
 * threshold, past it, past `WAL_LARGE_BYTES`. The rules: a writer on the owner's connection is never held up by a
 * checkpoint, a failing worker never throws out of a tick, and the WAL is still copied back when workers keep failing.
 */
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  vi.restoreAllMocks()
})

function owner(options: { createWorker?: () => never } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-wal-checkpointer-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'owner.db')
  const db = new DatabaseSync(path)
  cleanups.push(() => db.close())
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=5000')
  db.exec('CREATE TABLE rows(data BLOB)')
  const lines: string[] = []
  setDiagSink((_level, line) => lines.push(line))
  cleanups.push(() => setDiagSink(null))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const checkpointer = new WalCheckpointer({
    label: 'test-db',
    databasePath: path,
    now: Date.now,
    intervalMs: 0,
    createWorker: options.createWorker,
    foregroundPassive: () => {
      db.exec('PRAGMA busy_timeout=0')
      try {
        const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as Record<string, number>
        return { busy: row.busy, log: row.log, checkpointed: row.checkpointed }
      } finally {
        db.exec('PRAGMA busy_timeout=5000')
      }
    }
  })
  cleanups.push(() => checkpointer.stop())
  const write = (bytes: number): void => {
    const insert = db.prepare('INSERT INTO rows VALUES(randomblob(?))')
    for (let left = bytes; left > 0; left -= 1024 * 1024) insert.run(Math.min(left, 1024 * 1024))
  }
  const walBytes = (): number => statSync(`${path}-wal`).size
  return { path, db, checkpointer, write, walBytes, lines }
}

describe('WalCheckpointer', () => {
  it('never holds up a writer while a reader pins the WAL past the large size, and logs that once', async () => {
    const { path, db, checkpointer, write, walBytes, lines } = owner()
    write(64 * 1024)
    const reader = new DatabaseSync(path)
    cleanups.push(() => reader.close())
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM rows').get()
    write(WAL_LARGE_BYTES + 1024 * 1024)
    expect(walBytes()).toBeGreaterThan(WAL_LARGE_BYTES)

    // A writer that waits for no lock: any checkpoint holding the write lock (RESTART, TRUNCATE) makes it fail.
    const tick = checkpointer.tick()
    db.exec('PRAGMA busy_timeout=0')
    let done = false
    void tick.then(() => (done = true))
    let writes = 0
    while (!done) {
      db.prepare('INSERT INTO rows VALUES(randomblob(256))').run()
      writes++
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(writes).toBeGreaterThan(0)

    const status = checkpointer.status()
    expect(status.consecutiveWorkerFailures).toBe(0)
    expect(status.last?.where).toBe('worker')
    expect(status.last!.checkpointed).toBeLessThan(status.last!.log)
    const large = lines.filter((line) => line.includes('WAL is large'))
    expect(large).toHaveLength(1)
    expect(large[0]).toContain('a reader holding an old snapshot')

    await checkpointer.tick()
    expect(lines.filter((line) => line.includes('WAL is large'))).toHaveLength(1)

    // Once the reader lets go, a checkpoint copies everything back and the WAL is reused rather than grown.
    reader.exec('COMMIT')
    await checkpointer.tick()
    expect(checkpointer.status().last).toMatchObject({ where: 'worker', busy: 0 })
    expect(checkpointer.status().last!.checkpointed).toBe(checkpointer.status().last!.log)
    const settled = walBytes()
    write(1024 * 1024)
    expect(walBytes()).toBe(settled)
  })

  it('counts a worker that cannot start, never throws, and checkpoints on the owner connection once workers keep failing', async () => {
    const { checkpointer, write, walBytes, lines } = owner({
      createWorker: () => {
        throw new Error('ERR_WORKER_INIT_FAILED')
      }
    })
    write(WAL_CHECKPOINT_THRESHOLD_BYTES + 1024 * 1024)

    for (let attempt = 1; attempt < WAL_WORKER_FAILURES_BEFORE_FOREGROUND; attempt++) {
      await expect(checkpointer.tick()).resolves.toBeUndefined()
      expect(checkpointer.status()).toMatchObject({
        workerFailures: attempt,
        consecutiveWorkerFailures: attempt,
        lastWorkerError: 'ERR_WORKER_INIT_FAILED',
        foregroundCheckpoints: 0
      })
    }
    expect(lines.some((line) => line.includes('WAL checkpoint worker failed') && line.includes('"workerFailures":1'))).toBe(
      true
    )

    await expect(checkpointer.tick()).resolves.toBeUndefined()
    const status = checkpointer.status()
    expect(status.workerFailures).toBe(WAL_WORKER_FAILURES_BEFORE_FOREGROUND)
    expect(status.foregroundCheckpoints).toBe(1)
    expect(status.last).toMatchObject({ where: 'foreground', busy: 0 })
    expect(status.last!.log).toBeGreaterThan(0)
    expect(status.last!.checkpointed).toBe(status.last!.log)

    // Copied back, the WAL is reused: more writes do not grow it.
    const settled = walBytes()
    write(1024 * 1024)
    expect(walBytes()).toBe(settled)
  })
})
