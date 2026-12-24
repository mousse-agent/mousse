import { payloadText } from './eventPayload'
import { stableStringify } from './json'
import type { ProfileDatabase } from './db/ProfileDatabase'

/**
 * Blanking a deleted thread's text in the run database (`EffectOutbox.forgetThread`, `forgetThreadText`) runs on the
 * service's own thread, where every other thread's work waits while one transaction runs. So it goes in small batches,
 * each its own transaction, with a turn for everything else in between: a heavy thread (thousands of rows, tens of
 * megabytes of copies) never holds the service for long. A batch that fails leaves the ones before it done; running the
 * whole again finishes the rest, and changes nothing that is blank already.
 */

/** The most rows, and the most bytes of stored JSON (UTF-8, `length(CAST(… AS BLOB))`), one batch reads and writes. */
export const FORGET_BATCH = { rows: 200, bytes: 1_000_000 }

/** What a batch rewrites a value to; undefined when it is blank already. */
export type Blank = (value: unknown) => unknown | undefined

/** One kind of row to blank, a batch at a time (`step`), from a cursor it hands back until it is done. */
export interface ForgetPass {
  step(cursor: unknown, budget: typeof FORGET_BATCH): { next: unknown; done: boolean; changed: number }
}

export interface ForgetRun {
  /** Rows and bytes per batch; tests use a small one. */
  batch?: typeof FORGET_BATCH
  /** Lets everything else run between two batches. Defaults to the event loop's next turn. */
  yieldBetween?: () => Promise<void>
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Runs `passes` in order, one batch per transaction, yielding between batches. Returns how many rows changed. */
export async function runForgetPasses(db: ProfileDatabase, passes: readonly ForgetPass[], run: ForgetRun = {}): Promise<number> {
  const budget = run.batch ?? FORGET_BATCH
  const between = run.yieldBetween ?? nextTurn
  let changed = 0
  let first = true
  for (const pass of passes) {
    let cursor: unknown
    for (let done = false; !done;) {
      if (!first) await between()
      first = false
      const result = db.transaction(() => pass.step(cursor, budget))
      changed += result.changed
      cursor = result.next
      done = result.done
    }
  }
  return changed
}

/**
 * The rows of `table` whose `key` is in `ids`, their JSON `column` blanked; a row whose value is null is left as it is.
 * An unreadable value is blanked as an empty one.
 */
export function rowsPass(db: ProfileDatabase, table: string, key: string, column: string, ids: readonly string[], blank: Blank): ForgetPass {
  return {
    step(cursor, budget) {
      let index = typeof cursor === 'number' ? cursor : 0
      let changed = 0
      let bytes = 0
      // A row's size is read first: one past the budget waits for the next batch, unless it is the batch's first.
      const size = db.statement(`SELECT length(CAST(${column} AS BLOB)) AS size FROM ${table} WHERE ${key} = ?`)
      const read = db.statement(`SELECT ${column} AS value FROM ${table} WHERE ${key} = ?`)
      const write = db.statement(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`)
      for (let rows = 0; index < ids.length && rows < budget.rows; index++, rows++) {
        const length = Number(size.get(ids[index]!)?.size ?? 0)
        if (rows > 0 && bytes + length > budget.bytes) break
        bytes += length
        const row = read.get(ids[index]!)
        if (!row || row.value === null || row.value === undefined) continue
        const next = blank(parsed(row.value))
        if (next === undefined) continue
        write.run(stableStringify(next), ids[index]!)
        changed++
      }
      return { next: index, done: index >= ids.length, changed }
    }
  }
}

/**
 * The events of `type` on `threadId` that `matches` picks, their `field` blanked, read in order of `seq` through the
 * thread index. An event whose compressed text is damaged is picked by the fields it keeps beside it. `unreadable: 'blank'`:
 * any other event that cannot be read keeps its place with a blank `field`; otherwise it names no row of this thread and
 * stays as it is.
 */
export function eventsPass(db: ProfileDatabase, threadId: string, type: string, field: string, blank: Blank, options: { matches?: (event: Record<string, unknown>) => boolean; unreadable?: 'blank' | 'skip' } = {}): ForgetPass {
  return {
    step(cursor, budget) {
      const after = typeof cursor === 'number' ? cursor : 0
      // Ids first, then each payload sized as it comes up, as `rowsPass` does: neither the sizing nor the reading ever goes
      // past the budget by more than the one row that does not fit.
      const page = db.statement('SELECT seq FROM thread_events WHERE thread_id = ? AND type = ? AND seq > ? ORDER BY seq LIMIT ?').all(threadId, type, after, budget.rows)
      const sizeOf = db.statement('SELECT length(CAST(payload AS BLOB)) + coalesce(length(packed), 0) AS size FROM thread_events WHERE seq = ?')
      const read = db.statement('SELECT payload, packed FROM thread_events WHERE seq = ?')
      const write = db.statement('UPDATE thread_events SET payload = ?, packed = NULL WHERE seq = ?')
      let changed = 0
      let bytes = 0
      let taken = 0
      let last = after
      for (const entry of page) {
        const seq = Number(entry.seq)
        const stored = Number(sizeOf.get(seq)?.size ?? 0)
        if (taken > 0 && bytes + stored > budget.bytes) break
        const row = read.get(seq)
        const text = eventText(row)
        // A compressed event counts as what it holds, which only shows once it is read.
        const size = Math.max(stored, text === undefined ? 0 : Buffer.byteLength(text))
        if (taken > 0 && bytes + size > budget.bytes) break
        taken++
        last = seq
        bytes += size
        const record = recordOf(text)
        const kept = record ? undefined : recordOf(row?.payload)
        const picked = record ? !options.matches || options.matches(record) : options.unreadable === 'blank' || Boolean(kept && options.matches?.(kept))
        if (!picked) continue
        const value = record?.[field]
        const next = record && (value === null || value === undefined) ? undefined : blank(value)
        if (next === undefined) continue
        write.run(stableStringify({ ...(record ?? kept ?? {}), [field]: next }), last)
        changed++
      }
      return { next: last, done: page.length === 0 || (taken === page.length && page.length < budget.rows), changed }
    }
  }
}

/** The event's JSON, or undefined when it cannot be read. */
function eventText(row: Record<string, unknown> | undefined): string | undefined {
  if (!row) return undefined
  try {
    return payloadText(row)
  } catch {
    return undefined
  }
}

function recordOf(text: unknown): Record<string, unknown> | undefined {
  const value = parsed(text)
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function parsed(text: unknown): unknown {
  try {
    return JSON.parse(String(text)) as unknown
  } catch {
    return undefined
  }
}
