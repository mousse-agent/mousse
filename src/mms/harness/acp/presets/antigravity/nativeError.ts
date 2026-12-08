import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** `CORTEX_STEP_TYPE_ERROR_MESSAGE`: the step `agy` ends a prompt with when the model's API refused it. */
const ERROR_STEP_TYPE = 17

/**
 * The largest error step read (Google's verification error was 5,388 bytes, December 2026). A larger one is skipped
 * unread: SQLite gives a blob's length from the record alone, but loads it whole to cut it.
 */
const MAX_PAYLOAD_BYTES = 65_536

/** A session id `agy` gives: letters, digits and dashes, so it names a file of its own and never a path. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/

/**
 * The error `agy` recorded as the last step of session `sessionId`, from its saved conversation in `appData`
 * (`<app data>/conversations/<session>.db`), read-only: the text of the step's payload ("Verification Required",
 * "PERMISSION_DENIED (code 403): …", then the HTTP body). Undefined when the last step is not an error, or the file is
 * missing or unreadable (an older `agy`, a store of another shape).
 */
export function agyLastError(appData: string, sessionId: string): string | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(join(appData, 'conversations', `${sessionId}.db`), { readOnly: true })
    database.exec('PRAGMA busy_timeout = 100')
    // The last step's type and size first; its payload is loaded only for an error step of a bounded size.
    const last = database.prepare('SELECT idx, step_type AS type, length(step_payload) AS size FROM steps ORDER BY idx DESC LIMIT 1').get() as { idx?: unknown; type?: unknown; size?: unknown } | undefined
    if (last?.type !== ERROR_STEP_TYPE || typeof last.size !== 'number' || last.size > MAX_PAYLOAD_BYTES) return undefined
    const row = database.prepare('SELECT step_payload AS payload FROM steps WHERE idx = ?').get(last.idx as number) as { payload?: unknown } | undefined
    return row?.payload instanceof Uint8Array ? Buffer.from(row.payload).toString('utf8') : undefined
  } catch {
    return undefined
  } finally {
    try {
      database?.close()
    } catch { /* Already closed or never opened. */ }
  }
}
