import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId, ID_ALPHABET } from '../../src/shared/net/ids'
import {
  botRefLink,
  formatRef,
  isComputerId,
  parseBotRefLink,
  parseRef,
  parseThreadRefLink,
  threadRefLink,
  type ComputerId,
  type Ref
} from '../../src/shared/ref'

const vectors = JSON.parse(readFileSync(join(__dirname, '../../test-vectors/refs.json'), 'utf8')) as {
  valid: Array<{ ref: string; computer: string; id: string }>
  invalid: Array<{ ref: string; why: string }>
}

/** A computer id built the way the app will build one: `cmp_` and a `newId` body. */
function computerId(): ComputerId {
  return `cmp_${newId('node').slice(4)}` as ComputerId
}

describe('shared test vectors', () => {
  it.each(vectors.valid)('reads $ref into its parts and writes it back', (vector) => {
    const ref = parseRef(vector.ref)
    expect(ref).toEqual({ computer: vector.computer, id: vector.id })
    expect(formatRef(ref!)).toBe(vector.ref)
  })

  it.each(vectors.invalid)('refuses $why', (vector) => {
    expect(parseRef(vector.ref)).toBeUndefined()
  })
})

describe('parseRef and formatRef', () => {
  it('round-trips ids of every shape the app makes', () => {
    for (const id of ['2b1f0e9c-7d3a-4f5e-9b8c-6a7d5e4f3c2b', 'native-0a1b2c3d4e5f-toolu_01XyZ', newId('bot'), 'p1']) {
      const ref: Ref = { computer: computerId(), id }
      expect(parseRef(formatRef(ref))).toEqual(ref)
    }
  })

  it('refuses a bare id, a pairing id and anything that is not a string', () => {
    const id = newId('bot')
    expect(parseRef(id)).toBeUndefined()
    expect(parseRef(`${newId('node')}:${id}`)).toBeUndefined()
    for (const value of [undefined, null, 42, {}, ['cmp_x:y']]) expect(parseRef(value)).toBeUndefined()
  })

  it('refuses every character outside the id alphabet in the computer part', () => {
    const body = 'a'.repeat(25)
    for (let code = 33; code < 127; code++) {
      const char = String.fromCharCode(code)
      const expected = ID_ALPHABET.includes(char)
      expect(isComputerId(`cmp_${body}${char}`)).toBe(expected)
    }
  })

  it('refuses to write a ref that would not read back', () => {
    expect(() => formatRef({ computer: 'nod_0123456789abcdefghjkmnpqrs' as ComputerId, id: 'x' })).toThrow()
    expect(() => formatRef({ computer: computerId(), id: 'a:b' })).toThrow()
    expect(() => formatRef({ computer: computerId(), id: '' })).toThrow()
  })

  it('refuses input far over the limit without scanning it', () => {
    expect(parseRef(`${computerId()}:${'x'.repeat(100_000)}`)).toBeUndefined()
  })
})

describe('link forms', () => {
  const ref: Ref = { computer: computerId(), id: 'native-0a1b2c3d4e5f-toolu_01XyZ' }

  it('writes and reads thread and bot links', () => {
    expect(threadRefLink(ref)).toBe(`mousse://thread/${ref.computer}:${ref.id}`)
    expect(botRefLink(ref)).toBe(`mousse://bot/${ref.computer}:${ref.id}`)
    expect(parseThreadRefLink(threadRefLink(ref))).toEqual(ref)
    expect(parseBotRefLink(botRefLink(ref))).toEqual(ref)
    expect(parseThreadRefLink(`MOUSSE://THREAD/${ref.computer}:${ref.id}/`)).toEqual(ref)
  })

  it('does not read one kind of link as the other, or a link without a ref', () => {
    expect(parseThreadRefLink(botRefLink(ref))).toBeUndefined()
    expect(parseBotRefLink(threadRefLink(ref))).toBeUndefined()
    expect(parseThreadRefLink(`mousse://thread/${ref.id}`)).toBeUndefined()
    expect(parseBotRefLink(`mousse://bot/nod_0123456789abcdefghjkmnpqrs:${ref.id}`)).toBeUndefined()
    expect(parseThreadRefLink(`mousse://thread/${ref.computer}:${ref.id}//`)).toBeUndefined()
  })
})
