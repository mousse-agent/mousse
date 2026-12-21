/**
 * The small canonical CBOR subset the Plus Spaces API speaks (`docs/spaces-api.md` in mousse-plus): booleans,
 * unsigned integers, byte and text strings, arrays and maps with unsigned keys in ascending order. Lengths are always
 * the shortest form. Anything else (floats, tags, indefinite lengths, negative numbers) is refused when decoding.
 */
export type CborValue = boolean | number | bigint | string | Uint8Array | CborValue[] | CborMap
export type CborMap = Map<number, CborValue>

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

function head(major: number, length: number | bigint, out: number[]) {
  const n = BigInt(length)
  if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError('CBOR length out of range')
  const m = major << 5
  if (n < 24n) out.push(m | Number(n))
  else if (n <= 0xffn) out.push(m | 24, Number(n))
  else if (n <= 0xffffn) out.push(m | 25, Number(n >> 8n), Number(n & 0xffn))
  else if (n <= 0xffffffffn) {
    out.push(m | 26)
    for (let s = 24n; s >= 0n; s -= 8n) out.push(Number((n >> s) & 0xffn))
  } else {
    out.push(m | 27)
    for (let s = 56n; s >= 0n; s -= 8n) out.push(Number((n >> s) & 0xffn))
  }
}

function write(value: CborValue, out: number[]) {
  if (typeof value === 'boolean') {
    out.push(value ? 0xf5 : 0xf4)
  } else if (typeof value === 'number' || typeof value === 'bigint') {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new RangeError('Not an integer')
    head(0, value, out)
  } else if (typeof value === 'string') {
    const bytes = textEncoder.encode(value)
    head(3, bytes.length, out)
    for (const b of bytes) out.push(b)
  } else if (value instanceof Uint8Array) {
    head(2, value.length, out)
    for (const b of value) out.push(b)
  } else if (Array.isArray(value)) {
    head(4, value.length, out)
    for (const item of value) write(item, out)
  } else {
    // Unsigned keys: ascending numeric order is also bytewise order of their encodings.
    const keys = [...value.keys()].sort((a, b) => a - b)
    head(5, keys.length, out)
    for (const key of keys) {
      write(key, out)
      write(value.get(key)!, out)
    }
  }
}

export function encodeCbor(value: CborValue): Uint8Array {
  const out: number[] = []
  write(value, out)
  return Uint8Array.from(out)
}

class Reader {
  offset = 0
  constructor(readonly bytes: Uint8Array) {}
  byte() {
    if (this.offset >= this.bytes.length) throw new RangeError('CBOR truncated')
    return this.bytes[this.offset++]!
  }
  length(info: number): bigint {
    if (info < 24) return BigInt(info)
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0
    if (!size) throw new RangeError('CBOR length form not supported')
    let n = 0n
    for (let i = 0; i < size; i++) n = (n << 8n) | BigInt(this.byte())
    // Canonical: the shortest form only.
    const min = size === 1 ? 24n : size === 2 ? 0x100n : size === 4 ? 0x10000n : 0x100000000n
    if (n < min) throw new RangeError('CBOR length not canonical')
    return n
  }
  take(n: bigint) {
    if (n > BigInt(this.bytes.length - this.offset)) throw new RangeError('CBOR truncated')
    const slice = this.bytes.slice(this.offset, this.offset + Number(n))
    this.offset += Number(n)
    return slice
  }
  value(depth = 0): CborValue {
    if (depth > 16) throw new RangeError('CBOR too deep')
    const first = this.byte()
    const major = first >> 5
    const info = first & 31
    if (major === 7) {
      if (info === 20) return false
      if (info === 21) return true
      throw new RangeError('CBOR type not supported')
    }
    const n = this.length(info)
    switch (major) {
      case 0:
        return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n
      case 2:
        return this.take(n)
      case 3:
        return textDecoder.decode(this.take(n))
      case 4: {
        const items: CborValue[] = []
        for (let i = 0n; i < n; i++) items.push(this.value(depth + 1))
        return items
      }
      case 5: {
        const map: CborMap = new Map()
        let last = -1
        for (let i = 0n; i < n; i++) {
          const key = this.value(depth + 1)
          if (typeof key !== 'number' || key <= last) throw new RangeError('CBOR map keys not canonical')
          last = key
          map.set(key, this.value(depth + 1))
        }
        return map
      }
      default:
        throw new RangeError('CBOR type not supported')
    }
  }
}

export function decodeCbor(bytes: Uint8Array): CborValue {
  const reader = new Reader(bytes)
  const value = reader.value()
  if (reader.offset !== bytes.length) throw new RangeError('CBOR trailing bytes')
  return value
}
