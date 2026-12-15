import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PlusStatus } from '../../src/shared/net/local'
import { nextProfileColor, paletteColorFor, PROFILE_PALETTE, PROFILE_SWATCHES, profileColor } from '../../src/renderer/lib/profilePalette'

const signedIn: PlusStatus = { configured: true, connected: true, accountId: 'acct_ada', email: 'ada@example.com' }

describe('profile palette', () => {
  it('is eight distinct named colours', () => {
    expect(PROFILE_PALETTE).toHaveLength(8)
    expect(new Set(PROFILE_PALETTE).size).toBe(8)
    expect(new Set(PROFILE_SWATCHES.map((swatch) => swatch.name)).size).toBe(8)
    for (const color of PROFILE_PALETTE) expect(color).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('gives a string the same palette colour every time', () => {
    for (const seed of ['ada@example.com', 'acct_ada', '', 'Studio']) {
      expect(PROFILE_PALETTE).toContain(paletteColorFor(seed))
      expect(paletteColorFor(seed)).toBe(paletteColorFor(seed))
    }
    const used = new Set(Array.from({ length: 40 }, (_, index) => paletteColorFor(`person${index}@example.com`)))
    expect(used.size).toBeGreaterThan(4)
  })

  it('uses a profile colour as stored and falls back to a palette colour from its id', () => {
    expect(profileColor({ id: 'prf_a', color: '#604880' })).toBe('#604880')
    expect(profileColor({ id: 'prf_a' })).toBe(paletteColorFor('prf_a'))
    expect(profileColor({ id: 'prf_a', color: '' })).toBe(paletteColorFor('prf_a'))
  })

  it('suggests the first colour no profile uses, ignoring case', () => {
    expect(nextProfileColor([])).toBe('#4d6088')
    expect(nextProfileColor([{ color: '#4D6088' }, { color: undefined }, { color: '#604880' }])).toBe('#2f7a6a')
    const all = PROFILE_PALETTE.map((color) => ({ color }))
    expect(PROFILE_PALETTE).toContain(nextProfileColor(all))
  })
})

