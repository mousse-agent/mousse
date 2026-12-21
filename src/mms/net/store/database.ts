import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  statfsSync,
  statSync,
  writeSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { createHash, randomUUID } from 'node:crypto'
import { NetError, STORE_TXN_MAX_BYTES, STORE_TXN_MAX_ROWS } from '../../../shared/net'
import type { Clock } from '../contracts'
import { systemClock } from '../clock'
import { canonicalJson } from '../sync/codec'
import { syncDirectory } from './directorySync'

export type StoreFault = (point: string) => void

/**
 * The most a database may hold in use for its one-time rewrite (`rewriteToReclaim`): the rewrite holds the
 * connection while it copies that much, so it runs once a tidy has made the database small, not before.
 */
export const REWRITE_MAX_IN_USE_BYTES = 128 * 1024 * 1024
/** Free pages below this many are left for SQLite to reuse: giving them back is not worth a write. */
export const RECLAIM_MIN_FREE_PAGES = 256

/** How the database file uses its pages, from `rewriteToReclaim`. */
export interface Reclaimable {
  /** `already`: free pages are given back as they come; `rewritten`: set to do so now; `deferred`: not yet. */
  outcome: 'already' | 'rewritten' | 'deferred'
  /** Why a rewrite waits: too much is in use, the disk has no room for the copy it writes, or a reader holds the file. */
  reason?: 'in_use' | 'disk_space' | 'busy'
  inUseBytes: number
  freeBytes: number
}
export interface DatabaseOptions {
  profileDir: string
  clock?: Clock
  fault?: StoreFault
}

export function integer(value: number, minimum = 0): number {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new NetError('bad_request', 'Expected a bounded nonnegative integer.')
  return value
}
export function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
export function json(value: unknown): string {
  return Buffer.from(canonicalJson(value)).toString('utf8')
}
export function same(a: unknown, b: unknown): boolean {
  return json(a) === json(b)
}
export function fail(code: ConstructorParameters<typeof NetError>[0], message: string): never {
  throw new NetError(code, message)
}

/**
 * The profile's `net/` folder, refused when it is a link or resolves outside the profile, so one profile never reads
 * or writes another's network storage. `create: false` leaves a missing folder alone and returns undefined.
 */
export function netDirectory(profileDir: string, create = true): string | undefined {
  const directory = join(realpathSync(resolve(profileDir)), 'net')
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink())
    fail('forbidden', 'Net storage cannot be a symlink.')
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 })
  else if (!existsSync(directory)) return undefined
  if (realpathSync(directory) !== directory) fail('forbidden', 'Net storage escaped the profile.')
  return directory
}

function assertDatabaseFile(path: string): void {
  if (existsSync(path) && !lstatSync(path).isFile())
    fail('forbidden', 'Net database is not an owned regular file.')
}

/** Keychain recovery may set the folder aside only after recognizing the database it holds. */
export function assertNetSchemaBeforeMove(profileDir: string): void {
  const directory = netDirectory(profileDir, false)
  if (!directory) return
  const path = join(directory, 'net.db')
  if (!existsSync(path)) return
  assertDatabaseFile(path)
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    database.exec('PRAGMA busy_timeout=5000; BEGIN')
    checkSchema(database, existsSync(join(directory, 'ledger-established')))
  } finally {
    database.close()
  }
}

/** One connection and one transaction boundary for every participating ledger. */
export const WAL_CHECKPOINT_THRESHOLD_BYTES = 4 * 1024 * 1024
export const WAL_HARD_CAP_BYTES = 32 * 1024 * 1024
const WAL_CHECKPOINT_INTERVAL_MS = 15_000
const CHECKPOINT_WARN_INTERVAL_MS = 60_000
const CHECKPOINT_WORKER_FAILURE_FALLBACK = 3

