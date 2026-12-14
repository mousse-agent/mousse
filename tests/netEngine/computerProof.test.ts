import { createPrivateKey, sign } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ComputerIdentity, computerIdOf } from '../../src/mms/identity/computer'
import { checkProof, fixedBytes, proofTranscript, type ProofTranscript } from '../../src/mms/netEngine/computerProof'
import type { ComputerId } from '../../src/shared/ref'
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
