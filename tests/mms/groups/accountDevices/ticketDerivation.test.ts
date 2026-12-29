import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  TICKET_HASH_PREFIX,
  deriveTicketHash,
  deriveTicketId,
  deriveTicketMaterial,
  deriveTicketSecret
} from './ticketDerivation'

const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, 'hex'))
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const seq = (start: number, length: number): string =>
  Array.from({ length }, (_, i) => (start + i).toString(16).padStart(2, '0')).join('')

/**
 * Exact ticket derivation vectors specified by Net (98fbee):
 * HKDF-SHA256 (RFC 5869), empty salt (32 zero bytes in extract), IKM = 32-byte seed,
 * info = ASCII prefix || raw 16-byte group || raw 16-byte member, L = 32.
 *
 * TODO: import and assert against the shared `spec/vectors/` file (including the
 * fresh-envelope fixture) once it lands in `mousse-net`.
 */
const NET_VECTORS = [
  {
    name: 'all-zero seed, group, and member',
    seed: '00'.repeat(32),
    group: '00'.repeat(16),
    member: '00'.repeat(16),
    id: '357b882c2328e2522feecd7e0914da48',
    secret: '57e104952e336a9e2b145fbd29e65af699ff58a862f62337bd679fc4adff13c3'
  },
  {
    name: 'sequential seed with 0x47 group and 0x4d member',
    seed: seq(0, 32),
    group: '47'.repeat(16),
    member: '4d'.repeat(16),
    id: '7c8e1ed7ca08253477e05e81f1494eea',
    secret: 'a8f320b0aaff0b1818f4ffcf2e54b88d006fd8f22f88a0ad68b54dfc444d1ce1'
  },
  {
    name: '0xff seed with sequential group and member',
    seed: 'ff'.repeat(32),
    group: seq(0, 16),
    member: seq(0x10, 16),
    id: '156e347269b4c07386031d24655d6108',
    secret: 'c6e01e06c5364018ce711b35dfadce3f106b4ff81d52326f45290c289a166216'
  }
] as const

describe('accountDevices ticket derivations (test helper matching Net spec)', () => {
  it.each(NET_VECTORS)('matches Net vector: $name', (vector) => {
    const derived = deriveTicketMaterial(fromHex(vector.seed), fromHex(vector.group), fromHex(vector.member))
    expect(derived.id.byteLength).toBe(16)
    expect(derived.secret.byteLength).toBe(32)
    expect(derived.hash.byteLength).toBe(32)
    expect(toHex(derived.id)).toBe(vector.id)
    expect(toHex(derived.secret)).toBe(vector.secret)

    // hash = SHA-256("spaces/ticket-hash/v1" || secret)
    const expectedHash = createHash('sha256')
      .update(TICKET_HASH_PREFIX, 'ascii')
      .update(derived.secret)
      .digest('hex')
    expect(toHex(derived.hash)).toBe(expectedHash)
  })

  it('separates domains across id, secret, hash, seed, and (group, member) ordering', () => {
    const seed = fromHex(seq(0, 32))
    const otherSeed = fromHex('ff'.repeat(32))
    const group = fromHex('47'.repeat(16))
    const member = fromHex('4d'.repeat(16))

    const id = deriveTicketId(seed, group, member)
    const secret = deriveTicketSecret(seed, group, member)
    const hash = deriveTicketHash(secret)

    expect(toHex(id)).not.toBe(toHex(secret.subarray(0, 16)))
    expect(toHex(deriveTicketId(seed, member, group))).not.toBe(toHex(id))
    expect(toHex(deriveTicketSecret(seed, member, group))).not.toBe(toHex(secret))
    expect(toHex(deriveTicketId(otherSeed, group, member))).not.toBe(toHex(id))
    expect(toHex(deriveTicketSecret(otherSeed, group, member))).not.toBe(toHex(secret))

    // Domain-separated ticket hash differs from plain SHA-256(secret).
    const plainHash = createHash('sha256').update(secret).digest('hex')
    expect(toHex(hash)).not.toBe(plainHash)
  })

  it('rejects wrong byte lengths without leaking input bytes', () => {
    const seed = fromHex(seq(0, 32))
    const group = fromHex('47'.repeat(16))
    const member = fromHex('4d'.repeat(16))
    const badSeed = new Uint8Array(16).fill(0xab)

    expect(() => deriveTicketId(badSeed, group, member)).toThrow(RangeError)
    try {
      deriveTicketSecret(badSeed, group, member)
    } catch (error) {
      expect(String(error)).not.toContain('abababab')
    }
    expect(() => deriveTicketId(seed, new Uint8Array(15), member)).toThrow(RangeError)
    expect(() => deriveTicketSecret(seed, group, new Uint8Array(17))).toThrow(RangeError)
    expect(() => deriveTicketHash(new Uint8Array(16))).toThrow(RangeError)
  })
})
