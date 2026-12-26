import { deflateSync, inflateSync } from 'node:zlib'
import type { ProfileDatabase } from './db/ProfileDatabase'

/**
 * How `thread_events` holds an event's JSON. `payload` is the JSON itself and `packed` is null, or, for a large event of a
 * type listed here, `packed` is the whole JSON compressed and `payload` keeps only the fields SQL reads from that type.
 * `payload` is valid JSON either way. A build without `packed` would take the kept fields for the whole event, and would
 * leave a deleted thread's text in `packed`, so the column comes with a schema version such a build refuses to open.
 */

/**
 * The types that may be compressed, with the top-level fields that stay readable: those a `json_extract` on that type
 * reads, and the id deleting a thread for good finds the event by when `packed` is damaged (`forgetThreadText`).
 */
const PACKED_TYPES: ReadonlyMap<string, readonly string[]> = new Map([
  ['attempt.status', []],
  ['effect.status', []],
  ['delegation.status', ['delegationId']],
  ['inbox.status', ['inboxId', 'status', 'change']]
])

/** An event of at least this many UTF-8 bytes is compressed. */
export const PACK_MIN_BYTES = 1024

/** The schema that adds `packed`, and the one before it. */
export const PACKED_SCHEMA = 41
export const TEXT_SCHEMA = 40

/** The newest schema `restoreTextPayloads` goes back from: what 42 (`moved_commands`), 43 and 44 (`starter`) add, it takes out. */
export const RESTORABLE_SCHEMA = 44
/** The schema that adds `starter` to `runs` and `inbox`. */
const STARTER_SCHEMA = 43
/** The schema that adds it to what waits for another computer. */
const REMOTE_STARTER_SCHEMA = 44

/** The first byte of `packed`: zlib, whose checksum makes a damaged value an error instead of different text. */
const CODEC_ZLIB = 1

export interface StoredPayload {
  payload: string
  packed: Uint8Array | null
}

/** `json`, the stable JSON of `value`, as the row stores it: compressed only when that makes the row smaller. */
export function storePayload(type: string, value: unknown, json: string): StoredPayload {
  const text: StoredPayload = { payload: json, packed: null }
  const fields = PACKED_TYPES.get(type)
  if (!fields || !value || typeof value !== 'object') return text
  const raw = Buffer.from(json, 'utf8')
  if (raw.length < PACK_MIN_BYTES) return text
  const record = value as Record<string, unknown>
  const payload = JSON.stringify(Object.fromEntries(fields.map((field) => [field, record[field]])))
  const packed = Buffer.concat([Buffer.of(CODEC_ZLIB), deflateSync(raw)])
  return Buffer.byteLength(payload) + packed.length < raw.length ? { payload, packed } : text
}

/** The event's whole JSON. Throws on a damaged value or a codec this build does not know. */
export function payloadText(row: { payload?: unknown; packed?: unknown }): string {
  if (!(row.packed instanceof Uint8Array)) return String(row.payload)
  if (row.packed[0] !== CODEC_ZLIB) throw new Error(`Unknown event payload codec ${row.packed[0]}.`)
  return inflateSync(row.packed.subarray(1)).toString('utf8')
}

/** How many bytes the compressed events take as text. Throws on a damaged one. */
export function packedTextBytes(db: ProfileDatabase): number {
  let bytes = 0
  for (const row of db.database.prepare('SELECT packed FROM thread_events WHERE packed IS NOT NULL').iterate()) bytes += Buffer.byteLength(payloadText(row))
  return bytes
}

/**
 * Puts every compressed event back as text and takes the column out, so a build of schema 40 opens the database again with
 * nothing lost; `moved_commands` and who started a run or a notice, which only later builds read, go too. For a database no daemon has open
 * (`prepareDowngrade`): dropping a column rewrites its table. One transaction, so a failure (a damaged event, a full
 * disk) leaves the database as it was. Returns how many events it put back.
 */
export function restoreTextPayloads(db: ProfileDatabase): number {
  return db.transaction(() => {
    const schema = db.userVersion()
    if (schema < PACKED_SCHEMA || schema > RESTORABLE_SCHEMA) throw new Error(`Only a schema ${PACKED_SCHEMA} to ${RESTORABLE_SCHEMA} database can go back to ${TEXT_SCHEMA}, not ${schema}.`)
    const next = db.database.prepare('SELECT seq, payload, packed FROM thread_events WHERE packed IS NOT NULL AND seq > ? ORDER BY seq LIMIT 1')
    const write = db.database.prepare('UPDATE thread_events SET payload = ?, packed = NULL WHERE seq = ?')
    let restored = 0
    for (let row = next.get(0); row; row = next.get(Number(row.seq))) {
      write.run(payloadText(row), Number(row.seq))
      restored++
    }
    if (schema >= REMOTE_STARTER_SCHEMA)
      db.database.exec('ALTER TABLE remote_launches DROP COLUMN stop_starter; ALTER TABLE remote_archive DROP COLUMN starter; ALTER TABLE remote_expiry DROP COLUMN starter')
    if (schema >= STARTER_SCHEMA) db.database.exec('ALTER TABLE runs DROP COLUMN starter; ALTER TABLE inbox DROP COLUMN starter')
    db.database.exec(`DROP TABLE IF EXISTS moved_commands; ALTER TABLE thread_events DROP COLUMN packed; DELETE FROM run_schema_migrations WHERE version >= ${PACKED_SCHEMA}; PRAGMA user_version=${TEXT_SCHEMA}`)
    return restored
  })
}
