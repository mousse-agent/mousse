import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { RunStoreError, fail } from './RunStoreError'

export type ProfileDatabaseFault = (point: string) => void

export interface ProfileDatabaseOptions {
  profileHome: string
  /** Storage name: opens `<profileHome>/<name>/<name>.db`. Defaults to `run`. */
  name?: string
  /** Milliseconds since the epoch. */
  clock?: () => number
  /** Fault-injection hook called at named checkpoints. Throwing aborts the operation. */
  fault?: ProfileDatabaseFault
  /** Always run `PRAGMA quick_check` on open regardless of clean-shutdown markers. */
  forceQuickCheck?: boolean
  /** Interval for checking whether the WAL should be passively checkpointed in a worker (0 disables). */
  checkpointIntervalMs?: number
}

export interface Migration {
  version: number
  sql: string
  /**
   * The migration rebuilds a table other tables refer to: it runs with foreign keys off, every
   * reference is checked before the commit, and foreign keys are on again afterwards. Refused inside
   * a transaction (SQLite ignores `PRAGMA foreign_keys` there).
   */
  foreignKeys?: 'off'
}

// SQLite primary result codes (node:sqlite reports extended codes in `errcode`).
const SQLITE_IOERR = 10
const SQLITE_CORRUPT = 11
const SQLITE_FULL = 13
const SQLITE_CONSTRAINT = 19
const SQLITE_NOTADB = 26

const WAL_CHECKPOINT_THRESHOLD_BYTES = 4 * 1024 * 1024
const DEFAULT_CHECKPOINT_INTERVAL_MS = 15_000
const END_CAUSE_FILE = 'daemon-end-cause'

/** Plain JS run in a one-shot worker so `PRAGMA wal_checkpoint(PASSIVE)` never blocks the main thread. */
const PASSIVE_CHECKPOINT_WORKER_SOURCE = String.raw`
const { workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
let db
try {
  db = new DatabaseSync(workerData.path)
  db.exec('PRAGMA busy_timeout=1000')
  db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
} catch {
  // Retry on the next interval if the file is busy or closed.
} finally {
  try { db && db.close() } catch {}
}
`

/**
 * One profile-scoped SQLite connection with a single synchronous transaction boundary.
 * Extracted from the Net store; see docs/run-engine/SPEC.md §8.
 */
export class ProfileDatabase {
  readonly database: DatabaseSync
  readonly path: string
  readonly directory: string
  readonly clock: () => number
  readonly fault?: ProfileDatabaseFault
  /** Whether `PRAGMA quick_check` ran when this connection opened. */
  readonly ranQuickCheck: boolean
  private readonly cleanMarkerPath: string
  private readonly needsCheckMarkerPath: string
  private readonly walPath: string
  private checkpointTimer?: ReturnType<typeof setInterval>
  private checkpointWorker?: Worker
  private sawStorageError = false
  private depth = 0
  private doomed: unknown
  private deferred: Array<() => void> = []
  private closed = false
  private statements = new Map<string, StatementSync>()

