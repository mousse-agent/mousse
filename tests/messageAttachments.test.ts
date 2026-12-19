import { describe, expect, it } from 'vitest'
import { formatBrowserElementBlock, parseUserMessageContent } from '../src/renderer/utils/messageAttachments'

describe('formatBrowserElementBlock / parseUserMessageContent', () => {
  it('round-trips a selected element', () => {
    const block = formatBrowserElementBlock({
      url: 'http://localhost:5173/',
      selector: '.hero h1',
      tagName: 'h1',
      text: 'Welcome'
    })

    const parsed = parseUserMessageContent(`Look here\n\n${block}`)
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
