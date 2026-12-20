import { expect, it } from 'vitest'
import { validateAppletAppearance } from '../src/shared/appletAppearance'
const appearance = {
  theme: 'dark',
  colorScheme: 'dark',
  fontFamily: "'Segoe UI', system-ui, sans-serif",
  fontSize: '14px',
  reducedMotion: false,
  tokens: { '--accent': '#ac86ce', '--bg-primary': '#1b1c23' }
}
it('keeps only visual whitelist values and excludes acrylic and private settings', () => {
  expect(
    validateAppletAppearance({
      ...appearance,
      apiKey: 'private',
      tokens: {
        ...appearance.tokens,
        '--glass-blur': 'blur(20px)',
        '--acrylic-intensity': '80',
        '--private-home': '/secret'
      }
    })
  ).toEqual(appearance)
})
it('rejects style markup and external resources at the appearance boundary', () => {
  for (const value of [
    'red;--new:blue',
    '</style><script>bad()</script>',
    'url(https://example.test/a)',
    'red\n'
  ]) {
    expect(() =>
      validateAppletAppearance({ ...appearance, tokens: { '--accent': value } })
    ).toThrow()
  }
  expect(() =>
    validateAppletAppearance({ ...appearance, fontFamily: 'system-ui; background:red' })
  ).toThrow()
})
