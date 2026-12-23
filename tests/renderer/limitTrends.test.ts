import { describe, expect, it } from 'vitest'
import { trendValues } from '../../src/renderer/lib/limitTrends'

/** A limit's readings as one value per step of the chart. */
describe('limit trend steps', () => {
  const starts = [0, 10, 20, 30]
  // A reading before the range, two in the second step (the second lower), a reset in the third.
  const points: Array<[number, number]> = [[-5, 40], [12, 60], [15, 20], [25, 0]]

  it('with a max age, an account that stopped reporting drops out instead of holding its last value', () => {
    const points: Array<[number, number]> = [[0, 10]]
    expect(trendValues({ id: 'seven_day', points }, [0, 10, 20, 30], 35, 25)).toEqual([10, 10, null, null])
    expect(trendValues({ id: 'seven_day', points }, [0, 10, 20, 30], 35)).toEqual([10, 10, 10, 10])
  })
})
