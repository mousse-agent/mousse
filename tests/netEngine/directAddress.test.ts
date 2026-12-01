/**
 * A typed Pair with IP address is read exactly as the helper reads it before dialling (wire 10.9, "Before dialing"):
 * every case the helper's own vectors accept or refuse as `bad_address` reads the same here, so the app never sends an
 * address the helper refuses, nor refuses one it takes. The cases are copied from mousse-net at the pinned engine
 * commit by scripts/net-direct-address-vectors.mjs.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseDirectAddress } from '../../src/shared/netEngine/local'

const root = join(import.meta.dirname, '..', '..')
const vectors = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'direct-address.json'), 'utf8')) as {
  engineCommit: string
  cases: Array<{ address: string; ok: boolean; from: string }>
}

describe('a typed Pair with IP address, as the helper reads it', () => {
  it('uses the cases of the pinned engine', () => {
    const pinned = readFileSync(join(root, 'native', 'net-helper', 'ENGINE_COMMIT'), 'utf8').trim()
    expect(vectors.engineCommit, 'run scripts/net-direct-address-vectors.mjs on a mousse-net checkout at the pin').toBe(pinned)
    expect(vectors.cases.filter((item) => item.ok).length).toBeGreaterThan(5)
    expect(vectors.cases.filter((item) => !item.ok).length).toBeGreaterThan(20)
  })

  it.each(vectors.cases.map((item) => [item.address, item.ok, item.from] as const))('%j: accepted %s (%s)', (address, ok) => {
    expect(!!parseDirectAddress(address)).toBe(ok)
  })

  // Spellings the vectors leave out: spaces only are dropped, a zone id unescaped, the longest name and one byte more.
  const label = (letter: string, length: number) => letter.repeat(length)
  it.each([
    [' office-pc:47100 ', { host: 'office-pc', port: 47100, name: true }],
    ['Office-PC:47100', { host: 'office-pc', port: 47100, name: true }],
    ['\toffice-pc:47100', undefined],
    ['office-pc:47100\t', undefined],
    ['[fe80::1%eth0]:47100', undefined],
    ['[fd00:::5]:47100', undefined],
    ['office_pc:47100', undefined],
    ['office.123:47100', undefined],
    [`${label('a', 64)}:47100`, undefined],
    [`${label('a', 63)}:47100`, { host: label('a', 63), port: 47100, name: true }],
    [
      `${[label('a', 63), label('b', 63), label('c', 63), label('d', 61)].join('.')}:47100`,
      { host: [label('a', 63), label('b', 63), label('c', 63), label('d', 61)].join('.'), port: 47100, name: true }
    ],
    [`${[label('a', 63), label('b', 63), label('c', 63), label('d', 62)].join('.')}:47100`, undefined],
    ['[fd00::5]:47100', { host: 'fd00::5', port: 47100, name: false }]
  ])('%j reads as %j', (address, read) => {
    expect(parseDirectAddress(address)).toEqual(read)
  })
})
