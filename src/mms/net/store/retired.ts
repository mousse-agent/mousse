import { STORE_TXN_MAX_ROWS } from '../../../shared/net/limits'
import type { NetDatabase } from './database'

/** How long after a start the clean-up begins, and the pause between its steps: a message never waits on it. */
const START_MS = 30_000
const PAUSE_MS = 250

/** Tables of the thread streams that live views replaced (`docs/plans/live-views.md`). */
const TABLES = ['remote_lists_cache', 'bridge_thread_streams', 'net_bridge_hub_threads', 'net_engine_streams']
/** The threads read or served, and the results of calls read from another computer: `net_engine_streams` names those. */
const STREAMS = "SELECT id FROM net_streams WHERE kind='node.thread'"
const RESULTS = "SELECT id FROM net_streams WHERE kind='node.artifact' AND id IN (SELECT stream FROM net_engine_streams)"
/** What a stream's rows sit in, those that point at others first. */
const ROWS = [
  'net_blob_refs WHERE stream=?1',
  'net_event_ids WHERE stream=?1',
  'net_outbox WHERE stream=?1',
  'net_records WHERE generation IN (SELECT id FROM net_generations WHERE stream=?1)'
]

/**
 * Deletes one bounded step of what thread streams left in `net.db`: their records, then their tables. Answers whether
 * there was anything to delete.
 */
export function dropRetired(db: NetDatabase): boolean {
  const database = db.database
  const exists = (table: string): boolean =>
    !!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
  const row =
    database.prepare(`${STREAMS} LIMIT 1`).get() ??
    (exists('net_engine_streams') ? database.prepare(`${RESULTS} LIMIT 1`).get() : undefined)
  if (row) {
    const stream = String(row.id)
    db.transaction(() => {
      for (const rows of ROWS) {
        const table = rows.slice(0, rows.indexOf(' '))
        const gone = database
          .prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${rows} LIMIT ${STORE_TXN_MAX_ROWS})`)
          .run(stream).changes
        if (gone) return
      }
      database.prepare('DELETE FROM net_generations WHERE stream=?').run(stream)
      database.prepare('DELETE FROM net_streams WHERE id=?').run(stream)
    })
    return true
  }
  const table = TABLES.find(exists)
  if (!table) return false
  db.transaction(() => database.exec(`DROP TABLE ${table}`))
  return true
}

/** Runs `dropRetired` in the background until nothing is left, then gives the space back to the disk. Answers a stop. */
export function dropRetiredLater(db: NetDatabase, startMs = START_MS, pauseMs = PAUSE_MS): () => void {
  let dropped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const next = (ms: number): void => {
    timer = setTimeout(() => {
      try {
        if (dropRetired(db)) {
          dropped = true
          next(pauseMs)
        } else if (dropped) db.rewrite()
      } catch (error) {
        // What is left goes after the next start.
        console.warn('[net] what thread streams left could not be cleaned up', {
          code: (error as { code?: unknown })?.code ?? 'internal'
        })
      }
    }, ms)
    timer.unref?.()
  }
  next(startMs)
  return () => clearTimeout(timer)
}
