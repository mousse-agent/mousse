import { createHash, hkdfSync } from 'node:crypto'

/**
 * TEST & VERIFICATION HELPER ONLY — not on the desktop production path.
 *
 * The Net helper derives join tickets in production and returns `{ id, secret }`.
 * This helper matches the exact specification confirmed by Net (98fbee):
 *   - HKDF-SHA256 (RFC 5869), salt empty (32 zero bytes in extract), IKM = 32-byte seed,
 *     info = ASCII prefix || raw 16-byte group || raw 16-byte member, L = 32.
 *   - `id` = first 16 bytes of HKDF(seed, "spaces/ticket-id/v1" || group || member).
 *   - `secret` = HKDF(seed, "spaces/ticket/v1" || group || member).
 *   - `hash` (for IssueDeviceTicket) = SHA-256("spaces/ticket-hash/v1" || secret).
 *
 * TODO: import the shared vector file from `mousse-net` `spec/vectors/` (including the
 * fresh-envelope fixture) once published.
 */

export const TICKET_ID_INFO_PREFIX = 'spaces/ticket-id/v1'
export const TICKET_SECRET_INFO_PREFIX = 'spaces/ticket/v1'
export const TICKET_HASH_PREFIX = 'spaces/ticket-hash/v1'

export const TICKET_SEED_BYTES = 32
export const SERVER_ID_BYTES = 16
export const TICKET_ID_BYTES = 16
export const TICKET_SECRET_BYTES = 32

const encoder = new TextEncoder()
// RFC 5869 extract treats an empty salt as HashLen (32) zero bytes for SHA-256.
const EMPTY_SALT = new Uint8Array(32)
const TICKET_ID_PREFIX_BYTES = encoder.encode(TICKET_ID_INFO_PREFIX)
const TICKET_SECRET_PREFIX_BYTES = encoder.encode(TICKET_SECRET_INFO_PREFIX)
const TICKET_HASH_PREFIX_BYTES = encoder.encode(TICKET_HASH_PREFIX)

export interface DerivedTicketMaterial {
  readonly id: Uint8Array
  readonly secret: Uint8Array
  readonly hash: Uint8Array
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function assertLength(value: Uint8Array, expected: number, label: string): void {
  if (!(value instanceof Uint8Array) || value.byteLength !== expected) {
    throw new RangeError(`${label} must be exactly ${expected} bytes`)
  }
}

export function deriveTicketId(
  seed: Uint8Array,
  group: Uint8Array,
  member: Uint8Array
): Uint8Array {
  assertLength(seed, TICKET_SEED_BYTES, 'ticket seed')
  assertLength(group, SERVER_ID_BYTES, 'group id')
  assertLength(member, SERVER_ID_BYTES, 'member id')
  const info = concatBytes(TICKET_ID_PREFIX_BYTES, group, member)
  return new Uint8Array(hkdfSync('sha256', seed, EMPTY_SALT, info, TICKET_SECRET_BYTES)).slice(0, TICKET_ID_BYTES)
}

export function deriveTicketSecret(
  seed: Uint8Array,
  group: Uint8Array,
  member: Uint8Array
): Uint8Array {
  assertLength(seed, TICKET_SEED_BYTES, 'ticket seed')
  assertLength(group, SERVER_ID_BYTES, 'group id')
  assertLength(member, SERVER_ID_BYTES, 'member id')
  const info = concatBytes(TICKET_SECRET_PREFIX_BYTES, group, member)
  return new Uint8Array(hkdfSync('sha256', seed, EMPTY_SALT, info, TICKET_SECRET_BYTES))
}

export function deriveTicketHash(secret: Uint8Array): Uint8Array {
  assertLength(secret, TICKET_SECRET_BYTES, 'ticket secret')
  const hash = createHash('sha256')
  hash.update(TICKET_HASH_PREFIX_BYTES)
  hash.update(secret)
  return new Uint8Array(hash.digest())
}

export function deriveTicketMaterial(
  seed: Uint8Array,
  group: Uint8Array,
  member: Uint8Array
): DerivedTicketMaterial {
  const id = deriveTicketId(seed, group, member)
  const secret = deriveTicketSecret(seed, group, member)
  const hash = deriveTicketHash(secret)
  return { id, secret, hash }
}
