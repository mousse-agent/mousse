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
const SCHEMA_VERSION = 1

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
  day TEXT PRIMARY KEY,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0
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
    const db = new DatabaseSync(this.dbPath)
    // WAL + NORMAL: process-crash safe with zero per-commit fsync on the main thread.
    // Stats tolerate losing the last uncheckpointed transaction on a sudden power cut.
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;')
    db.exec(SCHEMA)
    db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
    this.db = db
    this.importLegacyJsonOnce()
    this.pruneExpiredTurns()
    this.lastPrunedAt = this.now()
    return db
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
    const done = this.statement("SELECT value FROM meta WHERE key = 'legacy_import_done'").get() as { value: string } | undefined
    if (done) return
    if (!existsSync(this.legacyJsonPath)) {
      this.statement("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_import_done', '1')").run()
      return
    }
    try {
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
          INSERT INTO usage_daily_rollups (day, input, output, cache_read, cache_write, tokens)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(day) DO UPDATE SET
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
          upsertRollup.run(turn.timestamp.slice(0, 10), turn.input, turn.output, turn.cacheRead, turn.cacheWrite, tokens)
        }
        this.statement("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_import_done', '1')").run()
      })
    } catch (err) {
      console.error('[LineEditStatsStore] Failed to import legacy line-edits.json, starting fresh:', err)
      this.statement("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy_import_done', '1')").run()
    }
  }

  record(source: LineEditSource, lines: number, at: Date = new Date()): LineEditStatsSnapshot {
    if (lines <= 0) return this.getSnapshot(at)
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
    this.emit('updated', snapshot)
    return snapshot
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
    return buildLineEditSnapshot(days, referenceDate)
  }

  recordUsage(record: TurnUsageRecord): void {
    const turn = sanitizeTurn(record)
    const tokens = turn.input + turn.output + turn.cacheRead + turn.cacheWrite
    this.inTransaction(() => {
      this.statement(`
        INSERT INTO usage_turns (timestamp, provider, model, input, output, cache_read, cache_write)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(turn.timestamp, turn.provider, turn.model, turn.input, turn.output, turn.cacheRead, turn.cacheWrite)
      this.statement(`
        INSERT INTO usage_daily_rollups (day, input, output, cache_read, cache_write, tokens)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET
          input = input + excluded.input,
          output = output + excluded.output,
          cache_read = cache_read + excluded.cache_read,
          cache_write = cache_write + excluded.cache_write,
          tokens = tokens + excluded.tokens
      `).run(turn.timestamp.slice(0, 10), turn.input, turn.output, turn.cacheRead, turn.cacheWrite, tokens)
    })
    const now = this.now()
    if (now - this.lastPrunedAt >= PRUNE_INTERVAL_MS) {
      this.pruneExpiredTurns()
      this.lastPrunedAt = now
    }
    if (this.listenerCount('usage-updated') > 0) {
      this.emit('usage-updated', this.getUsageSnapshot())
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
        days: {}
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
    const providers = new Set<string>()
    const models = new Set<string>()
    const turns: TurnUsageRecord[] = turnRows.map((row) => {
      providers.add(row.provider)
      models.add(row.model)
      return {
        timestamp: row.timestamp,
        provider: row.provider,
        model: row.model,
        input: row.input,
        output: row.output,
        cacheRead: row.cache_read,
        cacheWrite: row.cache_write
      }
    })
    const rollupRows = this.statement(`
      SELECT day, input, output, cache_read, cache_write, tokens
      FROM usage_daily_rollups
      ORDER BY day ASC
    `).all() as Array<{
      day: string
      input: number
      output: number
      cache_read: number
      cache_write: number
      tokens: number
    }>
    const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, cacheRatio: 0 }
    const days: UsageStatsSnapshot['days'] = {}
    for (const row of rollupRows) {
      totals.input += row.input
      totals.output += row.output
      totals.cacheRead += row.cache_read
      totals.cacheWrite += row.cache_write
      totals.tokens += row.tokens
      days[row.day] = {
        input: row.input,
        output: row.output,
        cached: row.cache_read + row.cache_write,
        tokens: row.tokens
      }
    }
    const cacheEligible = totals.input + totals.cacheRead
    totals.cacheRatio = cacheEligible > 0 ? totals.cacheRead / cacheEligible : 0
    return {
      turns,
      providers: [...providers].sort(),
      models: [...models].sort(),
      totals,
      days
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
