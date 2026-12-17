import { describe, expect, it } from 'vitest'
import { expandQuoteTokens, splitSentQuotes, quoteTokenFor, type QuoteRegistry } from '../src/renderer/lib/composerQuotes'

function registryWith(...texts: string[]): { registry: QuoteRegistry; tokens: string[] } {
  const registry: QuoteRegistry = new Map()
  const tokens = texts.map((text) => {
    const token = quoteTokenFor(text, registry)
    registry.set(token, text)
    return token
  })
  return { registry, tokens }
}

describe('Reply pills in the composer', () => {
  // What the agent receives: the quote as a Markdown quote with one blank line above and below, wherever it sits.
  const rows: Array<{ name: string; typed: (t: string[]) => string; sent: string }> = [
    { name: 'between words', typed: ([a]) => `Why is ${a} true?`, sent: 'Why is\n\n> quoted words\n\ntrue?' },
    { name: 'at the start', typed: ([a]) => `${a} explain this`, sent: '> quoted words\n\nexplain this' },
    { name: 'at the end', typed: ([a]) => `About this: ${a} `, sent: 'About this:\n\n> quoted words' },
    { name: 'alone', typed: ([a]) => a!, sent: '> quoted words' },
    { name: 'after a line break', typed: ([a]) => `First line\n${a}\nnext`, sent: 'First line\n\n> quoted words\n\nnext' },
    { name: 'two in a row', typed: ([a, b]) => `${a} ${b} compare`, sent: '> quoted words\n\n> other\n>\n> lines\n\ncompare' },
    { name: 'with words between two', typed: ([a, b]) => `${a} and ${b}`, sent: '> quoted words\n\nand\n\n> other\n>\n> lines' }
  ]
  for (const row of rows) {
    it(`expands a pill ${row.name}`, () => {
      const { registry, tokens } = registryWith('quoted words', 'other\n\nlines')
      expect(expandQuoteTokens(row.typed(tokens), registry)).toBe(row.sent)
    })
  }

  it('still shows a quote sent in double quotes before, when this app replied with it', () => {
    expect(splitSentQuotes('a\n\n"quoted words"\n\nb', ['quoted words'])).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'quote', text: 'quoted words' },
      { kind: 'text', text: 'b' }
    ])
    expect(splitSentQuotes('a\n\n"something else"\n\nb', ['quoted words'])).toEqual([{ kind: 'text', text: 'a\n\n"something else"\n\nb' }])
  })
})
