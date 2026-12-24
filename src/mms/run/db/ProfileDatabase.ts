import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { Worker, WorkerOptions } from 'node:worker_threads'
import { WAL_SIZE_LIMIT_BYTES, WalCheckpointer, type WalCheckpointStatus } from '../../data/walCheckpointer'
import { isDaemonEndCause } from '../types'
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
  /**
   * Whether this connection owns the profile's clean-shutdown marker lifecycle.
   * Inspection tools such as `RunFsck` must pass `false` so they never stamp a clean marker
   * while a live daemon owner is running. Defaults to `true`.
   */
  owner?: boolean
  /** The steps `migrate` will apply: one that `readsAll` and is due has the file read into memory before it is opened. */
  migrations?: readonly Migration[]
  /** How often the WAL is checked for a background checkpoint (0 disables the timer). */
  checkpointIntervalMs?: number
  /** Starts the checkpoint worker; tests pass one that throws. */
  createCheckpointWorker?: (source: string, options: WorkerOptions) => Worker
}

export interface Migration {
  version: number
  sql: string
  /** It makes SQLite read a big table whole. */
  readsAll?: boolean
}

/**
 * The oldest schema each profile database can be upgraded from: the version of its starting schema (the first of
 * `RUN_MIGRATIONS` and `BOTS_MIGRATIONS`).
 */
export const OLDEST_SCHEMA: Readonly<Record<string, number>> = { run: 25, bots: 13 }

/** Opens a profile's database only to read it, before the profile itself does. */
export function openReadOnly(path: string): DatabaseSync {
  // What a crash left in the WAL counts, so SQLite reads it. That makes the scratch file `-shm`, which holds no data;
  // avoiding it would take a copy of a database of several GB. Without a WAL, `immutable` keeps SQLite from making any file.
  const url = pathToFileURL(path)
  if (!statSync(`${path}-wal`, { throwIfNoEntry: false })?.size) url.searchParams.set('immutable', '1')
  const database = new DatabaseSync(url, { readOnly: true })
  database.exec('PRAGMA busy_timeout=5000')
  return database
}

/**
 * Refuses `<profileHome>/<name>/<name>.db` when its schema is older than `OLDEST_SCHEMA`, or when it has tables but no
 * schema version, before anything writes to it: the database and its WAL are only read. A missing or empty file is a new
 * database. SQLite's own error for a file it cannot read is passed on. Returns the schema version, 0 for a new database.
 */
function refuseOldDatabase(profileHome: string, name: string): number {
  const path = join(profileHome, name, `${name}.db`)
  if (!statSync(path, { throwIfNoEntry: false })) return 0
  const database = openReadOnly(path)
  let version: number
  let tables: number
  try {
    version = Number(database.prepare('PRAGMA user_version').get()!.user_version)
    tables = Number(database.prepare('SELECT count(*) AS n FROM sqlite_master').get()!.n)
  } finally {
    database.close()
  }
  if (version === 0 ? tables === 0 : version >= (OLDEST_SCHEMA[name] ?? 1)) return version
  return fail(
    'data_too_old',
    version === 0
      ? `Mousse did not open this profile because it does not recognize the data in ${path}, which it left unchanged.`
      : `Mousse did not open this profile because ${path} is from a version too old to read, and left it unchanged: open it once with Mousse 0.3.0, then with this version again.`
  )
}

/**
 * Refuses a profile with a database too old to upgrade, before anything of the profile is opened or written, its
 * settings included. It says only that: what else is wrong with a database shows when it is opened (`openRunStore` for
 * run.db; a bots.db that does not open turns only the bots off, `openPersonalBots`).
 */
export function refuseOldProfile(profileHome: string): void {
  for (const name of Object.keys(OLDEST_SCHEMA)) {
    try {
      refuseOldDatabase(profileHome, name)
    } catch (error) {
      if (error instanceof RunStoreError) throw error
    }
  }
}

