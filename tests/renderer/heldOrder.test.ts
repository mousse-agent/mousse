/**
 * The sidebar's rows hold still while the pointer is over it: a row keeps its section and place, a gone row leaves,
 * and a new row comes at the end of its section, until the hold ends.
 */
import { describe, expect, it } from 'vitest'
import { holdSections, sectionIds } from '../../src/renderer/components/sidebar/heldOrder'

const row = (id: string, state = '') => ({ id, state })

describe('holdSections', () => {
  it('keeps the held order and sections, with each row as it is now', () => {
    const before = { feed: [row('a'), row('b'), row('c')], working: [row('w')] }
    const held = sectionIds(before)
    // Caught up after a wake: b finished and moved to the top, w stopped working, c is gone, d is new.
    const now = { feed: [row('b', 'done'), row('w', 'done'), row('a'), row('d')], working: [] }
    const shown = holdSections(now, held)
    expect(shown.feed.map((r) => r.id)).toEqual(['a', 'b', 'd'])
    expect(shown.feed[1]!.state).toBe('done')
    expect(shown.working.map((r) => r.id)).toEqual(['w'])
    expect(shown.working[0]!.state).toBe('done')
  })
})
