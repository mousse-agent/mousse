import { createHash, createPrivateKey, sign } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ComputerIdentity, computerIdOf } from '../../src/mms/identity/computer'
import { checkProof, fixedBytes, proofTranscript, type ProofTranscript } from '../../src/mms/netEngine/computerProof'
import type { ComputerId } from '../../src/shared/ref'
import { idBody } from '../../src/shared/net/ids'
import vectors from '../../test-vectors/computer-proof.json'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

const bytes = (value: string | null): Uint8Array | null => (value === null ? null : Buffer.from(value, 'base64url'))
const seedKey = (seed: string) =>
  createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]),
    format: 'der',
    type: 'pkcs8'
  })
type Case = (typeof vectors.cases)[number]
const fieldsOf = (c: Case): ProofTranscript => ({
  initiatorEndpoint: c.initiatorEndpoint,
  responderEndpoint: c.responderEndpoint,
  initiatorComputer: c.initiatorComputer as ComputerId,
  responderComputer: c.responderComputer as ComputerId,
  initiatorChallenge: bytes(c.initiatorChallenge)!,
  responderChallenge: bytes(c.responderChallenge)!,
  initiatorEnrollment: bytes(c.initiatorEnrollment)!,
  responderEnrollment: bytes(c.responderEnrollment)!,
  initiatorYours: bytes(c.initiatorYours),
  responderYours: bytes(c.responderYours)
})
const initiatorKey = Buffer.from(vectors.initiatorKey.publicKey, 'hex')
const responderKey = Buffer.from(vectors.responderKey.publicKey, 'hex')
const initiator = computerIdOf(initiatorKey)
const responder = computerIdOf(responderKey)
/** Some third computer checking, so neither side's id is its own. */
const third = computerIdOf(Buffer.alloc(32, 9))

describe('the shared vectors', () => {
  it.each(vectors.cases)('$name: T is the vector bytes and both proofs verify', (c) => {
    const fields = fieldsOf(c)
    expect(proofTranscript(fields, 'initiator').toString('hex')).toBe(c.initiatorTranscript)
    expect(proofTranscript(fields, 'responder').toString('hex')).toBe(c.responderTranscript)
    expect(
      checkProof({ transcript: fields, signer: 'initiator', computerKey: initiatorKey, proof: bytes(c.initiatorProof)!, self: responder })
    ).toEqual({ ok: true, computer: initiator })
    expect(
      checkProof({ transcript: fields, signer: 'responder', computerKey: responderKey, proof: bytes(c.responderProof)!, self: initiator })
    ).toEqual({ ok: true, computer: responder })
  })
})

describe('a proof is refused', () => {
  const base = vectors.cases[0]!
  const fields = fieldsOf(base)
  const proof = bytes(base.responderProof)!
  // Each row: what the checker sees, against the responder's proof signed over the vector's T.
  const rows: Array<{ name: string; transcript?: Partial<ProofTranscript>; key?: Uint8Array; self?: ComputerId; pinned?: ComputerId; proof?: Uint8Array; reason: string }> = [
    { name: 'from another endpoint than the connection’s', transcript: { responderEndpoint: 'c'.repeat(64) }, reason: 'bad_proof' },
    { name: 'from another initiator endpoint', transcript: { initiatorEndpoint: 'c'.repeat(64) }, reason: 'bad_proof' },
    { name: 'replayed into a hello with a fresh challenge', transcript: { initiatorChallenge: Buffer.alloc(32, 7) }, reason: 'bad_proof' },
    { name: 'signed for the other role', proof: bytes(base.initiatorProof)!, reason: 'bad_proof' },
    { name: 'with a key that does not hash to the claimed id', key: initiatorKey, reason: 'key_mismatch' },
    { name: 'claiming the checker’s own id', self: responder, reason: 'own_id' },
    { name: 'on a row another computer proved', pinned: third, reason: 'computer_changed' },
    { name: 'with a cut signature', proof: proof.subarray(0, 40), reason: 'bad_proof' }
  ]
  it.each(rows)('$name', (row) => {
    expect(
      checkProof({
        transcript: { ...fields, ...row.transcript },
        signer: 'responder',
        computerKey: row.key ?? responderKey,
        proof: row.proof ?? proof,
        self: row.self ?? initiator,
        ...(row.pinned ? { pinned: row.pinned } : {})
      })
    ).toEqual({ ok: false, reason: row.reason })
  })

  it('accepts the same proof on a row the same computer proved', () => {
    expect(checkProof({ transcript: fields, signer: 'responder', computerKey: responderKey, proof, self: initiator, pinned: responder }).ok).toBe(true)
  })
})

