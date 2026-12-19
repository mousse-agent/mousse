import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { computerIdOf, hasSmallOrder } from '../identity/computer'
import { isComputerId, type ComputerId } from '../../shared/ref'
import type { NodeId } from '../../shared/net'

/**
 * The computer proof of `mousse.hello` (`docs/plans/computer-ids.md`, "Proving an id: the hello"). Each side signs the
 * transcript T with its computer key; T binds both endpoints, both computer ids, two fresh challenges and both
 * enrollments, so a proof is good for one connection between these two endpoints only. The endpoints come from the
 * authenticated connection, never from the message.
 */

export const PROOF_LABEL = 'mousse-computer-proof/1'
/** Challenge bytes, fresh per hello. */
export const CHALLENGE_BYTES = 32
/** `own_enrollment` bytes, random per pairing row. */
export const ENROLLMENT_BYTES = 32

export type ProofRole = 'initiator' | 'responder'

/** What T is made of. Enrollments and challenges are their raw bytes; `yours` is empty when null. */
export interface ProofTranscript {
  initiatorEndpoint: string
  responderEndpoint: string
  initiatorComputer: ComputerId
  responderComputer: ComputerId
  initiatorChallenge: Uint8Array
  responderChallenge: Uint8Array
  initiatorEnrollment: Uint8Array
  responderEnrollment: Uint8Array
  /** The enrollment the initiator says the responder has (its pin), or null. */
  initiatorYours: Uint8Array | null
  /** The enrollment the responder says the initiator has, or null. */
  responderYours: Uint8Array | null
}

/**
 * T for `role`: the label, then each field in the plan's order, then the role; every item framed by its byte length as
 * a 4-byte big-endian number. Strings are UTF-8; endpoints in lowercase, as each side may hold one in its own case. `test-vectors/computer-proof.json` pins the bytes for the phone.
 */
export function proofTranscript(fields: ProofTranscript, role: ProofRole): Buffer {
  const items: Uint8Array[] = [
    Buffer.from(PROOF_LABEL, 'utf8'),
    Buffer.from(fields.initiatorEndpoint.toLowerCase(), 'utf8'),
    Buffer.from(fields.responderEndpoint.toLowerCase(), 'utf8'),
    Buffer.from(fields.initiatorComputer, 'utf8'),
    Buffer.from(fields.responderComputer, 'utf8'),
    fields.initiatorChallenge,
    fields.responderChallenge,
    fields.initiatorEnrollment,
    fields.responderEnrollment,
    fields.initiatorYours ?? new Uint8Array(),
    fields.responderYours ?? new Uint8Array(),
    Buffer.from(role, 'utf8')
  ]
  const parts: Buffer[] = []
  for (const item of items) {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(item.byteLength)
    parts.push(length, Buffer.from(item))
  }
  return Buffer.concat(parts)
}

export function newChallenge(): Buffer {
  return randomBytes(CHALLENGE_BYTES)
}

/** A fresh `own_enrollment`, base64url as the row and the hello carry it. */
export function newEnrollment(): string {
  return randomBytes(ENROLLMENT_BYTES).toString('base64url')
}

/** The bytes of a base64url field of exactly `length` bytes, or undefined when it is anything else. */
export function fixedBytes(value: unknown, length: number): Buffer | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) return undefined
  const bytes = Buffer.from(value, 'base64url')
  return bytes.byteLength === length && bytes.toString('base64url') === value ? bytes : undefined
}

/** Why a peer's proof was refused; Devices shows it on the row. */
export type ProofRefusal =
  /** The key the peer sent does not hash to the id it claims. */
  | 'key_mismatch'
  /** The key is a small-order point, which anyone could sign for (`hasSmallOrder`). */
  | 'weak_key'
  /** The signature does not verify over T: another connection, another endpoint, or an old proof replayed. */
  | 'bad_proof'
  /** The peer claims this computer's own id. */
  | 'own_id'
  /** The pairing was proven earlier by another computer. */
  | 'computer_changed'
  /** Another serving pairing here is proven by the same computer (two endpoints say they are one computer). */
  | 'computer_taken'
  /** The pairing was proven before, and this hello carries no proof: never downgraded to an unproven one. */
  | 'proof_required'
  /** The proof fields are there but not well formed, or out of order. */
  | 'malformed'

/**
 * Checks the other side's proof: its key hashes to its claimed id, the id is not this computer's, the row's pinned
 * computer (if any) is the same, and the signature verifies over T for the other side's role.
 */
