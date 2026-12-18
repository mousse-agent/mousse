import { describe, expect, it } from 'vitest'
import { renderMath } from '../src/renderer/markdown/math/math-katex'

describe('math typesetting', () => {
  it('never produces a link, whether or not the command is accepted', () => {
    for (const tex of ['\\href{javascript:alert(1)}{x}', '\\url{https://example.com}', '\\includegraphics{x.png}']) {
      const html = renderMath(tex, false)
      expect(html === null || !/<a[\s>]|href=|<img/.test(html), tex).toBe(true)
    }
  })
})
