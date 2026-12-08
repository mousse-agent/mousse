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
    // One statement, so the step whose size is checked is the one read: its payload is loaded only for an error step of
    // a bounded size, whatever agy writes meanwhile.
    const row = database.prepare(`SELECT step_type AS type,
      CASE WHEN step_type = ? AND length(step_payload) <= ? THEN step_payload END AS payload
      FROM steps ORDER BY idx DESC LIMIT 1`).get(ERROR_STEP_TYPE, MAX_PAYLOAD_BYTES) as { type?: unknown; payload?: unknown } | undefined
    if (row?.type !== ERROR_STEP_TYPE || !(row.payload instanceof Uint8Array)) return undefined
    return Buffer.from(row.payload).toString('utf8')
  } catch {
    return undefined
  } finally {
    try {
      database?.close()
    } catch { /* Already closed or never opened. */ }
  }
}
