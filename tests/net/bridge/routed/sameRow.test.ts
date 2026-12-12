import { describe, expect, it } from 'vitest'
import { sameRow } from '../../../../src/mms/bridge/routed/listRows'

// sameRow must say "same" exactly when the rows' JSON text is the same. Inputs, one row each:
// key order, an undefined or function value next to a missing key, null, nested objects and arrays,
// array holes and undefined items, numbers JSON writes alike (-0, NaN, Infinity), strings that look
// like numbers, objects against arrays, a date, a class instance, and a value with toJSON.
class Box { constructor(readonly value: number) {} }
/** `[<hole>, 1]`. */
function holey(): unknown[] {
  const list: unknown[] = new Array(2)
  list[1] = 1
  return list
}
const date = new Date('2026-12-13T00:00:00.000Z')
const rows: Array<[string, object, object]> = [
  ['identical', { id: 't1', name: 'a', order: 2 }, { id: 't1', name: 'a', order: 2 }],
  ['different value', { id: 't1', name: 'a' }, { id: 't1', name: 'b' }],
  ['same keys, other order', { id: 't1', name: 'a' }, { name: 'a', id: 't1' }],
  ['undefined value vs missing key', { id: 't1', pinnedAt: undefined }, { id: 't1' }],
  ['undefined value in the middle', { id: 't1', pinnedAt: undefined, name: 'a' }, { id: 't1', name: 'a' }],
  ['function value vs missing key', { id: 't1', run: () => 1 }, { id: 't1' }],
  ['null vs missing key', { id: 't1', pinnedAt: null }, { id: 't1' }],
  ['null vs undefined', { id: 't1', pinnedAt: null }, { id: 't1', pinnedAt: undefined }],
  ['extra key on the right', { id: 't1' }, { id: 't1', name: 'a' }],
  ['nested equal', { lineage: { parentThreadId: 'p', rootThreadId: 'r' } }, { lineage: { parentThreadId: 'p', rootThreadId: 'r' } }],
  ['nested different', { lineage: { parentThreadId: 'p' } }, { lineage: { parentThreadId: 'q' } }],
  ['nested reordered', { lineage: { a: 1, b: 2 } }, { lineage: { b: 2, a: 1 } }],
  ['arrays equal', { repositories: ['a', 'b'] }, { repositories: ['a', 'b'] }],
  ['arrays reordered', { repositories: ['a', 'b'] }, { repositories: ['b', 'a'] }],
  ['arrays of other length', { repositories: ['a'] }, { repositories: ['a', 'b'] }],
  ['undefined item vs null item', { list: [undefined, 1] }, { list: [null, 1] }],
  ['hole vs null item', { list: holey() }, { list: [null, 1] }],
  ['object vs array', { value: {} }, { value: [] }],
  ['index keys vs array', { value: { 0: 'a' } }, { value: ['a'] }],
  ['-0 vs 0', { order: -0 }, { order: 0 }],
  ['NaN vs null', { order: Number.NaN }, { order: null }],
  ['Infinity vs NaN', { order: Number.POSITIVE_INFINITY }, { order: Number.NaN }],
  ['string vs number', { order: '1' }, { order: 1 }],
  ['true vs 1', { flag: true }, { flag: 1 }],
  ['date vs its text', { at: date }, { at: date.toISOString() }],
  ['class instance vs plain object', { box: new Box(1) }, { box: { value: 1 } }],
  ['toJSON vs its result', { v: { toJSON: () => 'x' } }, { v: 'x' }],
  ['empty objects', {}, {}],
  ['null prototype', Object.assign(Object.create(null) as object, { id: 't1' }), { id: 't1' }]
]

describe('sameRow', () => {
  it.each(rows)('%s: same exactly when the JSON text is', (_name, a, b) => {
    const expected = JSON.stringify(a) === JSON.stringify(b)
    expect(sameRow(a, b)).toBe(expected)
    expect(sameRow(b, a)).toBe(expected)
  })
})