/**
 * Reads a database file and its WAL once from start to end, so the system has them in memory. `quick_check` reads every
 * page in the order of the tables: on a file of 700 MB that is not in memory that takes 17 s, and 1 s after this. Closing
 * the file drops every lock this process holds on it (POSIX), so never call it while the process has the database open.
 */
function readWhole(path: string): void {
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024)
  for (const name of [path, `${path}-wal`]) {
    try {
      const file = openSync(name, 'r')
      try {
        while (readSync(file, buffer, 0, buffer.length, null) > 0);
      } finally {
        closeSync(file)
      }
    } catch {
      // No WAL, or SQLite says what is wrong with the file.
    }
  }
}

// SQLite primary result codes (node:sqlite reports extended codes in `errcode`).
const SQLITE_IOERR = 10
const SQLITE_CORRUPT = 11
const SQLITE_FULL = 13
const SQLITE_CONSTRAINT = 19
const SQLITE_NOTADB = 26

const END_CAUSE_FILE = 'daemon-end-cause'
/** End causes of a daemon that shut down on purpose and drained; any other cause, or none, was a crash. */
const CLEAN_END_CAUSES: ReadonlySet<string> = new Set(['requested', 'update', 'quit'])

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
  private readonly owner: boolean
  private readonly cleanMarkerPath: string
  private readonly needsCheckMarkerPath: string
  private readonly checkpointer: WalCheckpointer
  private sawStorageError = false
  private depth = 0
  private doomed: unknown
  private deferred: Array<() => void> = []
  private undos: Array<() => void> = []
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
    this.owner = options.owner !== false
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
      const schema = refuseOldDatabase(profile, name)
      const readsAll = shouldCheck || (schema > 0 && options.migrations?.some((step) => step.readsAll && step.version > schema))
      // Only the owner: an inspection may share its process with the owner, which has the database open.
      if (readsAll && this.owner) readWhole(this.path)
      this.database = new DatabaseSync(this.path)
    } catch (error) {
      throw this.translate(error)
    }
    try {
      chmodSync(this.path, 0o600)
      // Keep durability at FULL. No checkpoint inside a commit on the main thread: `WalCheckpointer` runs PASSIVE
      // checkpoints in a worker. Once one has copied the whole WAL back, the next commit trims the file.
      this.database.exec(
        `PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES};`
      )
      if (shouldCheck) {
        this.verifyQuickCheck()
        this.clearNeedsQuickCheck()
      }
      this.ranQuickCheck = shouldCheck
      // Only the owner consumes the clean-shutdown marker so inspection tools never mask a crash.
      if (this.owner) this.removeFileBestEffort(this.cleanMarkerPath)
    } catch (error) {
      this.database.close()
      this.closed = true
      throw this.translate(error)
    }
    this.checkpointer = new WalCheckpointer({
      label: 'run-db',
      databasePath: this.path,
      now: this.clock,
      intervalMs: options.checkpointIntervalMs,
      createWorker: options.createCheckpointWorker,
      foregroundPassive: () => this.foregroundPassiveCheckpoint(),
      // An IO or corruption error in any checkpoint, worker or foreground, asks for `quick_check` on the next open, as
      // any other statement's does.
      onCheckpointError: (error) => void this.translate(error)
    })
    this.checkpointer.start()
  }

  private shouldRunQuickCheck(name: string, existed: boolean, force: boolean): boolean {
    if (force) return true
    if (!existed) return false
    if (existsSync(this.needsCheckMarkerPath)) return true
    if (!existsSync(this.cleanMarkerPath)) return true
    // The clean marker says the owner closed the database; the end cause says why the daemon went down. Only a
    // deliberate end counts as clean: `live`, `crash`, `storage_full`, an unknown cause or a missing file is a crash.
    if (name === 'run') {
      let cause: string | undefined
      try {
        cause = readFileSync(join(this.directory, END_CAUSE_FILE), 'utf8').trim().split(/\s+/)[1]
      } catch {
        return true
      }
      if (!isDaemonEndCause(cause) || !CLEAN_END_CAUSES.has(cause)) return true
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

  /** The WAL and its checkpoints, for diagnostics: size, worker failures, the last checkpoint. */
  walCheckpointStatus(): WalCheckpointStatus {
    return this.checkpointer.status()
  }

  /** Runs one checkpoint tick now (the timer's work), resolving when it is done. */
  checkpointWal(): Promise<void> {
    return this.checkpointer.tick()
  }

  /** PASSIVE on this connection without waiting for any lock; `undefined` inside a transaction or once closed. */
  private foregroundPassiveCheckpoint(): { busy: number; log: number; checkpointed: number } | undefined {
    if (this.closed || this.depth > 0) return undefined
    this.database.exec('PRAGMA busy_timeout=0')
    try {
      const row = (this.database.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() ?? {}) as Record<string, unknown>
      return { busy: Number(row.busy ?? 0), log: Number(row.log ?? 0), checkpointed: Number(row.checkpointed ?? 0) }
    } finally {
      this.database.exec('PRAGMA busy_timeout=5000')
    }
  }

  get inTransaction(): boolean {
    return this.depth > 0
  }

  /** Cached prepared statement on this connection; direct reads/writes translate IO and corruption errors. */
  statement(sql: string): StatementSync {
    if (this.closed) fail('internal', 'Profile database is closed.')
    let statement = this.statements.get(sql)
    if (!statement) {
      let raw: StatementSync
      try {
        raw = this.database.prepare(sql)
      } catch (error) {
        throw this.translate(error)
      }
      const wrap = <K extends 'get' | 'all' | 'run'>(method: K): void => {
        const orig = raw[method].bind(raw) as (...args: unknown[]) => unknown
        raw[method] = ((...args: unknown[]) => {
          try {
            return orig(...args)
          } catch (error) {
            throw this.translate(error)
          }
        }) as StatementSync[K]
      }
      wrap('get')
      wrap('all')
      wrap('run')
      statement = raw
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
      const undos = this.undos.reverse()
      this.undos = []
      this.depth = 0
      for (const undo of undos) {
        try {
          undo()
        } catch {
          /* The others are still undone, and the caller hears what failed first. */
        }
      }
      throw this.translate(error)
    } finally {
      this.undos = []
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

  /** Runs `undo` if the outermost transaction does not commit, the last one first: for what goes with it but is kept elsewhere. */
  onRollback(undo: () => void): void {
    if (this.depth) this.undos.push(undo)
  }

  checkpoint(point: string): void {
    this.fault?.(point)
  }

  /**
   * Applies migrations newer than `PRAGMA user_version`, each in its own transaction, and
   * records them in `run_schema_migrations`. Refuses a database newer than the known schema
   * (the constructor refused one too old).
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
      this.transaction(() => this.applyMigration(migration))
    }
  }

  private applyMigration(migration: Migration): void {
    this.database.exec(migration.sql)
    this.database.exec(
      'CREATE TABLE IF NOT EXISTS run_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT'
    )
    this.database
      .prepare('INSERT INTO run_schema_migrations(version, applied_at) VALUES(?, ?)')
      .run(migration.version, new Date(this.clock()).toISOString())
    this.checkpoint('migration.beforeCommit')
    this.database.exec(`PRAGMA user_version=${migration.version}`)
  }

  userVersion(): number {
    return Number(this.database.prepare('PRAGMA user_version').get()!.user_version)
  }

  close(): void {
    if (this.closed) return
    if (this.depth) fail('internal', 'Cannot close a database during a transaction.')
    this.checkpointer.stop()
    this.statements.clear()
    this.database.close()
    this.closed = true
    if (this.owner && !this.sawStorageError) {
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
