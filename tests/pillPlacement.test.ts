import { describe, expect, it } from 'vitest'
import { defaultPillPosition, pillLayoutKey, placePill } from '../src/main/pill/pillPlacement'

const primary = { x: 0, y: 24, width: 1000, height: 776 }
const secondary = { x: -800, y: -200, width: 800, height: 800 }
const bead = { layout: 'bead', width: 56, height: 56, beadSize: 56 } as const

describe('pill placement', () => {
  it('defaults to an inset from the top right of the usable screen', () => {
    expect(defaultPillPosition(primary, 56)).toEqual({ x: 920, y: 48 })
  })

  it.each([
    ['saved on a display with negative coordinates', { x: -600, y: -100 }, { x: -600, y: -100 }],
    ['display removed to the left', { x: -1400, y: 100 }, { x: -800, y: 100 }],
    ['behind the taskbar on the right', { x: 985, y: 790 }, { x: 944, y: 744 }]
  ])('keeps the whole bead visible when %s', (_label, saved, expected) => {
    expect(placePill(saved, bead, [primary, secondary]).bounds).toEqual({ ...expected, width: 56, height: 56 })
  })

  it.each([
    ['composer', { x: 930, y: 200 }, { x: 626, y: 168 }, { beadX: 304, beadY: 32 }],
    ['composer', { x: 20, y: 200 }, { x: 20, y: 168 }, { beadX: 0, beadY: 32 }],
    ['toast', { x: 500, y: 32 }, { x: 348, y: 32 }, { beadX: 152, beadY: 0 }],
    ['toast', { x: 500, y: 730 }, { x: 348, y: 666 }, { beadX: 152, beadY: 64 }],
    ['toast', { x: 930, y: 300 }, { x: 626, y: 268 }, { beadX: 304, beadY: 32 }]
  ] as const)('%s expands away from the edge and keeps the bead fixed', (layout, position, origin, offset) => {
    const size = { layout, width: 360, height: 120, beadSize: 56 }
    const placed = placePill(position, size, [primary])
    expect(placed.position).toEqual(position)
    expect(placed.bounds).toEqual({ ...origin, width: 360, height: 120 })
    expect(placed.content).toEqual({ ...offset, width: 360, height: 120 })
  })

  it('constrains oversized content to the work area without moving the bead', () => {
    const position = { x: 500, y: 32 }
    const placed = placePill(position, { ...bead, layout: 'toast', width: 1600, height: 900 }, [primary])
    expect(placed.bounds).toEqual(primary)
    expect(placed.position).toEqual(position)
  })

  it('keys a layout by display geometry and scale, independently of enumeration order', () => {
    const main = { bounds: primary, scaleFactor: 1 }
    const other = { bounds: secondary, scaleFactor: 2 }
    expect(pillLayoutKey([main, other])).toBe(pillLayoutKey([other, main]))
    expect(pillLayoutKey([main, other])).not.toBe(pillLayoutKey([main]))
    expect(pillLayoutKey([main, other])).not.toBe(pillLayoutKey([main, { ...other, scaleFactor: 1 }]))
  })
})
