import { createHash, hkdfSync } from 'node:crypto'

/**
 * Join-ticket ID, secret, and hash derivations for self-hosted account-wide Group membership.
 *
 * PROVISIONAL / DESIGN GAPS (mousse-spaces `docs/groups-account-devices.md` at 99eaf19):
 * 1. The design doc omits explicit HKDF hash, salt, and secret output length. The values below
 *    follow `mousse-net`'s existing `pairmail.rs` convention (HKDF-SHA256, empty salt -> RFC 5869
 *    32 zero bytes, 32-byte expanded output) and `src/mms/net/` usage. Confirm against the Spaces
 *    implementation before enabling `account-devices`.
 * 2. Design doc line 407 writes `SHA-256(secret)`, whereas the Spaces #156 handoff specifies
 *    `SHA-256("spaces/ticket-hash/v1" || secret)`. This module uses the domain-separated form
 *    from the handoff; confirm before wiring.
 * 3. TODO: import the shared vector file from `mousse-net` `spec/vectors/` once published. Do not
 *    treat local self-check test vectors as matching that future file.
 */

export const TICKET_ID_INFO_PREFIX = 'spaces/ticket-id/v1'
export const TICKET_SECRET_INFO_PREFIX = 'spaces/ticket/v1'
export const TICKET_HASH_PREFIX = 'spaces/ticket-hash/v1'

export const TICKET_SEED_BYTES = 32
export const SERVER_ID_BYTES = 16
export const TICKET_ID_BYTES = 16
export const TICKET_SECRET_BYTES = 32

const encoder = new TextEncoder()
const EMPTY_SALT = new Uint8Array(0)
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

/** PROVISIONAL: HKDF-SHA256, empty salt, first 16 bytes of `info = "spaces/ticket-id/v1" || group || member`. */
export function deriveTicketId(
  seed: Uint8Array,
  group: Uint8Array,
  member: Uint8Array
): Uint8Array {
  assertLength(seed, TICKET_SEED_BYTES, 'ticket seed')
  assertLength(group, SERVER_ID_BYTES, 'group id')
  assertLength(member, SERVER_ID_BYTES, 'member id')
  const info = concatBytes(TICKET_ID_PREFIX_BYTES, group, member)
  return new Uint8Array(hkdfSync('sha256', seed, EMPTY_SALT, info, TICKET_ID_BYTES))
}

/** PROVISIONAL: HKDF-SHA256, empty salt, 32 bytes of `info = "spaces/ticket/v1" || group || member`. */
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

/** PROVISIONAL: `SHA-256("spaces/ticket-hash/v1" || secret)` (see discrepancy note above). */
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
