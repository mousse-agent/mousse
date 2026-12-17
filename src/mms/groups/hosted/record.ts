import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { encodeCbor, type CborValue } from './cbor'

/** The record tag Plus checks first (`plus-server/src/wire/hosted.rs`). */
export const HOST_RECORD_TAG = 'mousse-spaces-host-v1'
/** How long a signed request stays valid; Plus accepts up to 120 seconds ahead of its clock. */
export const HOST_RECORD_TTL_MS = 60_000

export type HostAction =
  | { action: 'create' | 'initialize'; name: string; display: string }
  | { action: 'open'; before?: number }

/** A new P-256 device key for one Group, as PKCS#8 DER (what the vault keeps). */
export function newDeviceKey(): Buffer {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return privateKey.export({ format: 'der', type: 'pkcs8' })
}

export function loadDeviceKey(pkcs8: Buffer): KeyObject {
  return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
}

/** The uncompressed SEC1 public key (65 bytes: 0x04, x, y). */
export function sec1PublicKey(key: KeyObject): Uint8Array {
  const jwk = createPublicKey(key).export({ format: 'jwk' })
  const x = Buffer.from(jwk.x!, 'base64url')
  const y = Buffer.from(jwk.y!, 'base64url')
  if (x.length !== 32 || y.length !== 32) throw new Error('Unexpected P-256 key size')
  return Uint8Array.from([4, ...x, ...y])
}

/** The canonical record bytes `{1: tag, 2: requestId, 3: deviceKey, 4: action, 5: expiresAtMs, 6?, 7?}`. */
export function hostRecord(requestId: Uint8Array, deviceKey: Uint8Array, intent: HostAction, expiresAtMs: number) {
  if (requestId.length !== 16 || deviceKey.length !== 65) throw new Error('Invalid record identity')
  const map = new Map<number, CborValue>([
    [1, HOST_RECORD_TAG],
    [2, requestId],
    [3, deviceKey],
    [4, intent.action],
    [5, expiresAtMs]
  ])
  if (intent.action === 'open') {
    if (intent.before !== undefined) map.set(6, intent.before)
  } else {
    map.set(6, intent.name)
    map.set(7, intent.display)
  }
  return encodeCbor(map)
}

/** The request body `{1: recordBytes, 2: signature}`: a 64-byte raw ECDSA P-256/SHA-256 signature of the record. */
export function signedHostRequest(
  key: KeyObject,
  requestId: Uint8Array,
  intent: HostAction,
  expiresAtMs: number
): Uint8Array {
  const record = hostRecord(requestId, sec1PublicKey(key), intent, expiresAtMs)
  const signature = sign('sha256', record, { key, dsaEncoding: 'ieee-p1363' })
  return encodeCbor(
    new Map<number, CborValue>([
      [1, record],
      [2, signature]
    ])
  )
}
