import { expect, it } from 'vitest'
import { freeBusy } from '../../../../src/mms/groups/abilities/calendar'

const window = { start: 0, end: 10 }

it('returns only availability, hiding details and even boundaries of adjacent meetings', () => {
  const events = [
    { start: 8, end: 20, location: 'clinic' },
    { start: 2, end: 4, title: 'private' },
    { start: -1, end: 2, id: 'secret' },
    { start: 1, end: 3 },
    { start: 10, end: 15 }
  ]
  expect(freeBusy(window, events)).toEqual([
    { start: 0, end: 4, state: 'busy' },
    { start: 4, end: 8, state: 'free' },
    { start: 8, end: 10, state: 'busy' }
  ])
})

it('accepts a fortnight but never reports free on corrupt or incomplete times', () => {
  const end = 14 * 86_400_000
  expect(freeBusy({ start: 0, end }, [])).toEqual([{ start: 0, end, state: 'free' }])
  expect(() => freeBusy({ start: 0, end: end + 1 }, [])).toThrow()
  for (const time of [NaN, Infinity, 0, -1, 0.1]) {
    expect(() => freeBusy(window, [{ start: 0, end: time }])).toThrow()
  }
})
