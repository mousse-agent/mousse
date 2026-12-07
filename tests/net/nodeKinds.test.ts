/**
 * What the authority says each device is (`net.nodeKinds`) is read whole or not at all: another computer keeps it and
 * decides from it which devices are phones, so a malformed answer is never half believed.
 */
import { expect, it } from 'vitest'
import { newId } from '../../src/shared/net'
import { NODE_KINDS_MAX, parseNodeKinds } from '../../src/mms/net/nodeKinds'

const phone = newId('node')
const laptop = newId('node')

it('reads an answer with each device once, the last statement of a device winning', () => {
  expect(parseNodeKinds({ v: 1, kinds: [] })).toEqual([])
  expect(parseNodeKinds({ v: 1, kinds: [{ node: phone, kind: 'computer' }, { node: laptop, kind: 'computer' }, { node: phone, kind: 'phone' }] })).toEqual([
    { node: phone, kind: 'phone' },
    { node: laptop, kind: 'computer' }
  ])
})

it('reads nothing from an answer with anything off in it', () => {
  for (const [name, value] of [
    ['nothing', undefined],
    ['a list', []],
    ['another version', { v: 2, kinds: [] }],
    ['no kinds', { v: 1 }],
    ['a kind this build does not know', { v: 1, kinds: [{ node: phone, kind: 'phone' }, { node: laptop, kind: 'tablet' }] }],
    ['a device id that is not one', { v: 1, kinds: [{ node: 'usr_someone', kind: 'phone' }] }],
    ['a row that is not an object', { v: 1, kinds: [phone] }],
    ['more devices than an account holds', { v: 1, kinds: Array.from({ length: NODE_KINDS_MAX + 1 }, () => ({ node: newId('node'), kind: 'phone' })) }]
  ] as const)
    expect(parseNodeKinds(value), name).toBeUndefined()
})