describe('small-order points, which anyone could sign for', () => {
  // libsodium's `has_small_order` blocklist, each also with its sign bit set.
  const SMALL_ORDER = [
    '0000000000000000000000000000000000000000000000000000000000000000',
    '0100000000000000000000000000000000000000000000000000000000000000',
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
    'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
    'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
    'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f'
  ].flatMap((hex) => {
    const signed = Buffer.from(hex, 'hex')
    signed[31] = signed[31]! | 0x80
    return [{ name: hex.slice(0, 8), point: Buffer.from(hex, 'hex') }, { name: `${hex.slice(0, 8)} with its sign bit`, point: signed }]
  })
  /** The id such a key would hash to, derived here, since `computerIdOf` gives it none. */
  const idOf = (key: Uint8Array) => {
    const digest = createHash('sha256').update(key).digest()
    let value = 0n
    for (const byte of digest.subarray(0, 17)) value = (value << 8n) | BigInt(byte)
    return `cmp_${idBody(value >> 6n)}` as ComputerId
  }
  const fields = fieldsOf(vectors.cases[0]!)

  it.each(SMALL_ORDER)('$name: gets no id, and a proof under it is refused', ({ point }) => {
    expect(() => computerIdOf(point)).toThrow(/small-order/)
    expect(
      checkProof({
        transcript: { ...fields, responderComputer: idOf(point) },
        signer: 'responder',
        computerKey: point,
        proof: Buffer.concat([Buffer.from(SMALL_ORDER[2]!.point), Buffer.alloc(32)]),
        self: initiator
      })
    ).toEqual({ ok: false, reason: 'weak_key' })
  })

  it('the forgery the review named: the identity key, with R the identity and S = 0, is refused', () => {
    const identityPoint = Buffer.alloc(32)
    identityPoint[0] = 1
    const forged = Buffer.concat([identityPoint, Buffer.alloc(32)])
    expect(
      checkProof({ transcript: { ...fields, responderComputer: idOf(identityPoint) }, signer: 'responder', computerKey: identityPoint, proof: forged, self: initiator })
    ).toEqual({ ok: false, reason: 'weak_key' })
  })

  it.each(SMALL_ORDER)('$name as a signature’s R, under a real key, is refused', ({ point }) => {
    const proof = Buffer.concat([point, Buffer.alloc(32)])
    expect(checkProof({ transcript: fields, signer: 'responder', computerKey: responderKey, proof, self: initiator })).toEqual({ ok: false, reason: 'bad_proof' })
  })

  it('a signature whose S is not below the group order is refused, though S - L verifies', () => {
    const proof = Buffer.from(vectors.cases[0]!.responderProof, 'base64url')
    const L = (1n << 252n) + 27742317777372353535851937790883648493n
    let s = 0n
    for (let index = 63; index >= 32; index--) s = (s << 8n) | BigInt(proof[index]!)
    let big = s + L
    const stretched = Buffer.from(proof)
    for (let index = 32; index < 64; index++) {
      stretched[index] = Number(big & 0xffn)
      big >>= 8n
    }
    expect(checkProof({ transcript: fields, signer: 'responder', computerKey: responderKey, proof: stretched, self: initiator })).toEqual({ ok: false, reason: 'bad_proof' })
  })
})

describe('signing with the computer key', () => {
  it('a profile’s key signs a proof the other side accepts, and nothing else signs for it', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'computer-proof-')))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const identity = new ComputerIdentity({ profileDir: dir, record: { read: () => null, write: () => false } })
    const self = identity.id()!
    const fields: ProofTranscript = { ...fieldsOf(vectors.cases[0]!), initiatorComputer: self }
    const proof = identity.sign(proofTranscript(fields, 'initiator'))
    expect(checkProof({ transcript: fields, signer: 'initiator', computerKey: identity.publicKey()!, proof, self: responder })).toEqual({ ok: true, computer: self })
    // Another key's signature over the same T, sent with this profile's public key.
    const forged = sign(null, proofTranscript(fields, 'initiator'), seedKey(vectors.initiatorKey.seed))
    expect(checkProof({ transcript: fields, signer: 'initiator', computerKey: identity.publicKey()!, proof: forged, self: responder })).toEqual({ ok: false, reason: 'bad_proof' })
  })

  it('reads wire bytes only at their exact length and encoding', () => {
    expect(fixedBytes(Buffer.alloc(32, 1).toString('base64url'), 32)?.byteLength).toBe(32)
    expect(fixedBytes(Buffer.alloc(31, 1).toString('base64url'), 32)).toBeUndefined()
    expect(fixedBytes(Buffer.alloc(32, 1).toString('base64'), 32)).toBeUndefined()
    expect(fixedBytes(7, 32)).toBeUndefined()
  })
})
