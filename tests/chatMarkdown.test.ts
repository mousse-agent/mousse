import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../src/renderer/chat/components/agent-elements/markdown'

function render(content: string): string {
  return renderToStaticMarkup(createElement(Markdown, { content }))
}

describe('chat Markdown list rendering', () => {
  it('keeps ordinary https links external and non-opener', () => {
    const markup = render('[Documentation](https://example.com)')
    expect(markup).toContain('href="https://example.com')
    expect(markup).toContain('rel="noopener noreferrer"')
  })
})

describe('chat Markdown text in angle brackets', () => {
  const botImages = { Image: () => null }
  const renderers: Array<[string, (content: string) => string]> = [
    ['a thread', render],
    ['a bot chat', (content) => renderToStaticMarkup(createElement(Markdown, { content, images: botImages }))],
  ]

  it.each(renderers)('still draws kept HTML and keeps code as written in %s', (_, draw) => {
    expect(draw('press <kbd>Enter</kbd>')).toContain('<kbd>Enter</kbd>')
    expect(draw('<script>alert(1)</script>')).not.toContain('<script>')
    expect(draw('run `git <command>` now')).toContain('git &lt;command&gt;')
    expect(draw('```\n<command> <stuff>\n```\n')).toContain('&lt;command&gt;')
    expect(draw('see <https://example.com>')).toContain('href="https://example.com/"')
    expect(draw('<details open><summary>More</summary>Body</details>')).toContain('<details open="">')
    expect(draw('kept <!-- a note --> out')).not.toContain('a note')
  })
})