const PASSIVE_CHECKPOINT_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
let db
try {
  db = new DatabaseSync(workerData.path)
  const mode = workerData.mode === 'RESTART' || workerData.mode === 'TRUNCATE' ? workerData.mode : 'PASSIVE'
  db.exec('PRAGMA busy_timeout=' + (mode === 'PASSIVE' ? 1000 : 2000))
  const row = db.prepare('PRAGMA wal_checkpoint(' + mode + ')').get() || {}
  let truncated = false
  if (workerData.truncateWhenIdle && Number(row.busy) === 0 && Number(row.log) === Number(row.checkpointed)) {
    const tr = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() || {}
    truncated = Number(tr.busy) === 0
  }
  parentPort && parentPort.postMessage({
    ok: true,
    mode,
    busy: Number(row.busy || 0),
    log: Number(row.log || 0),
    checkpointed: Number(row.checkpointed || 0),
    truncated
  })
} catch (error) {
  parentPort && parentPort.postMessage({ ok: false, error: String(error && error.message || error) })
} finally {
  try { db && db.close() } catch {}
}
`

export class NetDatabase {
  readonly database: DatabaseSync
  readonly path: string
  readonly directory: string
  readonly clock: Clock
  readonly fault?: StoreFault
  private readonly walPath: string
  private checkpointTimer?: ReturnType<typeof setInterval>
  private checkpointWorker?: Worker
  private consecutiveCheckpointFailures = 0
  private lastWalWarnAt = 0
  private inDisplayTransaction = false
  private displayDeferred: Array<() => void> = []
  private depth = 0
  private rows = 0
  private bytes = 0
  private doomed: unknown
  private deferred: Array<() => void> = []
  private closed = false
  private writeFault?: 'storage_full' | 'storage_corrupt'

  constructor(options: DatabaseOptions) {
    this.clock = options.clock ?? systemClock
    this.fault = options.fault
    this.directory = netDirectory(options.profileDir)!
    this.path = join(this.directory, 'net.db')
    this.walPath = `${this.path}-wal`
    if (existsSync(join(this.directory, 'storage-corrupt-fence')))
      fail(
        'storage_corrupt',
        'Net storage encountered corruption; explicit ledger recovery is required.'
      )
    const established = join(this.directory, 'ledger-established')
    const wasEstablished = existsSync(established)
    if (!existsSync(this.path) && wasEstablished)
      fail(
        'storage_corrupt',
        'An established net ledger is missing or quarantined; explicit recovery is required.'
      )
    assertDatabaseFile(this.path)
    this.database = new DatabaseSync(this.path)
    try {
      this.database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL')
      // SQLite needs this setting before the first write transaction on an empty database.
      if (!wasEstablished && isEmptySchema(this.database))
        this.database.exec('PRAGMA auto_vacuum=INCREMENTAL')
      this.database.exec('BEGIN IMMEDIATE')
      try {
        const initialize = checkSchema(this.database, wasEstablished)
        const integrity = this.database.prepare('PRAGMA quick_check').all()
        if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok')
          fail('storage_corrupt', 'Net database failed its integrity check; recovery is required.')
        if (initialize) {
          this.database.exec(SCHEMA)
          this.database.exec(`PRAGMA user_version=${NET_SCHEMA_VERSION}`)
          this.checkpoint('database.initialize.beforeCommit')
        }
        this.database.exec('COMMIT')
      } catch (error) {
        this.database.exec('ROLLBACK')
        throw error
      }
      chmodSync(this.path, 0o600)
      // Disable main-thread autocheckpoints so commits never stall mid-write; a background worker
      // runs `PRAGMA wal_checkpoint(PASSIVE)` when the WAL grows past the threshold.
      this.database.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
      // A stage is never authority after a restart. Delete in bounded batches.
      for (;;) {
        const rows = this.database
          .prepare(
            "SELECT rowid FROM net_records WHERE generation IN (SELECT id FROM net_generations WHERE state='staging') LIMIT 500"
          )
          .all()
        if (!rows.length) break
        this.transaction(() => {
          for (const row of rows)
            this.database.prepare('DELETE FROM net_records WHERE rowid=?').run(row.rowid!)
        })
      }
      this.database.exec("DELETE FROM net_generations WHERE state='staging'")
      // Deleting/quarantining net.db must never silently create a fresh dedup
      // ledger on the next start. Recovery must deliberately reconcile this fence.
      if (!existsSync(established)) {
        const fd = openSync(established, 'wx', 0o600)
        try {
          writeSync(fd, 'Net ledger established; replacement requires explicit recovery.\n')
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        syncDirectory(this.directory)
      }
      this.startBackgroundCheckpoints()
    } catch (error) {
      this.database.close()
      this.closed = true
      const translated = this.translate(error)
      if (translated instanceof NetError && translated.code === 'storage_corrupt') {
        const quarantine = `${this.path}.quarantine-${randomUUID()}`
        for (const suffix of ['', '-wal', '-shm'])
          if (existsSync(`${this.path}${suffix}`))
            renameSync(`${this.path}${suffix}`, `${quarantine}${suffix}`)
        throw new NetError(
          'storage_corrupt',
          'Net database was quarantined; ledger recovery is required before execution.',
          { cause: translated, details: { quarantine } }
        )
      }
      throw translated
    }
  }

  get inTransaction(): boolean {
    return this.depth > 0
  }
  /** Trusted domain coordinators may enforce a prepared callback's declared
   * resource budget against the same counters that enforce the outer commit. */
  get transactionUsage(): Readonly<{ rows: number; bytes: number }> {
    if (!this.depth) fail('forbidden', 'Transaction usage requires an active transaction.')
    return Object.freeze({ rows: this.rows, bytes: this.bytes })
  }
  transaction<T>(work: () => T): T {
    if (this.closed) fail('internal', 'Net database is closed.')
    if (this.writeFault) fail(this.writeFault, 'Net writes are suspended until recovery.')
    if (this.depth) {
      this.depth++
      try {
        const result = work()
        this.assertSynchronous(result)
        return result
      } catch (error) {
        this.doomed = error
        throw this.translate(error)
      } finally {
        this.depth--
      }
    }
    this.depth = 1
    this.rows = 0
    this.bytes = 0
    this.doomed = undefined
    this.deferred = []
    let result: T
    try {
      this.database.exec('BEGIN IMMEDIATE')
      result = work()
      this.assertSynchronous(result)
      if (this.doomed) throw this.doomed
      this.checkpoint('transaction.beforeCommit')
      this.database.exec('COMMIT')
    } catch (error) {
      try {
        this.database.exec('ROLLBACK')
      } catch {
        /* BEGIN may have failed. */
      }
      this.deferred = []
      throw this.translate(error)
    } finally {
      this.depth = 0
    }
    const deferred = this.deferred
    this.deferred = []
    if (this.inDisplayTransaction) {
      // Wait until `displayTransaction` restores `synchronous=FULL` before running observers.
      this.displayDeferred.push(...deferred)
    } else {
      for (const notify of deferred) {
        try {
          notify()
        } catch {
          /* An observer cannot undo durable commit. */
        }
      }
    }
    return result
  }
  /**
   * Runs a transaction for replaceable display-stream records with `PRAGMA synchronous=NORMAL` so
   * commits never fsync on the main thread, then immediately restores `FULL` for all ledger tables
   * (including `net_executions`) before invoking `afterCommit` observers. Joins an enclosing
   * transaction without lowering its durability.
   */
  displayTransaction<T>(work: () => T): T {
    if (this.closed) fail('internal', 'Net database is closed.')
    if (this.writeFault) fail(this.writeFault, 'Net writes are suspended until recovery.')
    if (this.depth) return this.transaction(work)
    this.inDisplayTransaction = true
    this.displayDeferred = []
    this.database.exec('PRAGMA synchronous=NORMAL')
    let result: T
    try {
      result = this.transaction(work)
    } finally {
      this.inDisplayTransaction = false
      if (!this.closed) this.database.exec('PRAGMA synchronous=FULL')
    }
    const deferred = this.displayDeferred
    this.displayDeferred = []
    for (const notify of deferred) {
      try {
        notify()
      } catch {
        /* An observer cannot undo durable commit. */
      }
    }
    return result
  }
  private warnWal(message: string, details: Record<string, unknown>): void {
    const now = this.clock.now()
    if (now - this.lastWalWarnAt < CHECKPOINT_WARN_INTERVAL_MS && this.lastWalWarnAt > 0) return
    this.lastWalWarnAt = now
    console.warn(`[NetDatabase] ${message}`, details)
  }
  private startBackgroundCheckpoints(): void {
    this.checkpointTimer = setInterval(() => {
      if (this.closed || this.checkpointWorker) return
      let walBytes = 0
      try {
        if (existsSync(this.walPath)) walBytes = statSync(this.walPath).size
      } catch {
        return
      }
      if (walBytes < WAL_CHECKPOINT_THRESHOLD_BYTES) return
      if (walBytes >= WAL_HARD_CAP_BYTES || this.consecutiveCheckpointFailures >= CHECKPOINT_WORKER_FAILURE_FALLBACK) {
        this.escalateWalCheckpoint(walBytes)
        return
      }
      void this.runBackgroundPassiveCheckpoint('PASSIVE', false)
    }, WAL_CHECKPOINT_INTERVAL_MS)
    this.checkpointTimer.unref?.()
  }
  /**
   * Escalates WAL checkpointing when the WAL exceeds `WAL_HARD_CAP_BYTES` or checkpoint workers
   * repeatedly fail: logs a rate-limited warning, runs a bounded non-blocking main-thread `PASSIVE`
   * fallback, and (when workers are healthy) escalates the worker to `RESTART` (+ `TRUNCATE` when idle).
   */
  escalateWalCheckpoint(walBytes: number): { escalated: boolean; mode: 'PASSIVE' | 'RESTART' } {
    const useFallback = this.consecutiveCheckpointFailures >= CHECKPOINT_WORKER_FAILURE_FALLBACK
    this.warnWal('WAL exceeded checkpoint cap; escalating checkpoint', {
      path: this.path,
      walBytes,
      hardCapBytes: WAL_HARD_CAP_BYTES,
      consecutiveFailures: this.consecutiveCheckpointFailures,
      strategy: useFallback ? 'main-thread-passive-fallback' : 'worker-restart-truncate'
    })
    if (useFallback || this.depth > 0) {
      this.runMainThreadPassiveFallback()
      return { escalated: true, mode: 'PASSIVE' }
    }
    this.runMainThreadPassiveFallback()
    void this.runBackgroundPassiveCheckpoint('RESTART', true)
    return { escalated: true, mode: 'RESTART' }
  }
  private runMainThreadPassiveFallback(): void {
    if (this.closed || this.depth > 0) return
    try {
      this.database.exec('PRAGMA busy_timeout=0')
      this.database.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
    } catch (error) {
      this.warnWal('Main-thread passive WAL checkpoint fallback failed', {
        path: this.path,
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      if (!this.closed) {
        try { this.database.exec('PRAGMA busy_timeout=5000') } catch { /* closing */ }
      }
    }
  }
  /** Spawns a one-shot worker to run a WAL checkpoint off the main thread; startup failures never crash the daemon. */
  runBackgroundPassiveCheckpoint(mode: 'PASSIVE' | 'RESTART' | 'TRUNCATE' = 'PASSIVE', truncateWhenIdle = false): Promise<void> {
    if (this.closed || this.checkpointWorker) return Promise.resolve()
    return new Promise((resolveDone) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        resolveDone()
      }
      try {
        const worker = new Worker(PASSIVE_CHECKPOINT_WORKER_SOURCE, {
          eval: true,
          workerData: { path: this.path, mode, truncateWhenIdle },
          resourceLimits: { maxOldGenerationSizeMb: 32 }
        })
        this.checkpointWorker = worker
        let reported = false
        worker.on('message', (msg: { ok?: boolean; busy?: number; log?: number; checkpointed?: number; error?: string }) => {
          reported = true
          if (this.closed) return
          if (msg?.ok) {
            this.consecutiveCheckpointFailures = 0
            if ((msg.busy ?? 0) > 0 || (msg.log ?? 0) > (msg.checkpointed ?? 0)) {
              this.warnWal('WAL checkpoint could not advance past active reader', {
                path: this.path,
                mode,
                busy: msg.busy,
                log: msg.log,
                checkpointed: msg.checkpointed
              })
            }
          } else {
            this.consecutiveCheckpointFailures += 1
            this.warnWal('WAL checkpoint worker reported an error', {
              path: this.path,
              mode,
              error: msg?.error,
              consecutiveFailures: this.consecutiveCheckpointFailures
            })
          }
        })
        const finish = (err?: unknown): void => {
          if (this.checkpointWorker === worker) this.checkpointWorker = undefined
          if (!this.closed && (err || !reported)) {
            this.consecutiveCheckpointFailures += 1
            this.warnWal('WAL checkpoint worker failed', {
              path: this.path,
              mode,
              error: err instanceof Error ? err.message : err ? String(err) : 'exited without reply',
              consecutiveFailures: this.consecutiveCheckpointFailures
            })
          }
          done()
        }
        worker.once('exit', () => finish())
        worker.once('error', (err) => finish(err))
        worker.unref()
      } catch (err) {
        this.consecutiveCheckpointFailures += 1
        this.warnWal('WAL checkpoint worker failed to start', {
          path: this.path,
          mode,
          error: err instanceof Error ? err.message : String(err),
          consecutiveFailures: this.consecutiveCheckpointFailures
        })
        done()
      }
    })
  }
  charge(rows: number, bytes = 0): void {
    this.rows += rows
    this.bytes += bytes
    if (this.rows > STORE_TXN_MAX_ROWS || this.bytes > STORE_TXN_MAX_BYTES)
      fail('too_large', 'Net transaction exceeded its row or byte limit.')
  }
  afterCommit(callback: () => void): void {
    if (this.depth) this.deferred.push(callback)
    else callback()
  }
  checkpoint(point: string): void {
    this.fault?.(point)
  }
  /**
   * Gives up to `pages` free pages back to the file system, so what a tidy freed stops taking disk space. A step at a
   * time: the caller pauses between steps. Nothing while fewer than `RECLAIM_MIN_FREE_PAGES` are free, or in a database
   * not set to give pages back (see `rewriteToReclaim`). Returns how many pages went.
   */
  reclaim(pages: number): number {
    integer(pages, 1)
    this.assertCompactable()
    if (this.pragma('auto_vacuum') !== 2) return 0
    const before = this.pragma('freelist_count')
    if (before < RECLAIM_MIN_FREE_PAGES) return 0
    this.compacting(() => this.database.exec(`PRAGMA incremental_vacuum(${pages})`))
    return Math.max(0, before - this.pragma('freelist_count'))
  }
  /**
   * Once, sets a database made before `reclaim` to give back the pages it frees, by rewriting it (`VACUUM`), which also
   * gives back every page free now. The rewrite needs room for what is in use, not for the file: it builds the new
   * content in memory (never in the system temp folder, which may be on a fuller disk), writes it to the write-ahead
   * log next to the database, then folds the log back in, which only shrinks the file. So it runs only while what is
   * in use is at most `REWRITE_MAX_IN_USE_BYTES` and the database's disk has room for twice that; otherwise it is
   * `deferred`, and a later tidy tries again. A rewrite that fails (a full disk included) is rolled back: the database
   * stays as it was, and writes go on.
   *
   * It runs in one synchronous call: the service's event loop waits for it (about a tenth of a second for 27 MiB in
   * use; seconds at the 128 MiB limit), and memory grows by up to what is in use while it runs. That is why it waits
   * for a tidy to have made the database small, and runs once.
   *
   * Row ids: a rewrite keeps the row ids of tables with a primary key and may renumber those without one. `net_outbox`
   * hands its row id out as a cursor (`SpaceProfileService`, `SpaceLocalService`); its `id TEXT PRIMARY KEY` is what
   * keeps that id across the rewrite. `reclaim` only moves pages, and never changes a row id.
   */
  rewriteToReclaim(): Reclaimable {
    this.assertCompactable()
    const size = this.pragma('page_size'),
      free = this.pragma('freelist_count'),
      inUseBytes = (this.pragma('page_count') - free) * size,
      freeBytes = free * size
    if (this.pragma('auto_vacuum') === 2) return { outcome: 'already', inUseBytes, freeBytes }
    if (inUseBytes > REWRITE_MAX_IN_USE_BYTES)
      return { outcome: 'deferred', reason: 'in_use', inUseBytes, freeBytes }
    const disk = statfsSync(this.directory)
    if (Number(disk.bavail) * Number(disk.bsize) < 2 * inUseBytes + 64 * 1024 * 1024)
      return { outcome: 'deferred', reason: 'disk_space', inUseBytes, freeBytes }
    // A reader of a copy holds the file open; the rewrite is then tried at a later tidy rather than waited for.
    this.database.exec('PRAGMA busy_timeout=0')
    try {
      this.compacting(() => {
        this.database.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA temp_store=MEMORY')
        this.database.exec('VACUUM')
      })
    } catch (error) {
      if (((error as { errcode?: number })?.errcode ?? 0) % 256 === 5)
        return { outcome: 'deferred', reason: 'busy', inUseBytes, freeBytes }
      throw error
    } finally {
      // The rewrite went through the write-ahead log: fold it back, and let the log shrink, unless a reader holds it.
      try {
        this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        /* The next checkpoint does it. */
      }
      this.database.exec('PRAGMA busy_timeout=5000; PRAGMA temp_store=DEFAULT')
    }
    return {
      outcome: this.pragma('auto_vacuum') === 2 ? 'rewritten' : 'deferred',
      inUseBytes,
      freeBytes
    }
  }
  private pragma(name: 'auto_vacuum' | 'freelist_count' | 'page_count' | 'page_size'): number {
    return Number(Object.values(this.database.prepare(`PRAGMA ${name}`).get()!)[0])
  }
  private assertCompactable(): void {
    if (this.closed) fail('internal', 'Net database is closed.')
    if (this.depth) fail('internal', 'Net storage cannot be compacted during a transaction.')
    if (this.writeFault) fail(this.writeFault, 'Net writes are suspended until recovery.')
  }
  /**
   * Runs a step that only moves pages. One that fails leaves the data as it was, so it does not suspend writes the way
   * a failed transaction does (a full disk here is not a full disk for a write): only corruption is fenced.
   */
  private compacting(work: () => void): void {
    try {
      work()
    } catch (error) {
      const code = (error as { errcode?: number })?.errcode,
        primary = code === undefined ? undefined : code & 255
      if (primary === 11 || primary === 26) {
        this.fenceCorruption()
        throw new NetError('storage_corrupt', undefined, { cause: error })
      }
      if (primary === 13) throw new NetError('storage_full', undefined, { cause: error })
      throw error
    }
  }
  close(): void {
    if (this.closed) return
    if (this.depth) fail('internal', 'Cannot close a database during a transaction.')
    if (this.checkpointTimer) {
      clearInterval(this.checkpointTimer)
      this.checkpointTimer = undefined
    }
    const worker = this.checkpointWorker
    this.checkpointWorker = undefined
    if (worker) void worker.terminate().catch(() => undefined)
    this.database.close()
    this.closed = true
  }
  private assertSynchronous(result: unknown): void {
    if (result && typeof (result as { then?: unknown }).then === 'function')
      fail('bad_request', 'Net transactions cannot await asynchronous work.')
  }
  private translate(error: unknown): Error {
    if (error instanceof NetError) {
      if (error.code === 'storage_full' && this.writeFault !== 'storage_corrupt')
        this.writeFault = 'storage_full'
      if (error.code === 'storage_corrupt') this.fenceCorruption()
      return error
    }
    const code = (error as { errcode?: number })?.errcode
    if (code === 13) {
      if (this.writeFault !== 'storage_corrupt') this.writeFault = 'storage_full'
      return new NetError('storage_full', undefined, { cause: error })
    }
    if (code === 11 || code === 26) {
      this.fenceCorruption()
      return new NetError('storage_corrupt', undefined, { cause: error })
    }
    if (code === 19 || (code !== undefined && (code & 255) === 19))
      return new NetError('conflict', 'Stored uniqueness or integrity constraint failed.', {
        cause: error
      })
    return error instanceof Error
      ? error
      : new NetError('internal', 'Net storage operation failed.', { cause: error })
  }
  private fenceCorruption(): void {
    this.writeFault = 'storage_corrupt'
    // Services composing on this connection may own their transaction boundary.
    // Fence those raw writes too, including statements prepared before the fault.
    if (!this.closed) this.database.exec('PRAGMA query_only=ON')
    const fence = join(this.directory, 'storage-corrupt-fence')
    if (existsSync(fence)) return
    try {
      const fd = openSync(fence, 'wx', 0o600)
      try {
        writeSync(
          fd,
          'Net storage corruption detected; reconcile the ledger before removing this fence.\n'
        )
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      syncDirectory(this.directory)
    } catch (cause) {
      // Keep the running process fenced even when the filesystem cannot record it.
      throw new NetError(
        'storage_corrupt',
        'Net writes are suspended; the corruption fence could not be persisted.',
        { cause }
      )
    }
  }
}

/** Layout of the current Net tables, also used by databases that still hold retired metadata. */
export const NET_SCHEMA_VERSION = 2

const SCHEMA = `
CREATE TABLE net_streams(id TEXT PRIMARY KEY, descriptor TEXT NOT NULL, space_id TEXT, kind TEXT NOT NULL, epoch INTEGER NOT NULL, head INTEGER NOT NULL, cursor INTEGER NOT NULL, retained INTEGER NOT NULL, active_generation TEXT NOT NULL) STRICT;
CREATE TABLE net_generations(id TEXT PRIMARY KEY, stream TEXT NOT NULL REFERENCES net_streams(id), state TEXT NOT NULL, epoch INTEGER NOT NULL, through_seq INTEGER NOT NULL, projection INTEGER NOT NULL) STRICT;
CREATE TABLE net_snapshot_progress(generation TEXT PRIMARY KEY REFERENCES net_generations(id) ON DELETE CASCADE, progress TEXT NOT NULL) STRICT;
CREATE TABLE net_records(generation TEXT NOT NULL REFERENCES net_generations(id), epoch INTEGER NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, recv_ts INTEGER NOT NULL, envelope BLOB NOT NULL, sig BLOB NOT NULL, PRIMARY KEY(generation,epoch,seq), UNIQUE(generation,id)) STRICT;
CREATE TABLE net_event_ids(stream TEXT NOT NULL REFERENCES net_streams(id), id TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, recv_ts INTEGER NOT NULL, payload_hash TEXT NOT NULL, signature_hash TEXT NOT NULL, PRIMARY KEY(stream,id)) STRICT;
CREATE INDEX net_event_positions ON net_event_ids(stream,epoch,seq);
CREATE INDEX net_record_positions ON net_records(epoch,seq);
-- Its row id is a cursor handed to callers: the TEXT primary key keeps it across a VACUUM (see rewriteToReclaim).
CREATE TABLE net_outbox(id TEXT PRIMARY KEY, stream TEXT NOT NULL, space_id TEXT, envelope BLOB NOT NULL, sig BLOB NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL, created_at INTEGER NOT NULL, error TEXT, epoch INTEGER, seq INTEGER) STRICT;
CREATE INDEX net_outbox_stream ON net_outbox(stream,created_at,id);
CREATE TABLE net_executions(id TEXT PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, trigger TEXT NOT NULL, payload_hash TEXT NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result TEXT, error TEXT, binding TEXT, UNIQUE(scope,target,trigger)) STRICT;
CREATE TABLE net_budget_config(bot TEXT NOT NULL, space TEXT NOT NULL, units INTEGER NOT NULL, PRIMARY KEY(bot,space)) STRICT;
CREATE TABLE net_budget_daily(bot TEXT NOT NULL, space TEXT NOT NULL, day INTEGER NOT NULL, units INTEGER NOT NULL, spent INTEGER NOT NULL, PRIMARY KEY(bot,space,day)) STRICT;
CREATE TABLE net_budget_reservations(execution TEXT PRIMARY KEY REFERENCES net_executions(id), bot TEXT NOT NULL, space TEXT NOT NULL, day INTEGER NOT NULL, ceiling INTEGER NOT NULL, settled INTEGER) STRICT;
CREATE TABLE net_budget_calls(execution TEXT NOT NULL REFERENCES net_budget_reservations(execution), id TEXT NOT NULL, maximum INTEGER NOT NULL, spent INTEGER, PRIMARY KEY(execution,id)) STRICT;
CREATE TABLE net_blobs(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, sealed INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE net_blob_orphans(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE net_blob_gc(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL) STRICT;
CREATE TABLE net_blob_refs(blob TEXT NOT NULL REFERENCES net_blobs(id), stream TEXT NOT NULL REFERENCES net_streams(id), event TEXT NOT NULL, PRIMARY KEY(blob,stream,event)) STRICT;
CREATE TABLE net_uploads(id TEXT PRIMARY KEY, blob TEXT NOT NULL, bytes INTEGER NOT NULL, sealed INTEGER NOT NULL, offset INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE net_quota_config(scope TEXT PRIMARY KEY, units INTEGER NOT NULL) STRICT;
CREATE TABLE net_quota_reservations(scope TEXT NOT NULL REFERENCES net_quota_config(scope), id TEXT NOT NULL, units INTEGER NOT NULL, released INTEGER NOT NULL, PRIMARY KEY(scope,id)) STRICT;
CREATE TABLE net_rate_config(scope TEXT NOT NULL, principal TEXT NOT NULL, max_units INTEGER NOT NULL, window_ms INTEGER NOT NULL, last_now INTEGER NOT NULL, PRIMARY KEY(scope,principal)) STRICT;
CREATE TABLE net_rate_charges(scope TEXT NOT NULL, principal TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL, units INTEGER NOT NULL, PRIMARY KEY(scope,principal,id), FOREIGN KEY(scope,principal) REFERENCES net_rate_config(scope,principal)) STRICT;
CREATE INDEX net_rate_window ON net_rate_charges(scope,principal,created_at);
CREATE TABLE net_node_policy(node TEXT PRIMARY KEY, blocked INTEGER NOT NULL CHECK(blocked IN (0,1)), max_permission_mode TEXT NOT NULL, terminal INTEGER NOT NULL CHECK(terminal IN (0,1)), editor INTEGER NOT NULL DEFAULT 0 CHECK(editor IN (0,1)), bots TEXT NOT NULL DEFAULT 'use' CHECK(bots IN ('off','use','full')), agent_reach TEXT NOT NULL DEFAULT 'launched', work INTEGER NOT NULL DEFAULT 1 CHECK(work IN (0,1)), created_at INTEGER NOT NULL) STRICT;
CREATE TABLE bridge_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, node TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('change','refused')), method TEXT NOT NULL, thread TEXT, project TEXT, outcome TEXT NOT NULL, actor TEXT) STRICT;
CREATE INDEX bridge_audit_node ON bridge_audit(node,kind,id);
CREATE TABLE bridge_audit_reads(node TEXT NOT NULL, hour INTEGER NOT NULL, calls INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(node,hour)) STRICT;
CREATE TABLE remote_thread_order(node TEXT NOT NULL, thread TEXT NOT NULL, position REAL NOT NULL, PRIMARY KEY(node,thread)) STRICT;
CREATE TABLE remote_thread_opened(node TEXT NOT NULL, thread TEXT NOT NULL, opened_at INTEGER NOT NULL, PRIMARY KEY(node,thread)) STRICT;
CREATE TABLE net_connections(node TEXT PRIMARY KEY, state TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE net_lan_port(singleton INTEGER PRIMARY KEY CHECK(singleton=1), port INTEGER NOT NULL) STRICT;
CREATE TABLE net_lan_last_address(node TEXT PRIMARY KEY, address TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE remote_lists_cache(node TEXT PRIMARY KEY, saved_at INTEGER NOT NULL, snapshot TEXT NOT NULL) STRICT;
CREATE TABLE net_update_rollout(singleton INTEGER PRIMARY KEY CHECK(singleton=1), value TEXT NOT NULL) STRICT;
-- What the account's authority last said each device is (\`AuthorityNodeKinds\`).
CREATE TABLE net_authority_node_kinds(node TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('computer','phone')), authority TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
`

function schemaVersion(database: DatabaseSync): number {
  return Number(database.prepare('PRAGMA user_version').get()!.user_version)
}

function isEmptySchema(database: DatabaseSync): boolean {
  return (
    schemaVersion(database) === 0 &&
    !database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
  )
}

function schemaObjects(database: DatabaseSync) {
  return database
    .prepare('SELECT name, tbl_name, type, sql FROM sqlite_schema WHERE sql IS NOT NULL')
    .all()
}

function schemaSql(sql: string): string {
  // SQLite quotes a table name when ALTER TABLE renames it. The definition is otherwise the same.
  return sql.replace(/^(CREATE TABLE )"([a-z_]+)"/, '$1$2')
}

let currentDefinitions: ReadonlyMap<string, string> | undefined
function schemaDefinitions(): ReadonlyMap<string, string> {
  if (!currentDefinitions) {
    const reference = new DatabaseSync(':memory:')
    try {
      reference.exec(SCHEMA)
      currentDefinitions = new Map(
        schemaObjects(reference).map((row) => [String(row.name), String(row.sql)])
      )
    } finally {
      reference.close()
    }
  }
  return currentDefinitions
}

/** Returns true when the caller may create the schema in an empty file. */
function checkSchema(database: DatabaseSync, established: boolean): boolean {
  const version = schemaVersion(database)
  if (version > NET_SCHEMA_VERSION) fail('downgrade_unsupported', 'Net database has a newer schema.')
  if (!established && isEmptySchema(database)) return true
  if (version !== NET_SCHEMA_VERSION)
    fail('unsupported_version', 'Net database has an unsupported schema version.')

  // Several services own additional tables in this file. Check the Net store's definitions without touching
  // their tables or any retired metadata, and before startup recovery can remove any staging rows.
  const definitions = schemaDefinitions()
  const found = new Map<string, string>()
  for (const row of schemaObjects(database)) {
    const name = String(row.name)
    if (definitions.has(name)) found.set(name, schemaSql(String(row.sql)))
    else if (row.type === 'trigger' && definitions.has(String(row.tbl_name)))
      fail('unsupported_version', `Net database has an unsupported definition for ${row.tbl_name}.`)
  }
  for (const [name, sql] of definitions)
    if (found.get(name) !== sql)
      fail('unsupported_version', `Net database has an unsupported definition for ${name}.`)
  return false
}
