import { describe, expect, it } from 'vitest'
import { defaultPillPosition, pillLayoutKey, placeFrame, placePill } from '../src/main/pill/pillPlacement'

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

  const menu = { ...bead, layout: 'menu', width: 236, height: bead.height + 6 + 79 } as const

  it.each([
    ['below', defaultPillPosition(primary, bead.beadSize), { beadX: 180, beadY: 0 }],
    ['above', { x: 24, y: 720 }, { beadX: 0, beadY: 85 }]
  ] as const)('fits the bead, gap and menu exactly with the menu %s the bead', (menuSide, position, offset) => {
    const placed = placePill(position, menu, [primary])
    expect(placed.bounds).toEqual({
      x: position.x - offset.beadX,
      y: position.y - offset.beadY,
      width: menu.width,
      height: menu.height
    })
    expect(placed.content).toEqual({ ...offset, width: menu.width, height: menu.height, menuSide })
  })

  it('limits a tall menu to the space on its chosen side', () => {
    const workArea = { ...primary, height: 120 }
    const position = defaultPillPosition(workArea, bead.beadSize)
    const placed = placePill(position, menu, [workArea])
    expect(placed.bounds).toMatchObject({ y: position.y, height: 96 })
    expect(placed.content).toMatchObject({ beadY: 0, height: 96, menuSide: 'below' })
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

describe('pill placement at a fractional scale', () => {
  // The pill's sizes as the page asks for them: the bead, the hovered capsule (odd widths), More above and below the
  // bead, Quick chat's composer, a toast beside the bead.
  const sizes = [
    bead,
    { layout: 'composer', width: 207, height: 56, beadSize: 56 },
    { layout: 'composer', width: 241, height: 57, beadSize: 56 },
    { layout: 'menu', width: 217, height: 237, beadSize: 56 },
    { layout: 'composer', width: 361, height: 113, beadSize: 56 },
    { layout: 'toast', width: 361, height: 141, beadSize: 56 }
  ] as const

  it.each([
    [1.25, { x: 1045, y: 679 }],
    [1.5, { x: 1045, y: 679 }],
    [1.5, { x: 3, y: 701 }],
    [1.75, { x: 777, y: 31 }]
  ])('keeps the bead on the same device pixel through every size at %s', (scaleFactor, position) => {
    const area = { x: 0, y: 0, width: 1280, height: 720, scaleFactor }
    const beadPixels = new Set<string>()
    for (const size of sizes) {
      const { bounds, content } = placePill(position, size, [area])
      // Each window edge is a whole device pixel, so nothing is left for the window system to round.
      for (const edge of [bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height]) {
        expect(Number.isInteger(Math.round(edge * scaleFactor * 1e6) / 1e6)).toBe(true)
      }
      // The window holds what the page asked for, and the bead.
      expect(bounds.width).toBeGreaterThanOrEqual(size.width)
      expect(bounds.height).toBeGreaterThanOrEqual(Math.min(size.height, area.height))
      expect(content.beadX + size.beadSize).toBeLessThanOrEqual(bounds.width)
      beadPixels.add(`${(bounds.x + content.beadX) * scaleFactor},${(bounds.y + content.beadY) * scaleFactor}`)
    }
    expect([...beadPixels]).toHaveLength(1)
  })
})

describe('the pill\'s fixed frame', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040, scaleFactor: 1.5 }
  const reach = { x: 336, y: 440 }

  it('reaches as far on every side of the bead in the middle of the screen', () => {
    const { position, bounds, content } = placeFrame({ x: 900, y: 500 }, 56, reach, [area])
    expect(position).toEqual({ x: 900, y: 500 })
    expect(bounds).toEqual({ x: 900 - 336, y: 500 - 440, width: 56 + 672, height: 56 + 880 })
    expect(content).toEqual({ width: 728, height: 936, beadX: 336, beadY: 440 })
  })

  it('stays inside the work area at its edges, with the bead off its centre where the saved position put it', () => {
    for (const saved of [{ x: 1840, y: 24 }, { x: 4, y: 980 }, { x: 1864, y: 984 }]) {
      const { position, bounds, content } = placeFrame(saved, 56, reach, [area])
      expect(position).toEqual(saved)
      expect(bounds.x).toBeGreaterThanOrEqual(0)
      expect(bounds.y).toBeGreaterThanOrEqual(0)
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(1920)
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(1040)
      expect({ x: bounds.x + content.beadX, y: bounds.y + content.beadY }).toEqual(saved)
      expect(bounds.width).toBe(728)
    }
  })

  it('keeps its edges on whole device pixels at 150%', () => {
    const { bounds } = placeFrame({ x: 901, y: 499 }, 56, { x: 335, y: 441 }, [area])
    for (const edge of [bounds.x, bounds.y, bounds.width, bounds.height]) expect(Number.isInteger(edge * 1.5)).toBe(true)
  })

  it('fits a small screen', () => {
    const small = { x: 0, y: 0, width: 1366, height: 728 }
    const { bounds } = placeFrame({ x: 600, y: 300 }, 56, reach, [small])
    expect(bounds).toMatchObject({ y: 0, height: 728 })
  })
})
