import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { NetError } from '../../../shared/net/errors'
import { validateSignedDocument } from '../../../shared/net/schemas'
import type { SignedDocumentKind } from '../../../shared/net/schemas'
import type { Base64Url, Signed } from '../../../shared/net/identity'
import { canonicalJson, parseProtocolJson } from '../sync/codec'
import { MAX_INLINE_ENVELOPE_BYTES } from '../../../shared/net/limits'

export function decodeBase64(value: string, length?: number): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value))
    throw new NetError('bad_request', 'Invalid base64url encoding.')
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value || (length !== undefined && bytes.length !== length))
    throw new NetError('bad_request', 'Invalid encoded byte length.')
  return bytes
}

export function rawPublicKey(key: KeyObject): Base64Url {
  const publicKey = key.type === 'private' ? createPublicKey(key) : key
  if (publicKey.asymmetricKeyType !== 'ed25519' && publicKey.asymmetricKeyType !== 'x25519')
    throw new NetError('bad_request', 'Expected an Ed25519 or X25519 key.')
  return publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
}

export function publicKeyFromRaw(value: Base64Url, kind: 'ed25519' | 'x25519'): KeyObject {
  // Only signing keys repeat; agreement keys are mostly one-off ephemerals that would push them out.
  const cached = kind === 'ed25519' ? publicKeys.get(value) : undefined
  if (cached) return cached
  const prefix = kind === 'ed25519' ? '302a300506032b6570032100' : '302a300506032b656e032100'
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from(prefix, 'hex'), decodeBase64(value, 32)]),
    format: 'der',
    type: 'spki'
  })
  if (kind === 'ed25519') publicKeys.set(value, key)
  return key
}

export function generateSigningKey(): { privateKey: string; publicKey: Base64Url } {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: rawPublicKey(pair.publicKey)
  }
}

export function signBytes(bytes: Uint8Array, privateKey: string): Uint8Array {
  return sign(null, bytes, createPrivateKey(privateKey))
}

export function verifyBytes(bytes: Uint8Array, signature: Uint8Array, publicKey: Base64Url): void {
  try {
    if (
      signature.length !== 64 ||
      !verify(null, bytes, publicKeyFromRaw(publicKey, 'ed25519'), signature)
    )
      throw new Error('Signature mismatch.')
  } catch (cause) {
    throw new NetError('bad_signature', undefined, { cause })
  }
}

export function signedDocument(value: unknown, signer: (bytes: Uint8Array) => Uint8Array): Signed {
  const bytes = canonicalJson(value)
  if (bytes.length > MAX_INLINE_ENVELOPE_BYTES) throw new NetError('too_large')
  return {
    payload: Buffer.from(bytes).toString('base64url'),
    sig: Buffer.from(signer(bytes)).toString('base64url')
  }
}

/** Most-recently-used map bounded by entry count and total key length. Keys are the exact inputs they stand for. */
export class BoundedResults<V> {
  private readonly entries = new Map<string, V>()
  private chars = 0
  constructor(
    private readonly maxEntries: number,
    private readonly maxChars: number
  ) {}
  get size(): number {
    return this.entries.size
  }
  has(key: string): boolean {
    return this.entries.has(key)
  }
  get(key: string): V | undefined {
    if (!this.entries.has(key)) return undefined
    const value = this.entries.get(key)!
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }
  set(key: string, value: V): void {
    if (key.length > this.maxChars) return
    if (this.entries.delete(key)) this.chars -= key.length
    this.entries.set(key, value)
    this.chars += key.length
    for (const [oldest] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.chars <= this.maxChars) break
      this.entries.delete(oldest)
      this.chars -= oldest.length
    }
  }
}

/**
 * Parsed Ed25519 public keys by their exact encoding. Every record check names one of the same few delegation keys, and
 * parsing one costs more than the signature check itself. A key object is immutable, and only a successful parse
 * is kept, so a cached key is the one a fresh parse of the same string would give.
 */
const publicKeys = new BoundedResults<KeyObject>(1024, 128 * 1024)

/** Deep copy of a parsed protocol value; keeps the parser's null-prototype objects. */
export function copyProtocolValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyProtocolValue) as T
  if (value === null || typeof value !== 'object') return value
  const result = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(value))
    result[key] = copyProtocolValue((value as Record<string, unknown>)[key])
  return result as T
}

/**
 * Successful verifications, keyed by the exact wrapper strings, signer key and document kind. Every message re-checks
 * the stored roster and its delegations, so the same few documents are verified thousands of times. Verification only
 * reads its arguments, so an identical input always has the same answer; a document that differs in any byte, a
 * different key or a different kind is a different entry and takes the full path. Failures are never stored, and
 * callers get their own copy of the value.
 */
const verified = new BoundedResults<unknown>(512, 4 * 1024 * 1024)

export function verifyDocument<T>(document: Signed, key: Base64Url, kind?: SignedDocumentKind): T {
  return copyProtocolValue(verifiedDocument<T>(document, key, kind))
}

/**
 * `verifyDocument` without the copy, for callers that only read the result: the value is the cache's own, deeply
 * frozen, so a caller that tries to change it fails at once instead of changing the next caller's answer.
 */
export function verifiedDocument<T>(
  document: Signed,
  key: Base64Url,
  kind?: SignedDocumentKind
): T {
  if (!validateSignedDocument('signed', document))
    throw new NetError('bad_request', 'Malformed signed wrapper.')
  const entry = JSON.stringify([kind ?? null, key, document.sig, document.payload])
  if (verified.has(entry)) return verified.get(entry) as T
  const payload = decodeBase64(document.payload)
  if (payload.length > MAX_INLINE_ENVELOPE_BYTES) throw new NetError('too_large')
  verifyBytes(payload, decodeBase64(document.sig, 64), key)
  const value = parseProtocolJson(payload)
  if (kind && !validateSignedDocument(kind, value))
    throw new NetError('bad_delegation', 'Invalid signed identity document.')
  verified.set(entry, deepFreeze(value))
  return value as T
}

/** Freezes a parsed protocol value and everything in it; returns the same value. */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  return Object.freeze(value)
}

/**
 * Successful signature checks of whole messages, keyed by the signer key, the exact signature and a SHA-256 of the
 * signed bytes. The same stored record is checked by the session that receives it and again by the reader that
 * shows it; the answer is a pure function of these three, so the second check is a lookup. Failures are never
 * stored.
 */
const checkedSignatures = new BoundedResults<true>(8192, 8192 * 192)

/** `verifyBytes`, answered from `checkedSignatures` when the same bytes, signature and key passed before. */
export function verifyBytesOnce(
  bytes: Uint8Array,
  signature: Uint8Array,
  publicKey: Base64Url
): void {
  const entry =
    publicKey +
    '.' +
    Buffer.from(signature).toString('base64url') +
    '.' +
    createHash('sha256').update(bytes).digest('base64url')
  if (checkedSignatures.get(entry)) return
  verifyBytes(bytes, signature, publicKey)
  checkedSignatures.set(entry, true)
}
