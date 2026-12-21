import type { ProfileDatabase } from './db/ProfileDatabase'

/**
 * Bounded, yielding retention pass for `run.db`'s `thread_events` table.
 *
 * Uses an explicit allow-list of high-volume terminal status event types so `restart.note`,
 * `thread.lineage`, `agent.action`, wake/approval records, and unknown future types are never
 * removed. Keeps all rows for non-terminal runs, threads with open inbox items, threads with
 * active watches / pending wakes, and threads with unsettled delegations.
 *
 * Keep-sets are computed once per batch inside `BEGIN IMMEDIATE` (avoiding per-row correlated
 * subqueries over unindexed `delegations` / `thread_watches` tables) and deletions use primary-key
 * `seq` values.
 */

export const DEFAULT_THREAD_EVENTS_RETENTION_DAYS = 7
export const DEFAULT_RETENTION_BATCH_SIZE = 500
const STARTUP_DELAY_MS = 30_000
const INTERVAL_MS = 6 * 60 * 60 * 1000

export const PRUNABLE_THREAD_EVENT_TYPES = new Set<string>([
  'inbox.status',
  'effect.status',
  'attempt.status',
  'run.status',
  'tool.status',
  'delegation.status',
  'run.result'
])

const NON_TERMINAL_RUN_STATUSES = "('queued','starting','running','finalizing','paused')"

export interface ThreadEventsRetentionOptions {
  /** Days of terminal status events to keep (default 7). */
  retentionDays?: number
  /** Rows scanned per transaction batch (default 500). */
  batchSize?: number
  /** Maximum batches per pass (default unlimited). */
  maxBatches?: number
  /** Clock override returning epoch ms. */
  now?: () => number
  /** Yield hook between batches (defaults to `setImmediate`). */
  yieldBetween?: () => Promise<void>
}

export interface ThreadEventsRetentionResult {
  scanned: number
  deleted: number
  batches: number
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function tableExists(db: ProfileDatabase, name: string): boolean {
  return Boolean(
    db.statement("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name)
  )
}

function loadStringSet(db: ProfileDatabase, sql: string): Set<string> {
  const out = new Set<string>()
  for (const row of db.statement(sql).all() as Array<{ id: string | null }>) {
    if (typeof row.id === 'string') out.add(row.id)
  }
  return out
}

export async function pruneThreadEventsInBatches(
  db: ProfileDatabase,
  options: ThreadEventsRetentionOptions = {}
): Promise<ThreadEventsRetentionResult> {
  const retentionDays = options.retentionDays ?? DEFAULT_THREAD_EVENTS_RETENTION_DAYS
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE))
  const maxBatches = options.maxBatches ?? Number.POSITIVE_INFINITY
  const now = options.now ?? Date.now
  const yieldBetween = options.yieldBetween ?? nextTurn
  const cutoff = new Date(now() - retentionDays * 86_400_000).toISOString()

  if (!tableExists(db, 'thread_events')) return { scanned: 0, deleted: 0, batches: 0 }

  const hasWatches = tableExists(db, 'thread_watches')
  const hasDelegations = tableExists(db, 'delegations')
  const hasInbox = tableExists(db, 'inbox')
  const hasRuns = tableExists(db, 'runs')

  const rangeSql = 'SELECT seq, thread_id, run_id, type, created_at FROM thread_events WHERE seq > ? ORDER BY seq LIMIT ?'

  let cursor = 0
  let scanned = 0
  let deleted = 0
  let batches = 0

  while (batches < maxBatches) {
    if (batches > 0) await yieldBetween()
    const step = db.transaction(() => {
      const rows = db.statement(rangeSql).all(cursor, batchSize) as Array<{
        seq: number
        thread_id: string
        run_id: string | null
        type: string
        created_at: string
      }>
      if (!rows.length) return { count: 0, upper: cursor, removed: 0, done: true }
      const upper = Number(rows.at(-1)!.seq)
      if (rows.every((row) => row.created_at >= cutoff)) {
        return { count: rows.length, upper, removed: 0, done: true }
      }

      const activeRuns = hasRuns
        ? loadStringSet(db, `SELECT run_id AS id FROM runs WHERE status IN ${NON_TERMINAL_RUN_STATUSES}`)
        : new Set<string>()
      const openInboxThreads = hasInbox
        ? loadStringSet(db, "SELECT DISTINCT thread_id AS id FROM inbox WHERE status != 'acknowledged'")
        : new Set<string>()
      const activeWatchThreads = hasWatches
        ? loadStringSet(db, "SELECT DISTINCT watcher_thread_id AS id FROM thread_watches WHERE state = 'active' OR end_notice = 'due' OR needs_input = 'due'")
        : new Set<string>()
      const pendingDelegationThreads = hasDelegations
        ? loadStringSet(db, "SELECT DISTINCT parent_thread_id AS id FROM delegations WHERE status IN ('running','result_available')")
        : new Set<string>()

      const toDelete: number[] = []
      for (const row of rows) {
        if (row.created_at >= cutoff) continue
        if (!PRUNABLE_THREAD_EVENT_TYPES.has(row.type)) continue
        if (row.run_id && activeRuns.has(row.run_id)) continue
        if (openInboxThreads.has(row.thread_id)) continue
        if (activeWatchThreads.has(row.thread_id)) continue
        if (pendingDelegationThreads.has(row.thread_id)) continue
        toDelete.push(Number(row.seq))
      }

      if (toDelete.length > 0) {
        const del = db.statement('DELETE FROM thread_events WHERE seq = ?')
        for (const seq of toDelete) del.run(seq)
      }
      return { count: rows.length, upper, removed: toDelete.length, done: rows.length < batchSize }
    })
    scanned += step.count
    deleted += step.removed
    cursor = step.upper
    batches += 1
    if (step.done) break
  }

  return { scanned, deleted, batches }
}

/**
 * Schedules periodic background retention passes on an unref'd timer.
 * Stops cleanly on shutdown and never overlaps two concurrent passes.
 */
export function startThreadEventsRetention(
  db: ProfileDatabase,
  options: ThreadEventsRetentionOptions & { startupDelayMs?: number; intervalMs?: number } = {}
): { stop(): void } {
  let stopped = false
  let running = false
  const runPass = (): void => {
    if (stopped || running) return
    running = true
    void pruneThreadEventsInBatches(db, options)
      .catch(() => { /* best effort background maintenance */ })
      .finally(() => { running = false })
  }
  const startup = setTimeout(runPass, options.startupDelayMs ?? STARTUP_DELAY_MS)
  startup.unref?.()
  const interval = setInterval(runPass, options.intervalMs ?? INTERVAL_MS)
  interval.unref?.()
  return {
    stop: () => {
      stopped = true
      clearTimeout(startup)
      clearInterval(interval)
    }
  }
}
