// The records that Spaces and Plus sign and send: how they are read, written and signed.
import { createPublicKey, sign, verify } from 'node:crypto'

/** The part of CBOR a signed record uses: whole numbers, bytes, text, lists and maps with number keys. */
export function decodeCbor(bytes) {
  let at = 0
  const take = (length) => {
    if (at + length > bytes.length) throw new Error('a record ends too soon')
    return bytes.subarray(at, (at += length))
  }
  const value = () => {
    const [first] = take(1)
    const kind = first >> 5
    const small = first & 31
    if (small > 27) throw new Error('a record has an unknown length')
    const n = small < 24 ? small : Number(BigInt('0x' + Buffer.from(take(2 ** (small - 24))).toString('hex')))
    if (kind === 0) return n
    if (kind === 2) return Buffer.from(take(n))
    if (kind === 3) return new TextDecoder('utf-8', { fatal: true }).decode(take(n))
    if (kind === 4) return Array.from({ length: n }, value)
    if (kind === 5) return new Map(Array.from({ length: n }, () => [value(), value()]))
    throw new Error('a record has an unknown value')
  }
  const result = value()
  if (at !== bytes.length) throw new Error('a record has more after its end')
  return result
}

/** Writes the same part, in the one form their readers take: shortest lengths, a map's keys in rising order. */
export function encodeCbor(value) {
  const head = (kind, n) => {
    if (n < 24) return Buffer.from([(kind << 5) | n])
    const size = n < 2 ** 8 ? 0 : n < 2 ** 16 ? 1 : n < 2 ** 32 ? 2 : 3
    return Buffer.concat([Buffer.from([(kind << 5) | (24 + size)]), Buffer.from(n.toString(16).padStart(2 ** (size + 1), '0'), 'hex')])
  }
  if (Number.isSafeInteger(value) && value >= 0) return head(0, value)
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value])
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)])
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)])
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].sort(([a], [b]) => a - b).flat().map(encodeCbor)])
  throw new TypeError('not a value a record can hold')
}

const P256 = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex')
/** Whether the P-256 key with these 65 public bytes signed exactly `record`. */
export function signedBy(publicKey, record, signature) {
  const key = createPublicKey({ key: Buffer.concat([P256, publicKey]), format: 'der', type: 'spki' })
  return verify('sha256', record, { key, dsaEncoding: 'ieee-p1363' }, signature)
}

/** A record with its signature, `{1: record, 2: signature}`. */
export function signRecord(fields, privateKey) {
  const record = encodeCbor(fields)
  return encodeCbor(new Map([[1, record], [2, sign('sha256', record, { key: privateKey, dsaEncoding: 'ieee-p1363' })]]))
}
