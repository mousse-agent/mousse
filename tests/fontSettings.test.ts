import { describe, expect, it } from 'vitest'
import { isSafeFontFamily, normalizeFontChoice, parseGoogleFontCss } from '../src/shared/fontSettings'
import { normalizeAppearance } from '../src/shared/settings'

describe('font settings', () => {
  it('keeps valid choices and resets unreadable ones to the default', () => {
    expect(normalizeAppearance({ codeFont: { source: 'google', family: 'JetBrains Mono' } }).codeFont)
      .toEqual({ source: 'google', family: 'JetBrains Mono' })
    expect(normalizeFontChoice({ source: 'installed', family: '  Menlo ' })).toEqual({ source: 'installed', family: 'Menlo' })
    expect(normalizeFontChoice({ source: 'system', family: 'ignored' })).toEqual({ source: 'system' })
    for (const raw of [
      null,
      'Inter',
      [],
      { source: 'google' },
      { source: 'google', family: '' },
      { source: 'installed', family: 'Evil"; } body { color: red' },
      { source: 'installed', family: 'a'.repeat(101) },
      { source: 'remote', family: 'Inter' }
    ]) {
      expect(normalizeFontChoice(raw)).toEqual({ source: 'default' })
    }
  })

  it('accepts family names in any script and refuses CSS or URL syntax', () => {
    expect(isSafeFontFamily('Hiragino Kaku Gothic ProN')).toBe(true)
    expect(isSafeFontFamily('ヒラギノ角ゴシック')).toBe(true)
    expect(isSafeFontFamily('M PLUS 1p')).toBe(true)
    for (const bad of ["Bad'Name", 'Bad"Name', 'a;b', 'a{b}', 'a\\b', 'a<b', 'a/b', ' padded', '']) {
      expect(isSafeFontFamily(bad)).toBe(false)
    }
  })

  it('reads font files from a Google Fonts stylesheet and drops other hosts', () => {
    const css = `
/* cyrillic */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/inter/v20/cyr.woff2) format('woff2');
  unicode-range: U+0301, U+0400-045F, U+0490-0491;
}
/* latin */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 500;
  src: url('https://fonts.gstatic.com/s/inter/v20/latin.woff2') format('woff2');
  unicode-range: U+0000-00FF, U+0131;
}
@font-face {
  font-family: 'Inter';
  font-style: italic;
  font-weight: 100 900;
  src: url(https://fonts.gstatic.com/s/inter/v20/italic.woff2) format('woff2');
}
@font-face { font-family: 'X'; font-weight: 400; src: url(http://fonts.gstatic.com/s/x.woff2); }
@font-face { font-family: 'X'; font-weight: 400; src: url(https://evil.example/s/x.woff2); }
@font-face { font-family: 'X'; font-weight: 400; src: url(https://fonts.gstatic.com/s/y.woff2); unicode-range: U+0000; } body { }
`
    expect(parseGoogleFontCss(css)).toEqual([
      { weight: 400, style: 'normal', unicodeRange: 'U+0301, U+0400-045F, U+0490-0491', url: 'https://fonts.gstatic.com/s/inter/v20/cyr.woff2' },
      { weight: 500, style: 'normal', unicodeRange: 'U+0000-00FF, U+0131', url: 'https://fonts.gstatic.com/s/inter/v20/latin.woff2' },
      { weight: 100, style: 'italic', url: 'https://fonts.gstatic.com/s/inter/v20/italic.woff2' },
      { weight: 400, style: 'normal', unicodeRange: 'U+0000', url: 'https://fonts.gstatic.com/s/y.woff2' }
    ])
  })
})
