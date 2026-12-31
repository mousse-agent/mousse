import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { loadNetGroupsVectors } from './helpers'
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

const vectors = loadNetGroupsVectors()

describe('net-groups-vectors.json provenance', () => {
  it('matches the recorded SHA-256 and source metadata', () => {
    const rawBytes = readFileSync(new URL('./fixtures/net-groups-vectors.json', import.meta.url))
    const source = JSON.parse(
      readFileSync(new URL('./fixtures/net-groups-vectors.source.json', import.meta.url), 'utf8')
    ) as { repo: string; commit: string; path: string; sha256: string }

    expect(source.repo).toBe('mousse-agent/mousse-net')
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(source.path).toBe('spec/vectors/groups.json')
    expect(createHash('sha256').update(rawBytes).digest('hex')).toBe(source.sha256)
  })
})

describe('accountDevices ticket derivations (test helper against Net spec/vectors/groups.json)', () => {
  it.each(vectors.tickets.map((ticket, index) => ({ index, ...ticket })))(
    'matches Net ticket vector $index',
    (vector) => {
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
    }
  )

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
