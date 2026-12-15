import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAIN_AREA_WIDTH,
  MIN_CONVERSATION_WIDTH,
  conversationMinWidth,
  mainAreaStyle,
  mainAreaWidthAtPointer,
  mainAreaWidthBounds
} from '../../src/renderer/lib/panelSplit'

// The conversation and panel area share x = 310…1290.
const row = { right: 1290, width: 980 }

describe('dragging the divider between the conversation and the panel area', () => {
  it('follows the pointer freely between the conversation bounds', () => {
    expect(mainAreaWidthAtPointer(700, row)).toBe(590)
    expect(mainAreaWidthAtPointer(1000, row)).toBe(290)
  })

  it('stops where the conversation reaches its 280px minimum', () => {
    expect(mainAreaWidthAtPointer(-500, row)).toBe(row.width - MIN_CONVERSATION_WIDTH)
  })

  it.each([
    { right: 1290, width: 980 },
    { right: 2560, width: 2512 }
  ])('can drag to 160px regardless of the available width ($width)', (row) => {
    expect(mainAreaWidthAtPointer(row.right - 180, row)).toBe(180)
    expect(mainAreaWidthAtPointer(row.right - 20, row)).toBe(160)
  })

  it.each([
    { width: 380, available: 100 },
    { width: 200, available: 0 }
  ])('reserves room for the conversation in a tight row ($width)', ({ width, available }) => {
    expect(mainAreaWidthBounds({ width })).toEqual({ min: available, max: available })
  })
})

describe('the conversation is never narrower than the threads sidebar', () => {
  it.each([
    { case: 'a sidebar narrower than the floor keeps the floor', sidebar: 200, window: 1600, floor: MIN_CONVERSATION_WIDTH, min: 280 },
    { case: 'a wider sidebar sets the minimum', sidebar: 420, window: 1600, floor: MIN_CONVERSATION_WIDTH, min: 420 },
    { case: 'a sidebar saved in a wider window is capped at 40% of this one', sidebar: 480, window: 900, floor: MIN_CONVERSATION_WIDTH, min: 360 },
    { case: 'the cap never goes below the floor', sidebar: 480, window: 600, floor: MIN_CONVERSATION_WIDTH, min: 280 },
    { case: "a bot chat's own floor", sidebar: 200, window: 1600, floor: 240, min: 240 },
    { case: 'a bot chat beside a wider sidebar', sidebar: 360, window: 1600, floor: 240, min: 360 },
    { case: 'an unknown window width uses the sidebar as it is', sidebar: 400, window: 0, floor: MIN_CONVERSATION_WIDTH, min: 400 },
    { case: 'an unusable sidebar width keeps the floor', sidebar: Number.NaN, window: 1600, floor: MIN_CONVERSATION_WIDTH, min: 280 }
  ])('$case', ({ sidebar, window, floor, min }) => {
    expect(conversationMinWidth(sidebar, window, floor)).toBe(min)
  })

  it('stops the divider where the conversation reaches the sidebar width', () => {
    const conversationMin = conversationMinWidth(420, 1600)
    expect(mainAreaWidthAtPointer(-500, row, conversationMin)).toBe(row.width - 420)
    // Away from that edge the divider still follows the pointer.
    expect(mainAreaWidthAtPointer(1000, row, conversationMin)).toBe(290)
  })

  it('leaves the panel area room for the conversation in a tight row', () => {
    expect(mainAreaWidthBounds({ width: 500 }, 420)).toEqual({ min: 80, max: 80 })
  })
})

describe('the panel area style', () => {
  it('uses the default width when nothing is saved', () => {
    expect(mainAreaStyle(null, 0).width).toBe(`${DEFAULT_MAIN_AREA_WIDTH}px`)
  })

  it('keeps the saved width for flex to fit to the window', () => {
    expect(mainAreaStyle(1100, 263).width).toBe('1100px')
  })
})
