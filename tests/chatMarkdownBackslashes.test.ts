import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { keepLiteralBackslashes, Markdown } from '../src/renderer/chat/components/agent-elements/markdown'

function render(content: string, streaming = false): string {
  return renderToStaticMarkup(createElement(Markdown, { content, streaming }))
}

function decode(html: string): string {
  return html
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** The text of every element with `className`, in order. */
function texts(markup: string, tag: string, className?: string): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*${className ? `class="[^"]*${className}[^"]*"` : ''}[^>]*>([\\s\\S]*?)</${tag}>`, 'g')
  return [...markup.matchAll(re)].map((m) => decode(m[1]!.replace(/<[^>]+>/g, '')))
}

function plain(markup: string): string {
  return decode(markup.replace(/<[^>]+>/g, ''))
}

const INLINE = [
  'C:\\Users\\me\\file.txt',
  '\\d+\\.\\w*',
  '/^a\\/b$/',
  '\\\\',
  '\\n',
  '\\t',
  '\\"',
  '"a \\"b\\" c"',
  "'it\\'s'",
  '\\frac{a}{b}',
  'C:\\dir\\',
]

describe('chat Markdown keeps backslashes and slashes as written', () => {
  it('in inline code', () => {
    const markup = render(`Inline: ${INLINE.map((code) => `\`${code}\``).join(', ')}.`)
    expect(texts(markup, 'code', 'an-md-code')).toEqual(INLINE)
  })

  it('keeps drive and network paths, a double backslash and a regex with one dollar', () => {
    const shown = plain(render([
      'Paths: C:\\me\\.t3\\shot.png and C:\\work\\_drafts\\*.md and \\\\server\\share and a\\/b.',
      '',
      'Use \\d+ and /^a\\/b$/ to match. She said \\"hi\\" and a double backslash \\\\ here.',
    ].join('\n')))
    expect(shown).toContain('Paths: C:\\me\\.t3\\shot.png and C:\\work\\_drafts\\*.md and \\\\server\\share and a\\/b.')
    expect(shown).toContain('Use \\d+ and /^a\\/b$/ to match. She said \\"hi\\" and a double backslash \\\\ here.')
  })
})

describe('keepLiteralBackslashes', () => {
  it('escapes a backslash before a character Markdown gives no meaning, and any escape in a path', () => {
    expect(keepLiteralBackslashes('a\\/b \\"q\\" it\\\'s \\* \\_ x\\\\y C:\\x')).toBe('a\\\\/b \\\\"q\\\\" it\\\\\'s \\* \\_ x\\\\\\\\y C:\\x')
    expect(keepLiteralBackslashes('C:\\me\\.t3 and \\\\host\\_x and not\\_a path')).toBe('C:\\me\\\\.t3 and \\\\\\\\host\\\\_x and not\\_a path')
  })
})