  constructor(options: ProfileDatabaseOptions) {
    this.clock = options.clock ?? Date.now
    this.fault = options.fault
    const name = options.name ?? 'run'
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) fail('bad_request', 'Invalid profile database name.')
    const profile = realpathSync(resolve(options.profileHome))
    this.directory = join(profile, name)
    if (existsSync(this.directory) && lstatSync(this.directory).isSymbolicLink())
      fail('bad_request', 'Profile database directory cannot be a symlink.')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    if (realpathSync(this.directory) !== this.directory)
      fail('bad_request', 'Profile database directory escaped the profile.')
    this.path = join(this.directory, `${name}.db`)
    this.walPath = `${this.path}-wal`
    this.cleanMarkerPath = join(this.directory, `${name}.clean-shutdown`)
    this.needsCheckMarkerPath = join(this.directory, `${name}.needs-quick-check`)
    const existed = existsSync(this.path)
    if (existed) {
      const stat = lstatSync(this.path)
      if (stat.isSymbolicLink() || !stat.isFile())
        fail('bad_request', 'Profile database is not an owned regular file.')
    }
    const shouldCheck = this.shouldRunQuickCheck(name, existed, options.forceQuickCheck === true)
    try {
      this.database = new DatabaseSync(this.path)
    } catch (error) {
      throw this.translate(error)
    }
    try {
      chmodSync(this.path, 0o600)
      // Keep durability at FULL. Disable main-thread autocheckpoints so commits never stall mid-write;
      // a background worker runs `PRAGMA wal_checkpoint(PASSIVE)` when the WAL grows past the threshold.
      this.database.exec(
        'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0;'
      )
      if (shouldCheck) {
        this.verifyQuickCheck()
        this.clearNeedsQuickCheck()
      }
      this.ranQuickCheck = shouldCheck
      // Remove the clean-shutdown marker now so a crash during this session triggers `quick_check` next boot.
      this.removeFileBestEffort(this.cleanMarkerPath)
    } catch (error) {
      this.database.close()
      this.closed = true
      throw this.translate(error)
    }
    const intervalMs = options.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS
    if (intervalMs > 0) this.startBackgroundCheckpoints(intervalMs)
  }

  private shouldRunQuickCheck(name: string, existed: boolean, force: boolean): boolean {
    if (force) return true
    if (!existed) return false
    if (existsSync(this.needsCheckMarkerPath)) return true
    if (!existsSync(this.cleanMarkerPath)) return true
    if (name === 'run') {
      const endCausePath = join(this.directory, END_CAUSE_FILE)
      if (existsSync(endCausePath)) {
        try {
          const text = readFileSync(endCausePath, 'utf8').trim()
          const cause = text.split(/\s+/)[1]
          if (cause === 'live') return true
        } catch {
          return true
        }
      }
    }
    return false
  }

  private verifyQuickCheck(): void {
    const integrity = this.database.prepare('PRAGMA quick_check').all()
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok')
      fail(
        'storage_corrupt',
        'Profile database failed its integrity check; recovery is required.'
      )
  }

  private markNeedsQuickCheck(): void {
    this.sawStorageError = true
    try { writeFileSync(this.needsCheckMarkerPath, '1\n', { mode: 0o600 }) } catch { /* best effort */ }
  }

  private clearNeedsQuickCheck(): void {
    this.removeFileBestEffort(this.needsCheckMarkerPath)
  }

  private removeFileBestEffort(filePath: string): void {
    try {
      if (existsSync(filePath)) unlinkSync(filePath)
    } catch { /* best effort */ }
  }

  private startBackgroundCheckpoints(intervalMs: number): void {
    this.checkpointTimer = setInterval(() => {
      if (this.closed || this.checkpointWorker) return
      let walBytes = 0
      try {
        if (existsSync(this.walPath)) walBytes = statSync(this.walPath).size
      } catch {
        return
      }
      if (walBytes < WAL_CHECKPOINT_THRESHOLD_BYTES) return
      void this.runBackgroundPassiveCheckpoint()
    }, intervalMs)
    this.checkpointTimer.unref?.()
  }

  /** Spawns a one-shot worker to run `PRAGMA wal_checkpoint(PASSIVE)` off the main thread. */
  runBackgroundPassiveCheckpoint(): Promise<void> {
    if (this.closed || this.checkpointWorker) return Promise.resolve()
    return new Promise((resolveDone) => {
      try {
        const worker = new Worker(PASSIVE_CHECKPOINT_WORKER_SOURCE, {
          eval: true,
          workerData: { path: this.path },
          resourceLimits: { maxOldGenerationSizeMb: 32 }
        })
        this.checkpointWorker = worker
        const finish = (): void => {
          if (this.checkpointWorker === worker) this.checkpointWorker = undefined
          resolveDone()
        }
        worker.once('exit', finish)
        worker.once('error', finish)
        worker.unref()
      } catch {
        resolveDone()
      }
    })
  }

  get inTransaction(): boolean {
    return this.depth > 0
  }

  /** Cached prepared statement on this connection. */
  statement(sql: string): StatementSync {
    if (this.closed) fail('internal', 'Profile database is closed.')
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.database.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  /**
   * Runs `work` inside `BEGIN IMMEDIATE`. Nested calls join the outer transaction; an error
   * thrown by a nested call dooms the outer transaction even if the caller catches it.
   * `work` must be synchronous: no I/O and no awaiting inside a transaction.
   */
  transaction<T>(work: () => T): T {
    if (this.closed) fail('internal', 'Profile database is closed.')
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
        /* BEGIN may have failed, or SQLite already rolled back. */
      }
      this.deferred = []
      throw this.translate(error)
    } finally {
      this.depth = 0
      this.doomed = undefined
    }
    const deferred = this.deferred
    this.deferred = []
    for (const notify of deferred) {
      try {
        notify()
      } catch {
        /* An observer cannot undo a durable commit. */
      }
    }
    return result
  }

  /** Runs `callback` after the outermost transaction commits; immediately when outside one. */
  afterCommit(callback: () => void): void {
    if (this.depth) this.deferred.push(callback)
    else callback()
  }

  checkpoint(point: string): void {
    this.fault?.(point)
  }

  /**
   * Applies migrations newer than `PRAGMA user_version`, each in its own transaction, and
   * records them in `run_schema_migrations`. Refuses a database newer than the known schema.
   */
  migrate(migrations: readonly Migration[]): void {
    let previous = 0
    for (const migration of migrations) {
      if (!Number.isSafeInteger(migration.version) || migration.version <= previous)
        fail('bad_request', 'Migrations must have strictly increasing positive versions.')
      previous = migration.version
    }
    const current = this.userVersion()
    if (current > previous)
      fail(
        'downgrade_unsupported',
        `Profile database schema ${current} is newer than this build (${previous}).`
      )
    for (const migration of migrations) {
      if (migration.version <= current) continue
      if (migration.foreignKeys === 'off') this.applyWithForeignKeysOff(migration)
      else this.transaction(() => this.applyMigration(migration))
    }
  }

  private applyMigration(migration: Migration): void {
    this.database.exec(migration.sql)
    if (migration.foreignKeys === 'off') {
      const dangling = this.database.prepare('PRAGMA foreign_key_check').all()
      if (dangling.length)
        fail(
          'internal',
          `Migration ${migration.version} left ${dangling.length} invalid foreign key reference(s); it was rolled back.`
        )
    }
    this.database.exec(
      'CREATE TABLE IF NOT EXISTS run_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT'
    )
    this.database
      .prepare('INSERT INTO run_schema_migrations(version, applied_at) VALUES(?, ?)')
      .run(migration.version, new Date(this.clock()).toISOString())
    this.checkpoint('migration.beforeCommit')
    this.database.exec(`PRAGMA user_version=${migration.version}`)
  }

  /**
   * A table rebuild: dropping the old table with foreign keys on would delete or reject the rows that
   * refer to it, and `PRAGMA foreign_keys` does nothing inside a transaction, so it is switched off
   * first and on again whatever happens. A rollback leaves the old schema, rows and `user_version`.
   */
  private applyWithForeignKeysOff(migration: Migration): void {
    if (this.depth)
      fail('bad_request', `Migration ${migration.version} turns foreign keys off and cannot run inside a transaction.`)
    this.database.exec('PRAGMA foreign_keys=OFF')
    try {
      this.transaction(() => this.applyMigration(migration))
    } finally {
      this.database.exec('PRAGMA foreign_keys=ON')
    }
  }

  userVersion(): number {
    return Number(this.database.prepare('PRAGMA user_version').get()!.user_version)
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
    this.statements.clear()
    this.database.close()
    this.closed = true
    if (!this.sawStorageError) {
      try { writeFileSync(this.cleanMarkerPath, 'ok\n', { mode: 0o600 }) } catch { /* best effort */ }
    }
  }

  private assertSynchronous(result: unknown): void {
    if (result && typeof (result as { then?: unknown }).then === 'function')
      fail('bad_request', 'Profile database transactions cannot await asynchronous work.')
  }

  private translate(error: unknown): Error {
    if (error instanceof RunStoreError) return error
    const errcode = (error as { errcode?: number })?.errcode
    const code = errcode === undefined ? undefined : errcode & 255
    if (code === SQLITE_FULL || code === SQLITE_IOERR) {
      if (code === SQLITE_IOERR) this.markNeedsQuickCheck()
      return new RunStoreError('storage_full', 'Profile database storage is full or failing.', {
        cause: error
      })
    }
    if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) {
      this.markNeedsQuickCheck()
      return new RunStoreError('storage_corrupt', 'Profile database is corrupt.', { cause: error })
    }
    if (code === SQLITE_CONSTRAINT)
      return new RunStoreError('conflict', 'Stored uniqueness or integrity constraint failed.', {
        cause: error
      })
    return error instanceof Error
      ? error
      : new RunStoreError('internal', 'Profile database operation failed.', { cause: error })
  }
}
