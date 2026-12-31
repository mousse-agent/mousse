/**
 * Everything that touches a `thread.db`. It runs inside the thread database workers (see `threadDbClient.ts`), never
 * on the daemon's event loop, except in tests that run it in-process.
 *
 * One connection per database and worker, opened only for a file that exists (a moved or deleted thread folder is
 * never recreated empty), checked against the file's inode on every use, and closed after a short idle time.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { closeSync, existsSync, fsyncSync, linkSync, openSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { existingSqliteFileUri, sqliteFilePath } from '../sqliteFilePath'
import { compose, rowFields, type StoredThreadData } from './collections'
import { formatCursor, parseCursor } from '../../../shared/pageCursor'
import { keepImagesWithin } from '../../protocol/transcriptPaging'
import { ThreadIndex, type IndexHit, type IndexSearchRequest, type IndexTarget } from './threadIndex'
import { latestModelHeadEntryId } from '../../orchestrator/sliceRecentExchanges'
import type { ChatMessage } from '../../../shared/types'
import { collectBlobs, encodeRow, hydratePayload, parseBlobPaths, repairInlineImages, writeBlob, type BlobData, type BlobPath } from './threadBlobs'
import { skeletonOf } from './jsonSkeleton'
import { COMPRESS_MIN_BYTES, encodePayload, PAYLOAD_TEXT, registerPayloadText } from './payloadCodec'

export const THREAD_DB_FILE = 'thread.db'
/** The format new databases have. */
export const THREAD_DB_FORMAT = 2
/**
 * Format 2 whose large payloads may be compressed (`payloadCodec.ts`). Only `convertPayloads` makes one.
 * Not 3: that was planned for rows with other blobs and never written, so a format-3 database is refused here.
 */
export const THREAD_DB_FORMAT_COMPRESSED = 4
/** Rows are spaced this far apart, so a message inserted between two others rarely moves anything. */
export const ORD_STEP = 1024

export interface DbInfo { seq: number; epoch: number; dbId: string; horizon: number }
/** A row as read; `seq` is the thread's sequence when it last changed. */
export interface DbRow { rid: number; coll: string; ord: number; seq: number; payload: string; hasBlobs?: boolean; missing?: BlobPath[] }
export interface DbStateRow { key: string; payload: string }
export interface DbLoad { info: DbInfo; rows: DbRow[]; state: DbStateRow[] }
export interface DbChanges extends DbLoad { removed: Array<{ rid: number; coll: string }>; removedState: string[]; reset: boolean }

export interface SaveRequest {
  baseSeq: number
  epochBump: boolean
  inserts: Array<{ tmp: number; coll: string; ord: number; payload: string; blobPaths?: string | null }>
  updates: Array<{ rid: number; coll: string; ord: number; payload?: string; blobPaths?: string | null }>
  /** Blobs the rows refer to, written before the transaction that commits them. */
  blobs?: BlobData[]
  /** Rows that referred to blobs were removed or rewritten: collect blobs nothing refers to any more. */
  collectBlobs?: boolean
  deletes: Array<{ rid: number; coll: string }>
  state: Array<{ key: string; payload: string | null }>
}
export type SaveResult = { ok: true; info: DbInfo; rids: number[] } | { ok: false; conflict: true; info: DbInfo }

/** What `convertPayloads` did: rows rewritten, the file's size around it, and whether the freed space was given back. */
export interface PayloadConversion { changed: number; bytesBefore: number; bytesAfter: number; rebuilt: boolean }

export interface ThreadDbSummary { seq: number; messages: number }
/** See `ThreadDbEngine.gauge`. */
export interface ThreadDbGauge { contextState?: string; headEntryId?: string | null; latest?: string }
/** How many of the newest transcript messages the gauge looks through for the newest token count. */
export const GAUGE_TOKEN_LOOKBACK = 500

export interface MessagePageRequest {
  before?: string
  after?: string
  limit: number
  maxBytes: number
  images?: boolean
  /**
   * With `images`: the base64 characters of image data the page keeps, newest image first (`keepImagesWithin`); older
   * images keep only their name and type, and a message is measured as it is returned. For a newest page only.
   */
  imageBudget?: number
}
export interface MessagePage {
  info: DbInfo
  /** Message payloads (JSON), oldest first. */
  messages: string[]
  earlier?: { before: string; count: number }
  later?: { after: string; count: number }
  missing?: true
}


const SCHEMA = `
CREATE TABLE info(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE items(
  rid INTEGER PRIMARY KEY AUTOINCREMENT,
  coll TEXT NOT NULL,
  ord INTEGER NOT NULL,
  msg_id TEXT,
  role TEXT,
  kind TEXT,
  ts TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  changed_seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  blob_paths TEXT
);
CREATE INDEX items_order ON items(coll, ord, rid);
CREATE INDEX items_visible_order ON items(coll, ord, rid) WHERE hidden = 0;
CREATE INDEX items_changed ON items(changed_seq);
CREATE INDEX items_msg ON items(coll, msg_id);
CREATE TABLE state(key TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 1, changed_seq INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE TABLE removed(rid INTEGER NOT NULL, coll TEXT NOT NULL, changed_seq INTEGER NOT NULL, msg_id TEXT);
CREATE INDEX removed_changed ON removed(changed_seq);
`

/** Removal records kept for `changes`; older ones are dropped and a reader that far behind loads the thread again. */
const REMOVED_KEEP = 20_000

export class ThreadDbError extends Error {
  constructor(readonly code: 'missing' | 'format' | 'corrupt', message: string) {
    super(message)
    this.name = 'ThreadDbError'
  }
}

/** How long a statement waits for a lock another connection holds. */
const LOCK_WAIT_MS = 5_000

