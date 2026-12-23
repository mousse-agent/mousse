import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAppletAppearance } from '../src/renderer/components/applets/appearance'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.unstubAllGlobals()
})
function environment() {
  const root = { dataset: { theme: 'dark' } }
  const body = {}
  const values: Record<string, string> = {
    '--surface-base': '#111122',
    '--surface-strong': '#222233',
    '--surface-soft': '#333344',
    '--bg-primary': 'rgba(1,2,3,.3)',
    '--bg-secondary': 'var(--glass-bg-strong)',
    '--bg-tertiary': 'rgba(4,5,6,.3)',
    '--accent': 'var(--accent-hover)',
    '--accent-hover': '#aa88cc',
    '--glass-bg': 'rgba(1,2,3,.3)',
    '--text-primary': '#eeeeee'
  }
  const queries = new Map<
    string,
    {
      matches: boolean
      addEventListener: ReturnType<typeof vi.fn>
      removeEventListener: ReturnType<typeof vi.fn>
    }
  >()
  const frames: Array<() => void> = []
  let mutation: () => void = () => {}
  const disconnect = vi.fn()
  vi.stubGlobal('document', { documentElement: root, body })
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (name: string) => values[name] ?? '',
    fontFamily: '"Mousse Font", sans-serif',
    fontSize: '15px'
  }))
  vi.stubGlobal('matchMedia', (query: string) => {
    let value = queries.get(query)
    if (!value) {
      value = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }
      queries.set(query, value)
    }
    return value
  })
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(callback: () => void) {
        mutation = callback
      }
      observe = vi.fn()
      disconnect = disconnect
    }
  )
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  return { root, values, queries, frames, change: () => mutation(), disconnect }
}
describe('applet renderer appearance', () => {
  it('takes a theme value written across lines on one line, and leaves out a value the applet would refuse', () => {
    const env = environment()
    env.values['--surface-base-rgb'] = '0,\n    0,\n    0'
    env.values['--accent'] = 'url(https://example.com/x.png)'
    const appearance = readAppletAppearance()
    expect(appearance.tokens['--surface-base-rgb']).toBe('0, 0, 0')
    expect(appearance.tokens).not.toHaveProperty('--accent')
    expect(appearance.tokens['--text-primary']).toBe('#eeeeee')
  })
})
