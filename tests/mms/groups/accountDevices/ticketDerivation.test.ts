import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  deriveTicketHash,
  deriveTicketId,
  deriveTicketMaterial,
  deriveTicketSecret
} from '../../../../src/mms/groups/accountDevices'

const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, 'hex'))
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

/**
 * LOCAL SELF-CHECK VECTORS ONLY (RFC 5869 HKDF-SHA256, empty salt, 32-byte secret,
 * and SHA-256("spaces/ticket-hash/v1" || secret)). Independently computed with .NET HMACSHA256.
 *
 * TODO: import and assert against the shared vector file in `mousse-net` `spec/vectors/` once
 * published. These vectors do NOT claim to match that future file.
 */
const SELF_CHECK_SEED = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'
const SELF_CHECK_GROUP = '101112131415161718191a1b1c1d1e1f'
const SELF_CHECK_MEMBER = '202122232425262728292a2b2c2d2e2f'
const EXPECTED_ID = '1a05ecbe7bf651b2afff99dfcfdc361e'
const EXPECTED_SECRET = 'd5e70c290862a7b8d0a76cabc60a19e2724d7894ce0081903ae27bcf928b80cd'
const EXPECTED_HASH = '951a4fd717f5ca4268b50b80495192a2ec1bc487d768e5db77fa33401a027e59'

describe('accountDevices ticket derivations', () => {
  it('matches the provisional HKDF-SHA256 local self-check vector', () => {
    const seed = fromHex(SELF_CHECK_SEED)
    const group = fromHex(SELF_CHECK_GROUP)
    const member = fromHex(SELF_CHECK_MEMBER)

    const derived = deriveTicketMaterial(seed, group, member)
    expect(derived.id.byteLength).toBe(16)
    expect(derived.secret.byteLength).toBe(32)
    expect(derived.hash.byteLength).toBe(32)
    expect(toHex(derived.id)).toBe(EXPECTED_ID)
    expect(toHex(derived.secret)).toBe(EXPECTED_SECRET)
    expect(toHex(derived.hash)).toBe(EXPECTED_HASH)
  })

  it('separates domains across id, secret, hash, seed, and (group, member) ordering', () => {
    const seed = fromHex(SELF_CHECK_SEED)
    const otherSeed = fromHex('ff'.repeat(32))
    const group = fromHex(SELF_CHECK_GROUP)
    const member = fromHex(SELF_CHECK_MEMBER)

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
    const seed = fromHex(SELF_CHECK_SEED)
    const group = fromHex(SELF_CHECK_GROUP)
    const member = fromHex(SELF_CHECK_MEMBER)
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