/** `ino` is a bigint: Windows file numbers do not fit a double, and two neighbours there round to the same one. */
interface Connection { db: DatabaseSync; ino: bigint; format: number; statements: Map<string, StatementSync>; timer?: ReturnType<typeof setTimeout> }

/** Flushes a file. Opened for writing: Windows flushes only a handle that may write. */
function fsyncFile(path: string): void {
  const fd = openSync(path, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** Flushes a folder's entries. Windows cannot open a folder to flush it; NTFS journals folder entries itself. */
function fsyncDir(path: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function configureStagedDatabase(db: DatabaseSync): void {
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;')
  // Set auto_vacuum before the first table and before starting a transaction.
  db.exec('PRAGMA auto_vacuum=INCREMENTAL')
}

function createSchema(db: DatabaseSync): void {
  db.exec(SCHEMA)
  db.exec(`PRAGMA user_version=${THREAD_DB_FORMAT}`)
}

/** The database's format; throws for one this build does not know, before anything in it changes. */
function threadDbFormat(db: DatabaseSync, path: string): number {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (version !== THREAD_DB_FORMAT && version !== THREAD_DB_FORMAT_COMPRESSED) throw new ThreadDbError('format', `Unsupported thread database format ${version} at ${path}`)
  return version
}

/** A file's size, 0 when there is none. */
const fileBytes = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0

/** One hash over every row's identity and JSON, however the payload is stored. */
function payloadDigest(db: DatabaseSync): string {
  const hash = createHash('sha256')
  for (const row of db.prepare(`SELECT rid, ${PAYLOAD_TEXT} AS payload FROM items ORDER BY rid`).iterate() as Iterable<{ rid: number; payload: string }>) {
    hash.update(`${row.rid}:${Buffer.byteLength(row.payload)}:`).update(row.payload)
  }
  return hash.digest('hex')
}

/** Adds `items_visible_order` once to existing format-2 databases so `page()` counts stay index-only. */
function ensureVisibleOrderIndex(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'items_visible_order'").get()) return
  try {
    db.exec('CREATE INDEX IF NOT EXISTS items_visible_order ON items(coll, ord, rid) WHERE hidden = 0')
  } catch (error) {
    // A read-only database or contended open still serves pages through `items_order`.
    const message = error instanceof Error ? error.message : String(error)
    if (!/readonly|locked|busy/i.test(message)) throw error
  }
}

function readInfo(db: DatabaseSync): DbInfo {
  const values = new Map<string, string>()
  for (const row of db.prepare("SELECT key, value FROM info WHERE key IN ('seq', 'epoch', 'dbId', 'horizon')").all() as Array<{ key: string; value: string }>) {
    values.set(row.key, row.value)
  }
  return { seq: Number(values.get('seq') ?? 0), epoch: Number(values.get('epoch') ?? 1), dbId: values.get('dbId') ?? '', horizon: Number(values.get('horizon') ?? 0) }
}

/** Rows as read from the table, with their blobs put back (image data too, unless `images` is false). */
function hydrateRows(dir: string, raw: Array<DbRow & { blob_paths: string | null }>, options: { images?: boolean | 'presence' } = {}): DbRow[] {
  return raw.map((row) => {
    const base = { rid: row.rid, coll: row.coll, ord: row.ord, seq: row.seq }
    if (!row.blob_paths) return { ...base, payload: repairInlineImages(row.payload) ?? row.payload }
    const hydrated = hydratePayload(dir, row.payload, row.blob_paths, options)
    return { ...base, payload: repairInlineImages(hydrated.payload) ?? hydrated.payload, hasBlobs: true, ...(hydrated.missing.length ? { missing: hydrated.missing } : {}) }
  })
}

/** The cursor of a transcript row: its message id, and its occurrence when the id repeats. */
function rowCursor(db: DatabaseSync, row: { rid: number; ord: number; payload: string; msg_id: string | null }): string {
  const id = row.msg_id ?? String((JSON.parse(row.payload) as { id?: unknown }).id)
  // Occurrences among visible messages only, as a loaded transcript counts them.
  const total = Number((db.prepare("SELECT count(*) AS n FROM items WHERE coll = 'm' AND hidden = 0 AND msg_id = ?").get(id) as { n: number }).n)
  if (total <= 1) return id
  const earlier = db.prepare("SELECT count(*) AS n FROM items WHERE coll = 'm' AND hidden = 0 AND msg_id = ? AND (ord < ? OR (ord = ? AND rid < ?))").get(id, row.ord, row.ord, row.rid) as { n: number }
  return formatCursor(id, Number(earlier.n), true)
}

function loadFrom(db: DatabaseSync, dir: string): DbLoad {
  db.exec('BEGIN')
  try {
    const info = readInfo(db)
    const rows = hydrateRows(dir, db.prepare(`SELECT rid, coll, ord, changed_seq AS seq, ${PAYLOAD_TEXT} AS payload, blob_paths FROM items WHERE coll NOT IN ('c:a', 'c:r') ORDER BY coll, ord, rid`).all() as never)
    const state = db.prepare("SELECT key, payload FROM state WHERE key != 'context'").all() as unknown as DbStateRow[]
    return { info, rows, state }
  } finally {
    db.exec('COMMIT')
  }
}

/** Builds the thread's data back from loaded rows. */
export function dataFromLoad(load: DbLoad): StoredThreadData {
  const collections = new Map<string, unknown[]>()
  for (const row of load.rows) {
    let list = collections.get(row.coll)
    if (!list) collections.set(row.coll, (list = []))
    list.push(JSON.parse(row.payload))
  }
  const state = new Map<string, unknown>(load.state.map((row) => [row.key, JSON.parse(row.payload)]))
  return compose(collections, state)
}

/** The most thread databases the write worker keeps open; past it, the least recently used closes. */
export const WRITE_WORKER_MAX_OPEN = 32

/**
 * How long the write worker keeps an idle thread database open. Its WAL is checkpointed on the maintenance worker well
 * before (`CHECKPOINT_AFTER_SAVE_MS`), so the checkpoint SQLite runs as the connection closes has (almost) nothing left.
 */
export const THREAD_DB_WRITE_IDLE_CLOSE_MS = 60_000

export class ThreadDbEngine {
  /** Open connections, least recently used first: each use moves its connection to the end. */
  private readonly connections = new Map<string, Connection>()
  /**
   * Databases written through this engine whose WAL was left behind when their connection closed (another connection
   * was open, so SQLite did not checkpoint it): `closeAll(true)` and `quiesce` checkpoint them too.
   */
  private readonly unflushed = new Set<string>()
  /** Databases written through this engine since their connection opened (`save`, `appendConsumed`). */
  private readonly written = new Set<string>()

  /** `onOpenCount` hears the number of open connections each time it changes (the memory monitor's shared counter). */
  constructor(private readonly options: {
    idleCloseMs: number
    checkpointOnClose?: boolean
    onOpenCount?: (count: number) => void
    /** The most connections kept open; opening one more closes the least recently used (it checkpoints as it closes). */
    maxOpen?: number
  }) {}

  /** Open SQLite connections held by this engine (the memory monitor's count). */
  openCount(): number {
    return this.connections.size
  }

  private path(dir: string): string {
    return join(dir, THREAD_DB_FILE)
  }

  private open(dir: string): Connection {
    const path = this.path(dir)
    let stat
    try {
      stat = statSync(path, { bigint: true })
    } catch {
      this.close(dir)
      throw new ThreadDbError('missing', `No thread database at ${path}`)
    }
    let connection = this.connections.get(dir)
    if (connection && connection.ino !== stat.ino) {
      this.close(dir)
      connection = undefined
    }
    // Another build may have changed the format since this connection opened: it is refused, or opened again as it is now.
    if (connection) {
      let same = false
      try { same = threadDbFormat(connection.db, path) === connection.format } finally { if (!same) this.close(dir, false) }
      if (!same) connection = undefined
    }
    if (!connection) {
      const db = new DatabaseSync(sqliteFilePath(path))
      let format: number
      try {
        db.exec(`PRAGMA busy_timeout=${LOCK_WAIT_MS}`)
        threadDbFormat(db, path)
        registerPayloadText(db)
        db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
        // Read again now that the open WAL keeps `convertPayloads` out: it may have run since the first look.
        format = threadDbFormat(db, path)
        ensureVisibleOrderIndex(db)
      } catch (error) {
        db.close()
        throw error
      }
      connection = { db, ino: stat.ino, format, statements: new Map() }
      this.connections.set(dir, connection)
      this.options.onOpenCount?.(this.connections.size)
      const max = this.options.maxOpen
      if (max !== undefined) for (const oldest of this.connections.keys()) {
        if (this.connections.size <= max) break
        if (oldest !== dir) this.close(oldest)
      }
    } else {
      this.connections.delete(dir)
      this.connections.set(dir, connection)
    }
    if (connection.timer) clearTimeout(connection.timer)
    if (this.options.idleCloseMs > 0) {
      const timer = setTimeout(() => this.close(dir), this.options.idleCloseMs)
      timer.unref?.()
      connection.timer = timer
    }
    return connection
  }

  private statement(connection: Connection, sql: string): StatementSync {
    let statement = connection.statements.get(sql)
    if (!statement) connection.statements.set(sql, (statement = connection.db.prepare(sql)))
    return statement
  }

  exists(dir: string): boolean {
    return existsSync(this.path(dir))
  }

  /**
   * Closes the connection; checkpoints the WAL when requested (default matches `checkpointOnClose`), waiting up to
   * `readerWaitMs` for readers of older snapshots. Past that, what they still need stays in the WAL.
   */
  close(dir: string, checkpoint = this.options.checkpointOnClose !== false, readerWaitMs = LOCK_WAIT_MS): void {
    const connection = this.connections.get(dir)
    if (!connection) return
    this.connections.delete(dir)
    this.options.onOpenCount?.(this.connections.size)
    if (connection.timer) clearTimeout(connection.timer)
    if (checkpoint) try {
      connection.db.exec(`PRAGMA busy_timeout=${readerWaitMs}`)
      connection.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      const free = Number((connection.db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count)
      if (free > 256) connection.db.exec('PRAGMA incremental_vacuum')
    } catch {
      // A checkpoint that cannot run now runs at the next open.
    }
    connection.db.close()
    if (!this.written.delete(dir) && !this.unflushed.has(dir)) return
    let walBytes = 0
    try { walBytes = statSync(`${this.path(dir)}-wal`).size } catch { /* gone: SQLite checkpointed it at the last close */ }
    if (walBytes > 0) this.unflushed.add(dir)
    else this.unflushed.delete(dir)
  }

  /**
   * Copies what no reader still needs from the WAL into the database (`PASSIVE`: it waits for nobody and blocks no
   * writer), then gives free pages back. For the maintenance worker, on a connection of its own that does nothing else:
   * no schema change, no format or journal setup, and no new file.
   *
   * It runs only on the database file it was asked for (`ino`): a folder moved or replaced since has another file
   * there, or none. The file is checked once it is open and before the first statement, so SQLite has not looked at a
   * WAL yet and closing a wrong one leaves it as it was.
   */
  checkpoint(dir: string, ino: bigint, abandoned?: () => boolean): { busy: number; log: number; checkpointed: number; vacuumed: boolean } | { skipped: true } {
    const path = this.path(dir)
    let db: DatabaseSync
    try {
      db = new DatabaseSync(existingSqliteFileUri(path))
    } catch (error) {
      if (!existsSync(path)) return { skipped: true }
      throw error
    }
    this.options.onOpenCount?.(this.connections.size + 1)
    try {
      if (abandoned?.() || statSync(path, { bigint: true, throwIfNoEntry: false })?.ino !== ino) return { skipped: true }
      db.exec(`PRAGMA busy_timeout=${LOCK_WAIT_MS}; PRAGMA synchronous=FULL;`)
      const { busy, log, checkpointed } = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy: number; log: number; checkpointed: number }
      let vacuumed = false
      if (busy === 0 && log === checkpointed) {
        const free = Number((db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count)
        if (free > 256) {
          db.exec('PRAGMA incremental_vacuum')
          vacuumed = true
        }
      }
      return { busy, log, checkpointed, vacuumed }
    } finally {
      db.close()
      this.options.onOpenCount?.(this.connections.size)
    }
  }

  /**
   * Closes every connection. With `checkpoint`, also empties the WALs left behind earlier, without waiting for readers:
   * with many databases those waits add up, and a WAL a reader still needs is complete on disk and stays with its database.
   */
  closeAll(checkpoint = this.options.checkpointOnClose !== false): void {
    const leftBehind = checkpoint ? [...this.unflushed].filter((dir) => !this.connections.has(dir)) : []
    for (const dir of [...this.connections.keys()]) this.close(dir, checkpoint, 0)
    for (const dir of leftBehind) this.flushClosed(dir, 0)
  }

  /** Checkpoints a database closed with its WAL left behind, opening it again for that. */
  private flushClosed(dir: string, readerWaitMs?: number): void {
    if (!this.unflushed.has(dir)) return
    try {
      this.open(dir)
    } catch {
      this.unflushed.delete(dir)
      return
    }
    this.close(dir, true, readerWaitMs)
  }

  /** Closes the search index too (at shutdown; the read worker keeps it open between requests). */
  closeEverything(): void {
    this.closeAll()
    this.searchIndex?.close()
  }

  info(dir: string): DbInfo {
    return readInfo(this.open(dir).db)
  }

  load(dir: string): DbLoad {
    return loadFrom(this.open(dir).db, dir)
  }

  /** The thread's info and small state values (agents, tasks, headers) without its rows: no transcript is read. */
  state(dir: string): { info: DbInfo; state: DbStateRow[] } {
    const { db } = this.open(dir)
    db.exec('BEGIN')
    try {
      return { info: readInfo(db), state: db.prepare('SELECT key, payload FROM state').all() as unknown as DbStateRow[] }
    } finally {
      db.exec('COMMIT')
    }
  }

  /**
   * What the context gauge measures, without loading the transcript: the lightweight `contextState`
   * row, the latest model-delivered `headEntryId` (found by scanning newest transcript rows backwards),
   * and the newest transcript message that reports the tokens its turn used within `GAUGE_TOKEN_LOOKBACK`.
   * Returns empty when the thread has no stored `contextState`.
   */
  gauge(dir: string): ThreadDbGauge {
    const { db } = this.open(dir)
    db.exec('BEGIN')
    try {
      const header = db.prepare("SELECT payload FROM state WHERE key = 'contextState'").get() as { payload: string } | undefined
      if (!header) return {}
      // Find the latest model-delivered entry ID by walking newest transcript rows in small pages.
      let headEntryId: string | null = null
      const pageSize = 64
      for (let offset = 0; ; offset += pageSize) {
        const recent = db.prepare(`SELECT ${PAYLOAD_TEXT} AS payload FROM items WHERE coll = 'm' ORDER BY ord DESC, rid DESC LIMIT ? OFFSET ?`).all(pageSize, offset) as Array<{ payload: string }>
        if (recent.length === 0) break
        const parsed = recent.map((row) => JSON.parse(row.payload) as ChatMessage).reverse()
        headEntryId = latestModelHeadEntryId(parsed)
        if (headEntryId !== null || parsed.some((message) => message.kind === 'context_cleared') || recent.length < pageSize) break
      }
      // Only the newest messages are looked at: a runtime that never reports tokens would otherwise walk the whole
      // transcript.
      const latest = db.prepare(`SELECT rid, coll, ord, payload, blob_paths FROM (SELECT rid, coll, ord, ${PAYLOAD_TEXT} AS payload, blob_paths FROM items WHERE coll = 'm' ORDER BY ord DESC, rid DESC LIMIT ${GAUGE_TOKEN_LOOKBACK}) WHERE json_extract(payload, '$.responseMetadata.tokensUsed') IS NOT NULL ORDER BY ord DESC, rid DESC LIMIT 1`).get() as (DbRow & { blob_paths: string | null }) | undefined
      return {
        contextState: header.payload,
        headEntryId,
        ...(latest ? { latest: hydrateRows(dir, [latest], { images: false })[0]!.payload } : {})
      }
    } finally {
      db.exec('COMMIT')
    }
  }

  summary(dir: string): ThreadDbSummary {
    const connection = this.open(dir)
    const info = readInfo(connection.db)
    const count = this.statement(connection, "SELECT count(*) AS n FROM items WHERE coll = 'm'").get() as { n: number }
    return { seq: info.seq, messages: Number(count.n) }
  }

  /** Rows, state and removals newer than `since`. A reader behind the removal horizon or another epoch starts over. */
  changes(dir: string, since: number, epoch?: number): DbChanges {
    const { db } = this.open(dir)
    db.exec('BEGIN')
    try {
      const info = readInfo(db)
      if (since < info.horizon || (epoch !== undefined && epoch !== info.epoch)) {
        db.exec('COMMIT')
        const full = loadFrom(db, dir)
        return { ...full, removed: [], removedState: [], reset: true }
      }
      const rows = hydrateRows(dir, db.prepare(`SELECT rid, coll, ord, changed_seq AS seq, ${PAYLOAD_TEXT} AS payload, blob_paths FROM items WHERE changed_seq > ? AND coll NOT IN ('c:a', 'c:r') ORDER BY coll, ord, rid`).all(since) as never)
      const state = db.prepare("SELECT key, payload FROM state WHERE changed_seq > ? AND key != 'context'").all(since) as unknown as DbStateRow[]
      const removedRows = db.prepare('SELECT rid, coll FROM removed WHERE changed_seq > ?').all(since) as Array<{ rid: number; coll: string }>
      const removed = removedRows.filter((row) => !row.coll.startsWith('$state:'))
      const removedState = removedRows.filter((row) => row.coll.startsWith('$state:')).map((row) => row.coll.slice('$state:'.length))
      return { info, rows, state, removed, removedState, reset: false }
    } finally {
      if (db.isTransaction) db.exec('COMMIT')
    }
  }

  save(dir: string, request: SaveRequest): SaveResult {
    const connection = this.open(dir)
    this.written.add(dir)
    const { db } = connection
    // Blobs first: a row is never committed before what it refers to is on disk.
    for (const blob of request.blobs ?? []) writeBlob(dir, blob)
    db.exec('BEGIN IMMEDIATE')
    try {
      const info = readInfo(db)
      if (info.seq !== request.baseSeq) {
        db.exec('ROLLBACK')
        return { ok: false, conflict: true, info }
      }
      const seq = info.seq + 1
      const stored = connection.format === THREAD_DB_FORMAT_COMPRESSED ? encodePayload : (payload: string) => payload
      const remove = this.statement(connection, 'DELETE FROM items WHERE rid = ? AND coll = ?')
      const tombstone = this.statement(connection, 'INSERT INTO removed(rid, coll, changed_seq, msg_id) VALUES (?, ?, ?, ?)')
      const removedId = this.statement(connection, 'SELECT msg_id FROM items WHERE rid = ?')
      for (const entry of request.deletes) {
        const msgId = (removedId.get(entry.rid) as { msg_id: string | null } | undefined)?.msg_id ?? null
        remove.run(entry.rid, entry.coll)
        tombstone.run(entry.rid, entry.coll, seq, msgId)
      }
      const update = this.statement(connection, 'UPDATE items SET ord = ?, msg_id = ?, role = ?, kind = ?, ts = ?, hidden = ?, payload = ?, blob_paths = ?, rev = rev + 1, changed_seq = ? WHERE rid = ?')
      const move = this.statement(connection, 'UPDATE items SET ord = ?, changed_seq = ? WHERE rid = ?')
      for (const entry of request.updates) {
        if (entry.payload === undefined) {
          move.run(entry.ord, seq, entry.rid)
          continue
        }
        const fields = rowFields(entry.coll, JSON.parse(entry.payload))
        update.run(entry.ord, fields.msgId, fields.role, fields.kind, fields.ts, fields.hidden, stored(entry.payload), entry.blobPaths ?? null, seq, entry.rid)
      }
      const insert = this.statement(connection, 'INSERT INTO items(coll, ord, msg_id, role, kind, ts, hidden, changed_seq, payload, blob_paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      const rids: number[] = []
      for (const entry of request.inserts) {
        const fields = rowFields(entry.coll, JSON.parse(entry.payload))
        const result = insert.run(entry.coll, entry.ord, fields.msgId, fields.role, fields.kind, fields.ts, fields.hidden, seq, stored(entry.payload), entry.blobPaths ?? null)
        rids[entry.tmp] = Number(result.lastInsertRowid)
      }
      const upsertState = this.statement(connection, 'INSERT INTO state(key, changed_seq, payload) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, changed_seq = excluded.changed_seq, rev = rev + 1')
      const deleteState = this.statement(connection, 'DELETE FROM state WHERE key = ?')
      for (const entry of request.state) {
        if (entry.payload === null) {
          deleteState.run(entry.key)
          tombstone.run(0, `$state:${entry.key}`, seq)
        } else {
          upsertState.run(entry.key, seq, entry.payload)
        }
      }
      const setInfo = this.statement(connection, 'INSERT INTO info(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      setInfo.run('seq', String(seq))
      const epoch = request.epochBump ? info.epoch + 1 : info.epoch
      if (request.epochBump) setInfo.run('epoch', String(epoch))
      let horizon = info.horizon
      const removedCount = Number((this.statement(connection, 'SELECT count(*) AS n FROM removed').get() as { n: number }).n)
      if (removedCount > REMOVED_KEEP) {
        const cut = this.statement(connection, 'SELECT changed_seq AS s FROM removed ORDER BY changed_seq LIMIT 1 OFFSET ?').get(Math.floor(REMOVED_KEEP / 2)) as { s: number }
        this.statement(connection, 'DELETE FROM removed WHERE changed_seq < ?').run(cut.s)
        horizon = Number(cut.s) - 1
        setInfo.run('horizon', String(horizon))
      }
      db.exec('COMMIT')
      if (request.collectBlobs) {
        try {
          this.collectBlobs(dir)
        } catch (error) {
          // The rows are on disk: a failed clean-up must not tell the caller its save failed. It is tried again when next due.
          console.warn('unused blobs of a thread could not be removed', { dir, error: error instanceof Error ? error.message : String(error) })
        }
      }
      return { ok: true, info: { ...info, seq, epoch, horizon }, rids }
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * A page of the visible transcript, read in one transaction: the newest messages, or those just before or after
   * the cursor `before`/`after`, up to `limit` and `maxBytes` of the JSON returned (UTF-8, blobs put back; always at
   * least one message). A cursor is a message id, with the occurrence appended (`parseCursor`) when the id repeats;
   * a bare repeated id means its last occurrence. `earlier`/`later` say how many visible messages are left on each
   * side. Image data is left out unless `images`; it is fetched one image at a time. `missing` when the cursor
   * message is not in the thread.
   */
  page(dir: string, request: MessagePageRequest): MessagePage {
    const { db } = this.open(dir)
    db.exec('BEGIN')
    try {
      const info = readInfo(db)
      const cursorText = request.before ?? request.after
      let cursor: { ord: number; rid: number } | undefined
      if (cursorText !== undefined) {
        const { id, occurrence } = parseCursor(cursorText)
        // Among visible messages, as a loaded transcript pages; a bare id of a hidden message still finds it.
        cursor = (occurrence === undefined
          ? db.prepare("SELECT ord, rid FROM items WHERE coll = 'm' AND msg_id = ? ORDER BY hidden ASC, ord DESC, rid DESC LIMIT 1").get(id)
          : db.prepare("SELECT ord, rid FROM items WHERE coll = 'm' AND hidden = 0 AND msg_id = ? ORDER BY ord ASC, rid ASC LIMIT 1 OFFSET ?").get(id, occurrence)) as { ord: number; rid: number } | undefined
        if (!cursor) return { info, messages: [], missing: true }
      }
      const forward = request.after !== undefined
      const where = cursor ? (forward ? 'AND (ord, rid) > (?, ?)' : 'AND (ord, rid) < (?, ?)') : ''
      const order = forward ? 'ORDER BY ord ASC, rid ASC' : 'ORDER BY ord DESC, rid DESC'
      const args = cursor ? [cursor.ord, cursor.rid] : []
      const statement = db.prepare(`SELECT rid, coll, ord, msg_id, ${PAYLOAD_TEXT} AS payload, blob_paths FROM items WHERE coll = 'm' AND hidden = 0 ${where} ${order} LIMIT ?`)
      const kept: Array<DbRow & { msg_id: string | null }> = []
      let bytes = 0
      let imageChars = request.images === true && !cursor ? request.imageBudget : undefined
      // Measured as returned: blobs put back, in UTF-8.
      for (const raw of statement.iterate(...args, request.limit) as Iterable<DbRow & { msg_id: string | null; blob_paths: string | null }>) {
        const row = hydrateRows(dir, [raw], { images: request.images === true })[0]!
        if (imageChars !== undefined && row.payload.includes('"images"')) {
          const budgeted = keepImagesWithin(JSON.parse(row.payload) as { images?: Array<{ name: string; mimeType: string; data?: string }> }, imageChars)
          imageChars = budgeted.remaining
          if (Array.isArray(budgeted.message.images)) row.payload = JSON.stringify(budgeted.message)
        }
        const size = Buffer.byteLength(row.payload)
        if (kept.length && bytes + size > request.maxBytes) break
        bytes += size
        kept.push({ ...row, msg_id: raw.msg_id })
      }
      if (!forward) kept.reverse()
      const out: MessagePage = { info, messages: kept.map((row) => row.payload) }
      if (kept.length) {
        const first = kept[0]!
        const last = kept[kept.length - 1]!
        const before = db.prepare("SELECT count(*) AS n FROM items WHERE coll = 'm' AND hidden = 0 AND (ord, rid) < (?, ?)").get(first.ord, first.rid) as { n: number }
        // A newest-page read (`!forward && !cursor`) starts at the maximum visible `(ord, rid)` in this snapshot, so no visible rows follow `last`.
        const after = !forward && !cursor
          ? { n: 0 }
          : (db.prepare("SELECT count(*) AS n FROM items WHERE coll = 'm' AND hidden = 0 AND (ord, rid) > (?, ?)").get(last.ord, last.rid) as { n: number })
        if (Number(before.n) > 0) out.earlier = { before: rowCursor(db, first), count: Number(before.n) }
        if (Number(after.n) > 0) out.later = { after: rowCursor(db, last), count: Number(after.n) }
      }
      return out
    } finally {
      if (db.isTransaction) db.exec('COMMIT')
    }
  }

  /**
   * Appends a consumed queued message's transcript rows (`m`), once. When a transcript row with `msgId` is already
   * there (the save that wrote it committed before a crash), nothing is written: `items_msg` lets an id repeat, so the
   * check is made here, in the same transaction as the insert.
   */
  appendConsumed(dir: string, request: { msgId: string; transcript: unknown[] }): { written: boolean; info: DbInfo } {
    const connection = this.open(dir)
    this.written.add(dir)
    const { db } = connection
    db.exec('BEGIN IMMEDIATE')
    try {
      const info = readInfo(db)
      if (this.statement(connection, "SELECT 1 AS found FROM items WHERE coll = 'm' AND msg_id = ? LIMIT 1").get(request.msgId)) {
        db.exec('ROLLBACK')
        return { written: false, info }
      }
      const seq = info.seq + 1
      const insert = this.statement(connection, 'INSERT INTO items(coll, ord, msg_id, role, kind, ts, hidden, changed_seq, payload, blob_paths) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      let ord = Number((this.statement(connection, "SELECT max(ord) AS o FROM items WHERE coll = 'm'").get() as { o: number | null }).o ?? 0)
      for (const value of request.transcript) {
        ord += ORD_STEP
        const fields = rowFields('m', value)
        const encoded = encodeRow(skeletonOf(value) ?? null)
        for (const blob of encoded.blobs) writeBlob(dir, blob)
        insert.run('m', ord, fields.msgId, fields.role, fields.kind, fields.ts, fields.hidden, seq, connection.format === THREAD_DB_FORMAT_COMPRESSED ? encodePayload(encoded.payload) : encoded.payload, encoded.paths ? JSON.stringify(encoded.paths) : null)
      }
      this.statement(connection, 'INSERT INTO info(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('seq', String(seq))
      db.exec('COMMIT')
      return { written: true, info: { ...info, seq } }
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  /** One transcript message, whole (images included), by id; its last occurrence when an id repeats. */
  messageById(dir: string, id: string): string | undefined {
    const connection = this.open(dir)
    const row = this.statement(connection, `SELECT rid, coll, ord, ${PAYLOAD_TEXT} AS payload, blob_paths FROM items WHERE coll = 'm' AND msg_id = ? ORDER BY ord DESC, rid DESC LIMIT 1`).get(id) as (DbRow & { blob_paths: string | null }) | undefined
    if (!row) return undefined
    return hydrateRows(dir, [row], { images: true })[0]!.payload
  }

  /**
   * Transcript messages whose text contains every whitespace-separated word of `needle` with JavaScript's
   * case-insensitive comparison (`toLowerCase().includes`), oldest first. When `crossMessage` is true and no
   * single message holds every word, falls back to the earliest message containing the first word once all words
   * have appeared across the thread's transcript.
   */
  searchTranscript(dir: string, needle: string, limit: number, crossMessage = false): Array<{ id: string; content: string }> {
    const connection = this.open(dir)
    const words = [...new Set(needle.trim().toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 12)
    if (!words.length) return []
    const out: Array<{ id: string; content: string }> = []
    const seenWords = crossMessage && words.length > 1 ? new Set<string>() : null
    let fallback: { id: string; content: string } | undefined
    for (const row of this.statement(connection, `SELECT ${PAYLOAD_TEXT} AS payload, blob_paths FROM items WHERE coll = 'm' ORDER BY ord, rid`).iterate() as Iterable<{ payload: string; blob_paths: string | null }>) {
      // Long text lives in blobs; it is put back (image data is not) before the text is compared.
      const payload = row.blob_paths ? hydratePayload(dir, row.payload, row.blob_paths, { images: false }).payload : row.payload
      const message = JSON.parse(payload) as { id?: unknown; content?: unknown }
      const content = typeof message.content === 'string' ? message.content : ''
      if (typeof message.id !== 'string' || !content) continue
      const lower = content.toLowerCase()
      let allMatch = true
      for (const word of words) {
        if (lower.includes(word)) {
          if (seenWords) seenWords.add(word)
        } else {
          allMatch = false
        }
      }
      if (allMatch) {
        out.push({ id: message.id, content })
        if (out.length >= limit) break
      } else if (seenWords && !fallback && lower.includes(words[0]!)) {
        fallback = { id: message.id, content }
      }
    }
    if (!out.length && seenWords && seenWords.size === words.length && fallback) {
      out.push(fallback)
    }
    return out
  }

  /**
   * Opens an unopened thread database read-only for a one-shot lifecycle read, so scanning hundreds of idle threads
   * neither acquires write locks nor checkpoints their WALs on close. Falls back to `open()` when the database is
   * already open, or SQLite cannot open a WAL database read-only.
   */
  private withRecordDb<T>(dir: string, fn: (db: DatabaseSync) => T): T {
    if (this.connections.has(dir)) return fn(this.open(dir).db)
    const path = this.path(dir)
    try { statSync(path) } catch { throw new ThreadDbError('missing', `No thread database at ${path}`) }
    let ro: DatabaseSync | undefined
    try {
      ro = new DatabaseSync(sqliteFilePath(path), { readOnly: true })
      ro.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=64;')
      threadDbFormat(ro, path)
      registerPayloadText(ro)
      return fn(ro)
    } catch (error) {
      if (error instanceof ThreadDbError) throw error
      // A WAL database may need a writable connection to create its shared memory file.
    } finally {
      try { ro?.close() } catch { /* Already closed or failed to open. */ }
    }
    try {
      return fn(this.open(dir).db)
    } finally {
      this.close(dir)
    }
  }

  /**
   * One record of a thread for the lifecycle code, read without leaving a connection open (a move or purge may follow):
   * `agents.json` (the agents), `mousse-agent-sessions.json` (subagent session headers, without their histories) or
   * `messages.json` (only the transcript rows that mention one of `needles`). `undefined` when the thread has none.
   */
  readRecord(dir: string, name: string, needles: string[] = []): unknown {
    return this.withRecordDb(dir, (db) => {
      if (name === 'messages.json') {
        const where = needles.map(() => `instr(${PAYLOAD_TEXT}, ?) > 0`).join(' OR ') || '1'
        const rows = db.prepare(`SELECT ${PAYLOAD_TEXT} AS payload FROM items WHERE coll = 'm' AND (${where}) ORDER BY ord, rid`).all(...needles) as Array<{ payload: string }>
        return rows.map((row) => JSON.parse(row.payload))
      }
      const key = name === 'agents.json' ? 'agents' : name === 'mousse-agent-sessions.json' ? 'sessions' : undefined
      if (!key) throw new Error(`Unknown thread record ${name}`)
      const row = db.prepare('SELECT payload FROM state WHERE key = ?').get(key) as { payload: string } | undefined
      if (!row) return undefined
      const value = JSON.parse(row.payload) as unknown
      if (key !== 'sessions' || !Array.isArray(value)) return value
      return value.map((header) => {
        const { $history: _history, $context: _context, ...rest } = header as Record<string, unknown>
        return rest
      })
    })
  }

  /** Modification time of the database and its WAL, whichever is later. */
  modifiedAt(dir: string): number {
    let latest = 0
    for (const name of [THREAD_DB_FILE, `${THREAD_DB_FILE}-wal`]) {
      try { latest = Math.max(latest, statSync(join(dir, name)).mtimeMs) } catch { /* absent */ }
    }
    return latest
  }

  /** A new, empty thread database, published only when none exists. */
  create(dir: string): DbInfo {
    const tmpName = `${THREAD_DB_FILE}.create-${process.pid}-${randomUUID()}`
    const tmp = join(dir, tmpName)
    const db = new DatabaseSync(sqliteFilePath(tmp))
    try {
      configureStagedDatabase(db)
      db.exec('BEGIN')
      createSchema(db)
      db.exec(`INSERT INTO state(key, changed_seq, payload) VALUES ('agents', 1, '[]'), ('tasks', 1, '[]')`)
      const insert = db.prepare('INSERT INTO info(key, value) VALUES (?, ?)')
      const info = { seq: '1', epoch: '1', horizon: '0', dbId: randomUUID(), formatVersion: String(THREAD_DB_FORMAT), createdAt: new Date().toISOString() }
      for (const [key, value] of Object.entries(info)) insert.run(key, value)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    try {
      fsyncFile(tmp)
      linkSync(tmp, this.path(dir))
      fsyncDir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      rmSync(tmp, { force: true })
    }
    return this.info(dir)
  }

  /**
   * Removes blobs no row refers to, once an hour old (so a blob written by a save still running elsewhere is never
   * taken). The caller holds the thread's lock. Returns how many files went.
   */
  collectBlobs(dir: string, minAgeMs = 60 * 60_000): number {
    const referenced = new Set<string>()
    const rows = this.statement(this.open(dir), 'SELECT blob_paths FROM items WHERE blob_paths IS NOT NULL').all() as Array<{ blob_paths: string }>
    for (const row of rows) for (const ref of parseBlobPaths(row.blob_paths)) referenced.add(ref.sha256)
    return collectBlobs(dir, referenced, minAgeMs)
  }

  private searchIndex?: ThreadIndex

  private index(): ThreadIndex {
    return (this.searchIndex ??= new ThreadIndex(this))
  }

  /** Brings the profile's search index up to date for these threads (`threadIndex.ts`). */
  indexUpdate(profileHome: string, targets: IndexTarget[]): number {
    return this.index().update(profileHome, targets)
  }

  /** The search index sweep: catch up changed threads, drop threads no longer listed. */
  indexReconcile(profileHome: string, live: IndexTarget[]): { updated: number; dropped: number } {
    return this.index().reconcile(profileHome, live)
  }

  indexSearch(profileHome: string, request: IndexSearchRequest): IndexHit[] {
    return this.index().search(profileHome, request)
  }

  indexStatus(profileHome: string): Array<{ threadId: string; seq: number }> {
    return this.index().status(profileHome)
  }

  /**
   * Compresses the large payloads of an existing database and marks it format 4 (`compress`), or writes them back as
   * text and marks it format 2 again (`restore`), then rebuilds the file so the space is given back. Nothing else
   * changes: rows, order, sequence and identity stay, so readers and the search index need no catching up.
   *
   * It needs the database to itself: every other connection, also an older build's, would go on reading in the format
   * it saw when it opened. In WAL mode a connection that has read anything holds a lock until it closes, so taking the
   * exclusive lock fails while one is open, and nobody can read the database until this one closes. A database in
   * another journal mode gives no such lock and is refused; `open` puts every database in WAL mode, and this never
   * leaves it. All rows are read back and compared before the one transaction commits, so a crash or an error leaves
   * the database as it was.
   */
  convertPayloads(dir: string, to: 'compress' | 'restore'): PayloadConversion {
    this.close(dir)
    const path = this.path(dir)
    if (!existsSync(path)) throw new ThreadDbError('missing', `No thread database at ${path}`)
    const bytesBefore = fileBytes(path) + fileBytes(`${path}-wal`)
    const db = new DatabaseSync(existingSqliteFileUri(path))
    let changed = 0
    let rebuilt = false
    try {
      // The locking mode comes before the first read, which then takes the exclusive lock and keeps it until the close.
      db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL')
      db.exec('BEGIN EXCLUSIVE')
      const format = threadDbFormat(db, path)
      registerPayloadText(db)
      const target = to === 'compress' ? THREAD_DB_FORMAT_COMPRESSED : THREAD_DB_FORMAT
      const pending = to === 'compress'
        ? `typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) >= ${COMPRESS_MIN_BYTES}`
        : "typeof(payload) = 'blob'"
      const rids = (db.prepare(`SELECT rid FROM items WHERE ${pending}`).all() as Array<{ rid: number }>).map((row) => row.rid)
      // Nothing to gain: a small thread stays readable by older builds.
      if (rids.length || (to === 'restore' && format !== target)) {
        const { journal_mode: mode } = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
        if (mode !== 'wal') throw new Error(`Cannot convert a thread database in ${mode} journal mode at ${path}: open the thread in Mousse once first`)
        const before = payloadDigest(db)
        const read = db.prepare(`SELECT ${PAYLOAD_TEXT} AS payload FROM items WHERE rid = ?`)
        const write = db.prepare('UPDATE items SET payload = ? WHERE rid = ?')
        for (const rid of rids) {
          const { payload } = read.get(rid) as { payload: string }
          const stored = to === 'compress' ? encodePayload(payload) : payload
          if (to === 'compress' && typeof stored === 'string') continue
          write.run(stored, rid)
          changed += 1
        }
        if (payloadDigest(db) !== before) throw new ThreadDbError('corrupt', `Converted payloads differ at ${path}`)
        if (changed || to === 'restore') {
          db.prepare("UPDATE info SET value = ? WHERE key = 'formatVersion'").run(String(target))
          db.exec(`PRAGMA user_version=${target}`)
        }
      }
      db.exec('COMMIT')
      // An earlier run may have been stopped before its rebuild: running it again gives that space back.
      const unfinished = !changed && to === 'compress' && format === target
        && (db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count > 0
      if (changed || unfinished) try {
        db.exec('VACUUM')
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        rebuilt = true
      } catch { /* no room for the copy: the rows are converted, and the free space is reused */ }
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK')
      db.close()
    }
    return { changed, bytesBefore, bytesAfter: fileBytes(path), rebuilt }
  }

  /** Checkpoints and closes the thread's database before its folder is moved or purged. */
  quiesce(dir: string): void {
    if (this.connections.has(dir)) this.close(dir, true)
    else this.flushClosed(dir)
  }
}
