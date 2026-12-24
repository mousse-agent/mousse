/**
 * How a row's JSON is held in `items.payload`: as text, or, in a format-4 database, compressed.
 *
 * SQLite keeps the type a value was stored with, so the type is the marker: TEXT is the JSON itself, a BLOB is one
 * codec byte and the compressed bytes. No text can be mistaken for a compressed row. Builds that know only format 2
 * would misread a BLOB, so one is written only into a database marked format 4, which they refuse to open.
 */
import type { DatabaseSync } from 'node:sqlite'
import { deflateSync, inflateSync } from 'node:zlib'

/** A payload of at least this many UTF-8 bytes is compressed: a smaller one fits a page or two and saves little. */
export const COMPRESS_MIN_BYTES = 4096

/** zlib, whose own checksum makes a damaged row an error instead of different text. */
const CODEC_ZLIB = 1

/** The payload as a format-4 database stores it: compressed when it is large and that makes it smaller. */
export function encodePayload(json: string): string | Uint8Array {
  if (json.length * 3 < COMPRESS_MIN_BYTES) return json
  const raw = Buffer.from(json, 'utf8')
  if (raw.length < COMPRESS_MIN_BYTES) return json
  const packed = Buffer.concat([Buffer.of(CODEC_ZLIB), deflateSync(raw)])
  // Text UTF-8 cannot hold exactly would come back changed; JSON.stringify never writes any, and it stays text.
  return packed.length < raw.length && raw.toString('utf8') === json ? packed : json
}

/** The JSON a stored payload holds. Throws on a damaged value or a codec this build does not know. */
export function decodePayload(stored: string | Uint8Array): string {
  if (typeof stored === 'string') return stored
  if (stored[0] !== CODEC_ZLIB) throw new Error(`Unknown payload codec ${stored[0]}`)
  return inflateSync(stored.subarray(1)).toString('utf8')
}

/**
 * `items.payload` as JSON text, for any SQL that reads it (`SELECT`, `json_extract`, `instr`). Text costs no function
 * call. The connection needs `registerPayloadText`.
 */
export const PAYLOAD_TEXT = "CASE typeof(payload) WHEN 'blob' THEN payload_text(payload) ELSE payload END"

export function registerPayloadText(db: DatabaseSync): void {
  db.function('payload_text', { deterministic: true }, (stored) => decodePayload(stored as string | Uint8Array))
}
