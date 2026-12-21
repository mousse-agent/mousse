import { EventEmitter } from 'events'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  buildLineEditSnapshot,
  toDateKey,
  type LineEditDayRecord,
  type LineEditSource,
  type LineEditStatsSnapshot,
  type TurnUsageRecord,
  type UsageDailyRollup,
  type UsageStatsSnapshot
} from '../../shared/lineEditStats'
import { getMousseHomeDir } from '../data/paths'

interface LineEditStatsFile {
  days?: Record<string, { orchestrator: number; manual: number }>
  turns?: TurnUsageRecord[]
}

export interface LineEditStatsStoreOptions {
  /** Number of days to keep raw `usage_turns` rows; daily rollups are kept permanently. */
  retentionDays?: number
  /** Clock override returning epoch ms (used by tests for deterministic retention). */
  now?: () => number
}

export const DEFAULT_RAW_TURN_RETENTION_DAYS = 90
const PRUNE_INTERVAL_MS = 60 * 60 * 1000
const SCHEMA_VERSION = 2
const BUSY_TIMEOUT_MS = 5000
const OPEN_RETRY_DEADLINE_MS = 5000
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const errcode = (error as { errcode?: unknown }).errcode
  if (errcode === 5 || errcode === 6) return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)
}

function pauseBeforeRetry(attempt: number): void {
  const ms = Math.min(5 + attempt * 5 + Math.floor(Math.random() * 10), 50)
  Atomics.wait(SLEEP_CELL, 0, 0, ms)
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS line_edit_days (
  date_key TEXT PRIMARY KEY,
  orchestrator INTEGER NOT NULL DEFAULT 0,
  manual INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS usage_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS usage_turns_timestamp ON usage_turns(timestamp);

CREATE TABLE IF NOT EXISTS usage_daily_rollups (
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider, model)
) STRICT;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`

function nonNegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
}

function sanitizeTurn(record: TurnUsageRecord): TurnUsageRecord {
  return {
    timestamp: record.timestamp,
    provider: record.provider,
    model: record.model,
    input: nonNegative(record.input),
    output: nonNegative(record.output),
    cacheRead: nonNegative(record.cacheRead),
    cacheWrite: nonNegative(record.cacheWrite)
  }
}

export class LineEditStatsStore extends EventEmitter {
  readonly dbPath: string
  private readonly legacyJsonPath: string
  private readonly retentionDays: number
  private readonly now: () => number
  private db?: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private lastPrunedAt = 0
  private lastSnapshot?: LineEditStatsSnapshot
  private closed = false

  constructor(homeDir = getMousseHomeDir(), options: LineEditStatsStoreOptions = {}) {
    super()
    this.dbPath = join(homeDir, 'line-edits.db')
    this.legacyJsonPath = join(homeDir, 'line-edits.json')
    this.retentionDays = options.retentionDays ?? DEFAULT_RAW_TURN_RETENTION_DAYS
    this.now = options.now ?? Date.now
    if (existsSync(this.dbPath) || existsSync(this.legacyJsonPath)) {
      this.ensureDb()
    }
  }

  private ensureDb(): DatabaseSync {
    if (this.closed) throw new Error('LineEditStatsStore is closed')
    if (this.db) return this.db
    mkdirSync(dirname(this.dbPath), { recursive: true })
    const db = this.openWithRetry()
    this.db = db
    this.importLegacyJsonOnce()
    try {
      this.pruneExpiredTurns()
      this.lastPrunedAt = this.now()
    } catch (err) {
      console.error('[LineEditStatsStore] Failed to prune expired usage turns:', err)
    }
    return db
  }

  private openWithRetry(): DatabaseSync {
    const deadline = Date.now() + OPEN_RETRY_DEADLINE_MS
    let attempt = 0
    while (true) {
      const db = new DatabaseSync(this.dbPath, { timeout: BUSY_TIMEOUT_MS })
      try {
        // Set busy_timeout in its own call before transitioning journal_mode=WAL.
        db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`)
        // WAL + NORMAL: process-crash safe with zero per-commit fsync on the main thread.
        // Stats tolerate losing the last uncheckpointed transaction on a sudden power cut.
        db.exec('PRAGMA journal_mode=WAL')
        db.exec('PRAGMA synchronous=NORMAL')
        this.ensureSchema(db)
        return db
      } catch (error) {
        try { db.close() } catch { /* ignore close error during retry */ }
        if (isSqliteBusyError(error) && Date.now() < deadline) {
          pauseBeforeRetry(attempt++)
          continue
        }
        throw error
      }
    }
  }

  private ensureSchema(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(SCHEMA)
      const cols = db.prepare('PRAGMA table_info(usage_daily_rollups)').all() as Array<{ name: string }>
      const hasProvider = cols.some((col) => col.name === 'provider')
      if (!hasProvider) {
        db.exec('DROP TABLE usage_daily_rollups')
        db.exec(`
          CREATE TABLE usage_daily_rollups (
            day TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            input INTEGER NOT NULL DEFAULT 0,
            output INTEGER NOT NULL DEFAULT 0,
            cache_read INTEGER NOT NULL DEFAULT 0,
            cache_write INTEGER NOT NULL DEFAULT 0,
            tokens INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (day, provider, model)
          ) STRICT;
          INSERT INTO usage_daily_rollups (day, provider, model, input, output, cache_read, cache_write, tokens)
          SELECT
            substr(timestamp, 1, 10),
            provider,
            model,
            SUM(input),
            SUM(output),
            SUM(cache_read),
            SUM(cache_write),
            SUM(input + output + cache_read + cache_write)
          FROM usage_turns
          GROUP BY substr(timestamp, 1, 10), provider, model;
        `)
      }
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* preserve original error */ }
      throw error
    }
  }

  private statement(sql: string): StatementSync {
    const db = this.ensureDb()
    let stmt = this.statements.get(sql)
    if (!stmt) {
      stmt = db.prepare(sql)
      this.statements.set(sql, stmt)
    }
    return stmt
  }

  private inTransaction<T>(fn: () => T): T {
    const db = this.ensureDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* preserve original error */ }
      throw error
    }
  }

  private importLegacyJsonOnce(): void {
    const deadline = Date.now() + OPEN_RETRY_DEADLINE_MS
    let attempt = 0
    while (true) {
      try {
        const done = this.statement("SELECT value FROM meta WHERE key = 'legacy_import_done'").get() as { value: string } | undefined
        if (done) return
        if (!existsSync(this.legacyJsonPath)) {
          this.inTransaction(() => {
            const already = this.statement("SELECT value FROM meta WHERE key = 'legacy_import_done'").get()
            if (already) return
            this.statement("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_import_done', '1')").run()
          })
          return
        }
        const raw = readFileSync(this.legacyJsonPath, 'utf-8')
        const parsed = JSON.parse(raw) as LineEditStatsFile
        this.inTransaction(() => {
          const already = this.statement("SELECT value FROM meta WHERE key = 'legacy_import_done'").get()
          if (already) return
          const upsertDay = this.statement(`
            INSERT INTO line_edit_days (date_key, orchestrator, manual)
            VALUES (?, ?, ?)
            ON CONFLICT(date_key) DO UPDATE SET
              orchestrator = orchestrator + excluded.orchestrator,
              manual = manual + excluded.manual
          `)
          for (const [dateKey, record] of Object.entries(parsed.days ?? {})) {
            const orchestrator = nonNegative(record?.orchestrator ?? 0)
            const manual = nonNegative(record?.manual ?? 0)
            if (orchestrator > 0 || manual > 0) upsertDay.run(dateKey, orchestrator, manual)
          }
          const insertTurn = this.statement(`
            INSERT INTO usage_turns (timestamp, provider, model, input, output, cache_read, cache_write)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `)
          const upsertRollup = this.statement(`
            INSERT INTO usage_daily_rollups (day, provider, model, input, output, cache_read, cache_write, tokens)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(day, provider, model) DO UPDATE SET
              input = input + excluded.input,
              output = output + excluded.output,
              cache_read = cache_read + excluded.cache_read,
              cache_write = cache_write + excluded.cache_write,
              tokens = tokens + excluded.tokens
          `)
          const turns = Array.isArray(parsed.turns) ? parsed.turns : []
          for (const rawTurn of turns) {
            const turn = sanitizeTurn(rawTurn)
            insertTurn.run(turn.timestamp, turn.provider, turn.model, turn.input, turn.output, turn.cacheRead, turn.cacheWrite)
            const tokens = turn.input + turn.output + turn.cacheRead + turn.cacheWrite
            upsertRollup.run(turn.timestamp.slice(0, 10), turn.provider, turn.model, turn.input, turn.output, turn.cacheRead, turn.cacheWrite, tokens)
          }
          this.statement("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_import_done', '1')").run()
        })
        return
      } catch (err) {
        if (isSqliteBusyError(err) && Date.now() < deadline) {
          pauseBeforeRetry(attempt++)
          continue
        }
        // Never set legacy_import_done after a failed read or transaction so the next open retries.
        console.error('[LineEditStatsStore] Failed to import legacy line-edits.json; will retry on next open:', err)
        return
      }
    }
  }

  record(source: LineEditSource, lines: number, at: Date = new Date()): LineEditStatsSnapshot {
    if (lines <= 0) return this.getSnapshotSafe(at)
    try {
      const addOrchestrator = source === 'orchestrator' ? Math.round(lines) : 0
      const addManual = source === 'manual' ? Math.round(lines) : 0
      this.statement(`
        INSERT INTO line_edit_days (date_key, orchestrator, manual)
        VALUES (?, ?, ?)
        ON CONFLICT(date_key) DO UPDATE SET
          orchestrator = orchestrator + excluded.orchestrator,
          manual = manual + excluded.manual
      `).run(toDateKey(at), addOrchestrator, addManual)
      const snapshot = this.getSnapshot(at)
      this.lastSnapshot = snapshot
      this.emit('updated', snapshot)
      return snapshot
    } catch (err) {
      console.error('[LineEditStatsStore] Failed to record line edits:', err)
      return this.lastSnapshot ?? buildLineEditSnapshot({}, at)
    }
  }

  private getSnapshotSafe(referenceDate: Date): LineEditStatsSnapshot {
    try {
      const snapshot = this.getSnapshot(referenceDate)
      this.lastSnapshot = snapshot
      return snapshot
    } catch (err) {
      console.error('[LineEditStatsStore] Failed to read line edit snapshot:', err)
      return this.lastSnapshot ?? buildLineEditSnapshot({}, referenceDate)
    }
  }

  getSnapshot(referenceDate: Date = new Date()): LineEditStatsSnapshot {
    if (!this.db && !existsSync(this.dbPath) && !existsSync(this.legacyJsonPath)) {
      return buildLineEditSnapshot({}, referenceDate)
    }
    const rows = this.statement('SELECT date_key, orchestrator, manual FROM line_edit_days').all() as Array<{
      date_key: string
      orchestrator: number
      manual: number
    }>
    const days: Record<string, LineEditDayRecord> = {}
    for (const row of rows) {
      days[row.date_key] = { orchestrator: row.orchestrator, manual: row.manual }
    }
    const snapshot = buildLineEditSnapshot(days, referenceDate)
    this.lastSnapshot = snapshot
    return snapshot
  }

  recordUsage(record: TurnUsageRecord): void {
    try {
      const turn = sanitizeTurn(record)
      const tokens = turn.input + turn.output + turn.cacheRead + turn.cacheWrite
      this.inTransaction(() => {
        this.statement(`
          INSERT INTO usage_turns (timestamp, provider, model, input, output, cache_read, cache_write)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(turn.timestamp, turn.provider, turn.model, turn.input, turn.output, turn.cacheRead, turn.cacheWrite)
        this.statement(`
          INSERT INTO usage_daily_rollups (day, provider, model, input, output, cache_read, cache_write, tokens)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(day, provider, model) DO UPDATE SET
            input = input + excluded.input,
            output = output + excluded.output,
            cache_read = cache_read + excluded.cache_read,
            cache_write = cache_write + excluded.cache_write,
            tokens = tokens + excluded.tokens
        `).run(turn.timestamp.slice(0, 10), turn.provider, turn.model, turn.input, turn.output, turn.cacheRead, turn.cacheWrite, tokens)
      })
      const now = this.now()
      if (now - this.lastPrunedAt >= PRUNE_INTERVAL_MS) {
        try {
          this.pruneExpiredTurns()
          this.lastPrunedAt = now
        } catch (err) {
          console.error('[LineEditStatsStore] Failed to prune expired usage turns:', err)
        }
      }
      if (this.listenerCount('usage-updated') > 0) {
        this.emit('usage-updated', this.getUsageSnapshot())
      }
    } catch (err) {
      console.error('[LineEditStatsStore] Failed to record usage:', err)
    }
  }

  /** Deletes raw turn rows older than `retentionDays`; daily rollups stay intact. */
  pruneExpiredTurns(): number {
    if (!this.db && !existsSync(this.dbPath) && !existsSync(this.legacyJsonPath)) return 0
    const cutoff = new Date(this.now() - this.retentionDays * 86_400_000).toISOString()
    const result = this.statement('DELETE FROM usage_turns WHERE timestamp < ?').run(cutoff)
    return Number(result.changes ?? 0)
  }

  getUsageSnapshot(): UsageStatsSnapshot {
    if (!this.db && !existsSync(this.dbPath) && !existsSync(this.legacyJsonPath)) {
      return {
        turns: [],
        providers: [],
        models: [],
        totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cacheRatio: 0 },
        days: {},
        rollups: []
      }
    }
    const turnRows = this.statement(`
      SELECT timestamp, provider, model, input, output, cache_read, cache_write
      FROM usage_turns
      ORDER BY id ASC
    `).all() as Array<{
      timestamp: string
      provider: string
      model: string
      input: number
      output: number
      cache_read: number
      cache_write: number
    }>
    const turns: TurnUsageRecord[] = turnRows.map((row) => ({
      timestamp: row.timestamp,
      provider: row.provider,
      model: row.model,
      input: row.input,
      output: row.output,
      cacheRead: row.cache_read,
      cacheWrite: row.cache_write
    }))
    const rollupRows = this.statement(`
      SELECT day, provider, model, input, output, cache_read, cache_write, tokens
      FROM usage_daily_rollups
      ORDER BY day ASC, provider ASC, model ASC
    `).all() as Array<{
      day: string
      provider: string
      model: string
      input: number
      output: number
      cache_read: number
      cache_write: number
      tokens: number
    }>
    const providers = new Set<string>()
    const models = new Set<string>()
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cacheRatio: 0 }
    const days: UsageStatsSnapshot['days'] = {}
    const rollups: UsageDailyRollup[] = []
    for (const row of rollupRows) {
      providers.add(row.provider)
      models.add(row.model)
      totals.input += row.input
      totals.output += row.output
      totals.cacheRead += row.cache_read
      totals.cacheWrite += row.cache_write
      totals.tokens += row.tokens
      const current = days[row.day] ?? { input: 0, output: 0, cached: 0, tokens: 0 }
      current.input += row.input
      current.output += row.output
      current.cached += row.cache_read + row.cache_write
      current.tokens += row.tokens
      days[row.day] = current
      rollups.push({
        day: row.day,
        provider: row.provider,
        model: row.model,
        input: row.input,
        output: row.output,
        cacheRead: row.cache_read,
        cacheWrite: row.cache_write,
        tokens: row.tokens
      })
    }
    const cacheEligible = totals.input + totals.cacheRead
    totals.cacheRatio = cacheEligible > 0 ? totals.cacheRead / cacheEligible : 0
    return {
      turns,
      providers: [...providers].sort(),
      models: [...models].sort(),
      totals,
      days,
      rollups
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.statements.clear()
    this.db?.close()
    this.db = undefined
  }
}