export function checkProof(input: {
  transcript: ProofTranscript
  /** The role of the side that signed (the other side). */
  signer: ProofRole
  /** Its raw 32-byte Ed25519 public key. */
  computerKey: Uint8Array
  proof: Uint8Array
  /** This computer's own id. */
  self: ComputerId
  /** The computer the row was proven by before, if any. */
  pinned?: ComputerId
}): { ok: true; computer: ComputerId } | { ok: false; reason: ProofRefusal } {
  const claimed =
    input.signer === 'initiator' ? input.transcript.initiatorComputer : input.transcript.responderComputer
  if (input.computerKey.byteLength !== 32) return { ok: false, reason: 'key_mismatch' }
  if (hasSmallOrder(input.computerKey)) return { ok: false, reason: 'weak_key' }
  if (computerIdOf(input.computerKey) !== claimed) return { ok: false, reason: 'key_mismatch' }
  if (claimed === input.self) return { ok: false, reason: 'own_id' }
  if (input.pinned && input.pinned !== claimed) return { ok: false, reason: 'computer_changed' }
  // Refused as libsodium does, since Node's verify does not: a signature whose R is a small-order point, or whose S is
  // not below the group order L.
  if (input.proof.byteLength !== 64 || hasSmallOrder(input.proof.subarray(0, 32)) || !canonicalScalar(input.proof.subarray(32)))
    return { ok: false, reason: 'bad_proof' }
  let good = false
  try {
    good = verify(null, proofTranscript(input.transcript, input.signer), publicKeyOf(input.computerKey), input.proof)
  } catch {
    good = false
  }
  return good ? { ok: true, computer: claimed } : { ok: false, reason: 'bad_proof' }
}

/** This computer's side of a proof: its id and key, its endpoint, and a way to sign that keeps the key private. */
export interface ProofSelf {
  computer: ComputerId
  computerKey: Uint8Array
  sign(data: Uint8Array): Uint8Array
}

/** What a session needs from the pairing's row and `computers.ts` to prove and check a hello. */
export interface HelloProofPort {
  /** This computer's id and key; undefined while it has none (its key file is missing): it says a plain hello. */
  self(): ProofSelf | undefined
  /** This computer's own endpoint (the helper's identity), for T. */
  endpoint(): string | undefined
  /** The pairing's row: its own enrollment, and the computer that proved it before, if any. */
  row(pairing: NodeId): { ownEnrollment: string; pinned?: ComputerId; required?: boolean } | undefined
  /** The other side proved `computer`: pins it (and records the aliases at the first proof), or says why not. */
  proven(pairing: NodeId, computer: ComputerId, name?: string): ProofRefusal | undefined
  /** A check failed: the row is marked with the reason Devices shows. */
  refused(pairing: NodeId, reason: ProofRefusal, computer?: ComputerId): void
}

/** The proof fields a hello carries (`computer`, `computerKey`, `challenge`, `enrollment`). */
export function helloProofFields(self: ProofSelf, challenge: Uint8Array, mine: string): Record<string, unknown> {
  return {
    computer: self.computer,
    computerKey: Buffer.from(self.computerKey).toString('base64url'),
    challenge: Buffer.from(challenge).toString('base64url'),
    enrollment: { mine, yours: null }
  }
}

export interface HelloProof {
  computer: ComputerId
  computerKey: Buffer
  challenge: Buffer
  mine: Buffer
  yours: Buffer | null
}

/**
 * The proof fields of a hello: undefined when it carries none (a build from before proofs), `malformed` when some are
 * there but not all, or not well formed.
 */
export function readHelloProof(header: Record<string, unknown>): HelloProof | 'malformed' | undefined {
  if (header.computer === undefined && header.computerKey === undefined && header.challenge === undefined) return undefined
  const enrollment = header.enrollment as { mine?: unknown; yours?: unknown } | undefined
  const computer = header.computer
  const computerKey = fixedBytes(header.computerKey, 32)
  const challenge = fixedBytes(header.challenge, CHALLENGE_BYTES)
  const mine = fixedBytes(enrollment?.mine, ENROLLMENT_BYTES)
  const yours = enrollment?.yours === null || enrollment?.yours === undefined ? null : fixedBytes(enrollment.yours, ENROLLMENT_BYTES)
  if (typeof computer !== 'string' || !isComputerId(computer) || !computerKey || !challenge || !mine || yours === undefined)
    return 'malformed'
  return { computer, computerKey, challenge, mine, yours }
}

/** An Ed25519 signature's bytes on the wire (`proof`). */
export function readProof(value: unknown): Buffer | undefined {
  return fixedBytes(value, 64)
}

/** The order of the Ed25519 base point: 2^252 + 27742317777372353535851937790883648493. */
const GROUP_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n

/** Whether a 32-byte little-endian scalar is below L (a canonical S). */
function canonicalScalar(bytes: Uint8Array): boolean {
  let value = 0n
  for (let index = bytes.byteLength - 1; index >= 0; index--) value = (value << 8n) | BigInt(bytes[index]!)
  return value < GROUP_ORDER
}

/** A raw Ed25519 public key as a key object. */
function publicKeyOf(raw: Uint8Array) {
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' })
}
