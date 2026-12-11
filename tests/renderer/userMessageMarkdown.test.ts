// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'
import { UserMessage } from '../../src/renderer/chat/components/agent-elements/user-message'
import { guardCasualMarkdown } from '../../src/renderer/chat/components/agent-elements/person-markdown'
import { searchableParts } from '../../src/renderer/chat/components/agent-elements/find/find-index'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

function prompt(text: string): UIMessage {
  return { id: 'm1', role: 'user', parts: [{ type: 'text', text }] } as UIMessage
}

function show(message: UIMessage): Element {
  act(() => root.render(createElement(UserMessage, { message })))
  return host.querySelector('.chat-user-text')!
}

describe('a prompt written in Markdown', () => {
  it('draws bold, italic, nested lists, headings, quotes, tables, code and links as a reply does', () => {
    const text = [
      '## Plan',
      '',
      '1. **Plus server**',
      '   - *Database:* hosted `Postgres`',
      '     - nested item',
      '2. **Auth**',
      '',
      'Some text',
      '> a quote inside it',
      '',
      '| Option | RAM |',
      '| --- | --- |',
      '| Supabase | 4–8 GB |',
      '',
      '```ts',
      'const plan = "one VPS"',
      '```',
      '',
      'See [the plan](https://example.com/plan).',
    ].join('\n')
    const bubble = show(prompt(text))
    expect(bubble.querySelector('.an-markdown')).not.toBeNull()
    expect(bubble.querySelector('h2')?.textContent).toBe('Plan')
    expect([...bubble.querySelectorAll('ol > li > strong, ol > li strong')].map((node) => node.textContent)).toContain('Plus server')
    expect(bubble.querySelector('ol ul ul li')?.textContent).toBe('nested item')
    expect(bubble.querySelector('em')?.textContent).toBe('Database:')
    expect(bubble.querySelector('li code')?.textContent).toBe('Postgres')
    expect(bubble.querySelector('blockquote')?.textContent).toContain('a quote inside it')
    expect(bubble.querySelector('table td')?.textContent).toBe('Supabase')
    expect(bubble.querySelector('pre')?.textContent).toContain('const plan = "one VPS"')
    const link = bubble.querySelector<HTMLAnchorElement>('a.an-md-link')!
    expect(link.textContent).toBe('the plan')
    expect(link.getAttribute('href')).toBe('https://example.com/plan')
    // No Markdown marks are left showing.
    expect(bubble.textContent).not.toMatch(/\*\*|```|\| ---/)
  })

  it('keeps a single line break as typed', () => {
    const bubble = show(prompt('first line\nsecond line'))
    const paragraphs = bubble.querySelectorAll('p')
    expect(paragraphs).toHaveLength(1)
    // The prose keeps the newline, and its style shows it as a break (white-space: pre-line).
    expect(paragraphs[0]!.textContent).toBe('first line\nsecond line')
    expect(paragraphs[0]!.classList.contains('an-md-p')).toBe(true)
  })

  it('shows raw HTML as the text that was typed, never as HTML', () => {
    const bubble = show(prompt('<b>not bold</b> and <script>alert(1)</script>\n\n<div onclick="x()">a block</div>\n\n<img src=x onerror="alert(1)">'))
    expect(bubble.querySelector('b, script, div[onclick], img')).toBeNull()
    expect(bubble.textContent).toContain('<b>not bold</b> and <script>alert(1)</script>')
    expect(bubble.textContent).toContain('<div onclick="x()">a block</div>')
    expect(bubble.textContent).toContain('<img src=x onerror="alert(1)">')
  })

  it('shows an HTML block right under text as text, with no backslash added', () => {
    const bubble = show(prompt('text\n<div>\n1.\n</div>'))
    expect(bubble.querySelector('div.an-md-p, ol')).toBeNull()
    expect(bubble.textContent).not.toContain('\\')
    expect(bubble.textContent).toMatch(/<div>\s*1\.\s*<\/div>/)
  })

  it('shows a script block with blank lines in it as text, with no backslash added', () => {
    const bubble = show(prompt('<script>\n\n1.\n</script>'))
    expect(bubble.querySelector('script, ol')).toBeNull()
    expect(bubble.textContent).not.toContain('\\')
  })

  it('leaves casual lines as typed: a lone list marker, a dash line under text', () => {
    const bubble = show(prompt('Things to try\n1.\n*\n-\na line\n---\ndone\n\ntitle\n==='))
    expect(bubble.querySelector('ol, ul, li, h1, h2, hr')).toBeNull()
    expect(bubble.textContent).toBe('Things to try\n1.\n*\n-\na line\n---\ndonetitle\n===')
  })

  it('keeps a tagged bot, a thread link and an attachment chip working', () => {
    const [message] = mousseToUIMessages([{
      id: 'u1', role: 'user', timestamp: new Date().toISOString(),
      content: 'ask [@Loki](mousse://bot/bot-1) about **[image 1: shot.png]**, not `[image 1: shot.png]`',
      images: [{ name: 'shot.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    } as never])
    const bubble = show(message!)
    expect(bubble.querySelector('.bot-tag')?.textContent).toContain('Loki')
    expect(bubble.querySelector('strong .sent-attachment-chip')?.textContent).toBe('shot.png')
    // Inside code the bracket stays as written.
    expect(bubble.querySelector('code')?.textContent).toBe('[image 1: shot.png]')
  })
})

describe('the casual-text guard', () => {
  it('escapes a lone list marker and a setext underline, and nothing in a code fence', () => {
    expect(guardCasualMarkdown('1.')).toBe('1\\.')
    expect(guardCasualMarkdown('  2)')).toBe('  2\\)')
    expect(guardCasualMarkdown('*\n+\n-')).toBe('\\*\n\\+\n\\-')
    expect(guardCasualMarkdown('a line\n---')).toBe('a line\n\\---')
    expect(guardCasualMarkdown('a line\n===')).toBe('a line\n\\===')
    expect(guardCasualMarkdown('```\n1.\na\n---\n```\n*')).toBe('```\n1.\na\n---\n```\n\\*')
  })

  it('leaves a raw HTML block as typed, where an escape would show', () => {
    expect(guardCasualMarkdown('<div>\n1.\n---\n</div>\n\n1.')).toBe('<div>\n1.\n---\n</div>\n\n1\\.')
    // A script, pre or comment runs to its closing marker, past blank lines.
    expect(guardCasualMarkdown('<script>\n\n1.\n</script>\n\n1.')).toBe('<script>\n\n1.\n</script>\n\n1\\.')
    expect(guardCasualMarkdown('<!-- a\n\n1.\n-->\n*')).toBe('<!-- a\n\n1.\n-->\n\\*')
    // A block tag starts a block even right under text.
    expect(guardCasualMarkdown('text\n<div>\n1.\n</div>')).toBe('text\n<div>\n1.\n</div>')
    // HTML inside a paragraph is not a block: the line under it is still guarded.
    expect(guardCasualMarkdown('text\n<b>hi</b>\n---')).toBe('text\n<b>hi</b>\n\\---')
  })

  it('leaves real Markdown alone', () => {
    const real = '1. one\n- two\n\n---\n\n# Title\n* item'
    expect(guardCasualMarkdown(real)).toBe(real)
  })
})

it('find reads a prompt as the bubble shows it: Markdown marks and raw HTML as drawn', () => {
  const [part] = searchableParts(prompt('**bold** and `code`\n\n<b>tag</b>\n\n1.'))
  expect(part!.blocks).toEqual(['bold and code', '<b>tag</b>', '1.'])
})

it("the owner's message in a bot's chat draws Markdown the same way: raw HTML and casual lines as typed", async () => {
  const { OwnerMarkdown } = await import('../../src/renderer/components/bots/BotFiles')
  act(() => root.render(createElement(OwnerMarkdown, { text: '**bold** <b>tag</b>\n1.', files: [] })))
  expect(host.querySelector('strong')?.textContent).toBe('bold')
  expect(host.querySelector('b, ol')).toBeNull()
  expect(host.textContent).toBe('bold <b>tag</b>\n1.')
})
