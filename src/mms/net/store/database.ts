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
  writeSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Worker, WorkerOptions } from 'node:worker_threads'
import { createHash, randomUUID } from 'node:crypto'
import { NetError, STORE_TXN_MAX_BYTES, STORE_TXN_MAX_ROWS } from '../../../shared/net'
import type { Clock } from '../contracts'
import { systemClock } from '../clock'
import { canonicalJson } from '../sync/codec'
import { syncDirectory } from './directorySync'
import { convertDevices } from './convertDevices'
import { WAL_SIZE_LIMIT_BYTES, WalCheckpointer, type WalCheckpointStatus } from '../../data/walCheckpointer'

export type StoreFault = (point: string) => void

/** The most a database may hold in use for `rewrite`: it holds the connection while it copies that much. */
export const REWRITE_MAX_IN_USE_BYTES = 128 * 1024 * 1024
export interface DatabaseOptions {
  profileDir: string
  clock?: Clock
  fault?: StoreFault
  /** How often the WAL is checked for a background checkpoint (0 disables the timer). */
  checkpointIntervalMs?: number
  /** Starts the checkpoint worker; tests pass one that throws. */
  createCheckpointWorker?: (source: string, options: WorkerOptions) => Worker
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

/** Keychain recovery may set the folder aside only after recognizing the database it holds, one of the step before too. */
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

/** One transaction boundary for every participating ledger, on one connection at `synchronous=FULL` that is never changed. */
export class NetDatabase {
  readonly path: string
  readonly directory: string
  readonly clock: Clock
  readonly fault?: StoreFault
  private readonly checkpointer: WalCheckpointer
  readonly database: DatabaseSync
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
    this.checkpointer = new WalCheckpointer({
      label: 'net-db',
      databasePath: this.path,
      now: () => this.clock.now(),
      intervalMs: options.checkpointIntervalMs,
      createWorker: options.createCheckpointWorker,
      foregroundPassive: () => this.foregroundPassiveCheckpoint()
    })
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
      this.database.exec('BEGIN IMMEDIATE')
      try {
        const found = checkSchema(this.database, wasEstablished)
        const integrity = this.database.prepare('PRAGMA quick_check').all()
        if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok')
          fail('storage_corrupt', 'Net database failed its integrity check; recovery is required.')
        if (found === 'empty') {
          this.database.exec(STEP_2 + STEP_3 + STEP_3_ENDS + STEP_4 + STEP_5)
          this.database.exec(`PRAGMA user_version=${NET_SCHEMA_VERSION}`)
          this.checkpoint('database.initialize.beforeCommit')
        } else if (found !== NET_SCHEMA_VERSION) {
          if (found === 2) {
            this.database.exec(STEP_3)
            convertDevices(this.database)
            this.database.exec(STEP_3_ENDS)
          }
          if (found < 4) this.database.exec(STEP_4)
          this.database.exec(STEP_5)
          this.database.exec(`PRAGMA user_version=${NET_SCHEMA_VERSION}`)
          checkSchema(this.database, true)
          this.checkpoint('database.update.beforeCommit')
        }
        this.database.exec(DEVICE_TICKS)
        this.database.exec('COMMIT')
      } catch (error) {
        this.database.exec('ROLLBACK')
        throw error
      }
      chmodSync(this.path, 0o600)
      // No checkpoint inside a commit on the main thread: `WalCheckpointer` runs PASSIVE checkpoints in a worker. Once
      // a checkpoint has copied the whole WAL back, the next commit trims the file (`journal_size_limit`).
      this.database.exec(
        `PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES}`
      )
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
      this.checkpointer.start()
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
    this.notify(deferred)
    return result
  }
  private notify(observers: Array<() => void>): void {
    for (const notify of observers) {
      try {
        notify()
      } catch {
        /* An observer cannot undo durable commit. */
      }
    }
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
    if (this.closed || this.depth) return undefined
    this.database.exec('PRAGMA busy_timeout=0')
    try {
      const row = (this.database.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() ?? {}) as Record<string, unknown>
      return { busy: Number(row.busy ?? 0), log: Number(row.log ?? 0), checkpointed: Number(row.checkpointed ?? 0) }
    } finally {
      this.database.exec('PRAGMA busy_timeout=5000')
    }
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
   * Gives every free page back to the disk by rewriting the file (`VACUUM`), after much was deleted at once. Answers
   * whether it did: not while more than `REWRITE_MAX_IN_USE_BYTES` is in use, the disk has no room for twice what is in
   * use, or a reader holds the file. The new content is built in memory, never in the system temp folder, and goes
   * through the write-ahead log, so a rewrite that fails leaves the database as it was.
   *
   * It is one synchronous call (about a tenth of a second for 27 MiB in use). It keeps the row ids of tables with a
   * primary key: `net_outbox` hands its row id out as a cursor (`SpaceProfileService`, `SpaceLocalService`).
   */
  rewrite(): boolean {
    if (this.closed) fail('internal', 'Net database is closed.')
    if (this.depth) fail('internal', 'Net storage cannot be rewritten during a transaction.')
    if (this.writeFault) fail(this.writeFault, 'Net writes are suspended until recovery.')
    const inUse = (this.pragma('page_count') - this.pragma('freelist_count')) * this.pragma('page_size')
    const disk = statfsSync(this.directory)
    if (inUse > REWRITE_MAX_IN_USE_BYTES || Number(disk.bavail) * Number(disk.bsize) < 2 * inUse + 64 * 1024 * 1024)
      return false
    this.database.exec('PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY')
    try {
      this.database.exec('VACUUM')
      return true
    } catch (error) {
      const primary = ((error as { errcode?: number })?.errcode ?? 0) & 255
      if (primary === 5) return false
      // A full disk here is not a full disk for a write: only corruption stops the writes.
      if (primary === 13) throw new NetError('storage_full', undefined, { cause: error })
      throw this.translate(error)
    } finally {
      // Fold the log back in, which shrinks the file, unless a reader holds it: the next checkpoint does it then.
      try {
        this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        /* The next checkpoint does it. */
      }
      this.database.exec('PRAGMA busy_timeout=5000; PRAGMA temp_store=DEFAULT')
    }
  }
  private pragma(name: 'freelist_count' | 'page_count' | 'page_size'): number {
    return Number(Object.values(this.database.prepare(`PRAGMA ${name}`).get()!)[0])
  }
  close(): void {
    if (this.closed) return
    if (this.depth) fail('internal', 'Cannot close a database during a transaction.')
    this.checkpointer.stop()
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
export const NET_SCHEMA_VERSION = 5

/** The layout up to step 2. Never changed again: a new database is made by the steps an older one goes through. */
const STEP_2 = `
CREATE TABLE net_streams(id TEXT PRIMARY KEY, descriptor TEXT NOT NULL, space_id TEXT, kind TEXT NOT NULL, epoch INTEGER NOT NULL, head INTEGER NOT NULL, cursor INTEGER NOT NULL, retained INTEGER NOT NULL, active_generation TEXT NOT NULL) STRICT;
CREATE TABLE net_generations(id TEXT PRIMARY KEY, stream TEXT NOT NULL REFERENCES net_streams(id), state TEXT NOT NULL, epoch INTEGER NOT NULL, through_seq INTEGER NOT NULL, projection INTEGER NOT NULL) STRICT;
CREATE TABLE net_snapshot_progress(generation TEXT PRIMARY KEY REFERENCES net_generations(id) ON DELETE CASCADE, progress TEXT NOT NULL) STRICT;
CREATE TABLE net_records(generation TEXT NOT NULL REFERENCES net_generations(id), epoch INTEGER NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, recv_ts INTEGER NOT NULL, envelope BLOB NOT NULL, sig BLOB NOT NULL, PRIMARY KEY(generation,epoch,seq), UNIQUE(generation,id)) STRICT;
CREATE TABLE net_event_ids(stream TEXT NOT NULL REFERENCES net_streams(id), id TEXT NOT NULL, epoch INTEGER NOT NULL, seq INTEGER NOT NULL, recv_ts INTEGER NOT NULL, payload_hash TEXT NOT NULL, signature_hash TEXT NOT NULL, PRIMARY KEY(stream,id)) STRICT;
CREATE INDEX net_event_positions ON net_event_ids(stream,epoch,seq);
CREATE INDEX net_record_positions ON net_records(epoch,seq);
-- Its row id is a cursor handed to callers: the TEXT primary key keeps it across a VACUUM (see rewrite).
CREATE TABLE net_outbox(id TEXT PRIMARY KEY, stream TEXT NOT NULL, space_id TEXT, envelope BLOB NOT NULL, sig BLOB NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL, created_at INTEGER NOT NULL, error TEXT, epoch INTEGER, seq INTEGER) STRICT;
CREATE INDEX net_outbox_stream ON net_outbox(stream,created_at,id);
CREATE TABLE net_executions(id TEXT PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, trigger TEXT NOT NULL, payload_hash TEXT NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result TEXT, error TEXT, binding TEXT, UNIQUE(scope,target,trigger)) STRICT;
CREATE TABLE net_blobs(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, sealed INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE net_blob_orphans(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE net_blob_gc(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL) STRICT;
CREATE TABLE net_blob_refs(blob TEXT NOT NULL REFERENCES net_blobs(id), stream TEXT NOT NULL REFERENCES net_streams(id), event TEXT NOT NULL, PRIMARY KEY(blob,stream,event)) STRICT;
CREATE TABLE net_uploads(id TEXT PRIMARY KEY, blob TEXT NOT NULL, bytes INTEGER NOT NULL, sealed INTEGER NOT NULL, offset INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE net_node_policy(node TEXT PRIMARY KEY, blocked INTEGER NOT NULL CHECK(blocked IN (0,1)), max_permission_mode TEXT NOT NULL, terminal INTEGER NOT NULL CHECK(terminal IN (0,1)), editor INTEGER NOT NULL DEFAULT 0 CHECK(editor IN (0,1)), bots TEXT NOT NULL DEFAULT 'use' CHECK(bots IN ('off','use','full')), agent_reach TEXT NOT NULL DEFAULT 'launched', work INTEGER NOT NULL DEFAULT 1 CHECK(work IN (0,1)), created_at INTEGER NOT NULL) STRICT;
CREATE TABLE bridge_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, node TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('change','refused')), method TEXT NOT NULL, thread TEXT, project TEXT, outcome TEXT NOT NULL, actor TEXT) STRICT;
CREATE INDEX bridge_audit_node ON bridge_audit(node,kind,id);
CREATE TABLE bridge_audit_reads(node TEXT NOT NULL, hour INTEGER NOT NULL, calls INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(node,hour)) STRICT;
CREATE TABLE remote_thread_order(node TEXT NOT NULL, thread TEXT NOT NULL, position REAL NOT NULL, PRIMARY KEY(node,thread)) STRICT;
CREATE TABLE remote_thread_opened(node TEXT NOT NULL, thread TEXT NOT NULL, opened_at INTEGER NOT NULL, PRIMARY KEY(node,thread)) STRICT;
CREATE TABLE net_connections(node TEXT PRIMARY KEY, state TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE net_lan_port(singleton INTEGER PRIMARY KEY CHECK(singleton=1), port INTEGER NOT NULL) STRICT;
CREATE TABLE net_lan_last_address(node TEXT PRIMARY KEY, address TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE net_update_rollout(singleton INTEGER PRIMARY KEY CHECK(singleton=1), value TEXT NOT NULL) STRICT;
-- What the account's authority last said each device is (\`AuthorityNodeKinds\`).
CREATE TABLE net_authority_node_kinds(node TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('computer','phone')), authority TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
`

/**
 * Step 3: who somebody is decides what they may do here, not their device. A device in `net_node_person` is that person's;
 * one of a person whose id is the device's own is nobody's yet, and may do what it could before there were people
 * (`convertDevices`). A device in neither may do nothing.
 */
const STEP_3 = `
CREATE TABLE net_person(id TEXT PRIMARY KEY, name TEXT NOT NULL, level TEXT NOT NULL CHECK(level IN ('off','read','full')), projects TEXT CHECK(projects IS NULL OR (level='read' AND json_valid(projects) AND json_type(projects)='array')), CHECK(id!='me' OR level='full')) STRICT;
CREATE TABLE net_node_person(node TEXT PRIMARY KEY, person TEXT NOT NULL REFERENCES net_person(id)) STRICT;
INSERT INTO net_person(id,name,level) VALUES('me','Me','full');
ALTER TABLE bridge_audit ADD COLUMN person TEXT;
`
/** Once the devices are converted. */
const STEP_3_ENDS = 'DROP TABLE net_node_policy;'

/** Step 4: what a device may do is said for the device itself, and nobody asks whose it is. Each keeps what it had. */
const STEP_4 = `
CREATE TABLE net_device_access(node TEXT PRIMARY KEY, level TEXT NOT NULL CHECK(level IN ('off','read','full')), projects TEXT CHECK(projects IS NULL OR (level='read' AND json_valid(projects) AND json_type(projects)='array'))) STRICT;
INSERT INTO net_device_access SELECT n.node,p.level,p.projects FROM net_node_person n JOIN net_person p ON p.id=n.person;
DROP TABLE net_node_person;
DROP TABLE net_person;
ALTER TABLE bridge_audit DROP COLUMN person;
`

/** The projects ticked for a device when it was last Read-only, kept while it is Off or Full. An addition an older build leaves alone. */
const DEVICE_TICKS = 'CREATE TABLE IF NOT EXISTS net_device_ticks(node TEXT PRIMARY KEY, projects TEXT NOT NULL) STRICT'

const STEP_5 = `
ALTER TABLE net_device_access ADD COLUMN full_period TEXT;
UPDATE net_device_access SET full_period=lower(hex(randomblob(16))) WHERE level='full';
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

const definitionsOf = new Map<number, ReadonlyMap<string, string>>()
function schemaDefinitions(version: number): ReadonlyMap<string, string> {
  let definitions = definitionsOf.get(version)
  if (!definitions) {
    const reference = new DatabaseSync(':memory:')
    try {
      reference.exec([STEP_2, STEP_3 + STEP_3_ENDS, STEP_4, STEP_5].slice(0, version - 1).join(''))
      definitions = new Map(schemaObjects(reference).map((row) => [String(row.name), String(row.sql)]))
      definitionsOf.set(version, definitions)
    } finally {
      reference.close()
    }
  }
  return definitions
}

/** The step a database is at, its layout checked; `empty` when the caller may create it. */
function checkSchema(database: DatabaseSync, established: boolean): 'empty' | 2 | 3 | 4 | 5 {
  const version = schemaVersion(database)
  if (version > NET_SCHEMA_VERSION) fail('downgrade_unsupported', 'Net database has a newer schema.')
  if (!established && isEmptySchema(database)) return 'empty'
  if (version !== 2 && version !== 3 && version !== 4 && version !== 5)
    fail('unsupported_version', 'Net database has an unsupported schema version.')

  // Several services own additional tables in this file. Check the Net store's definitions without touching
  // their tables or any retired metadata, and before startup recovery can remove any staging rows.
  const definitions = schemaDefinitions(version)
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
  return version
}
