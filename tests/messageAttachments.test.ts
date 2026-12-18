import { describe, expect, it } from 'vitest'
import { parseUserMessageContent } from '../src/renderer/utils/messageAttachments'

describe('formatBrowserElementBlock / parseUserMessageContent', () => {
  it('still parses legacy blocks without a closing marker', () => {
    const legacy = [
      '[Selected browser element]',
      'URL: http://localhost:5173/',
      'Selector: .hero h1',
      'Element: <h1>',
      'Text: Welcome'
    ].join('\n')

    const parsed = parseUserMessageContent(`Look here\n\n${legacy}`)
    expect(parsed.text).toBe('Look here')
    expect(parsed.browserElements).toEqual([
      {
        url: 'http://localhost:5173/',
        selector: '.hero h1',
        tagName: 'h1',
        text: 'Welcome'
      }
    ])
  })
})
