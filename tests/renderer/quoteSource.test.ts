// @vitest-environment jsdom
/**
 * Where a selection is in the message it starts in. One that runs on into the next message has only its first words
 * there: the agent is told so, never that the range holds the whole quote.
 */
import { afterEach, expect, it } from 'vitest'
import { quoteSourceOf } from '../../src/renderer/chat/components/agent-elements/quote-source'
import { parseSentQuoteSources, quoteSourcesNote } from '../../src/shared/quoteSources'

afterEach(() => document.body.replaceChildren())

const words = (id: string) => document.querySelector(`[data-message-id="${id}"]`)!.firstChild as Text

/** The place of the words from `start` in m1 to `end` in message `last`. */
function placed(start: number, last: string, end: number) {
  document.body.innerHTML = '<div data-find-text data-message-id="m1">First clean the disk.</div>\n<div data-find-text data-message-id="m2">Then retry the build.</div>'
  const range = document.createRange()
  range.setStart(words('m1'), start)
  range.setEnd(words(last), end)
  return { text: range.toString().trim(), source: quoteSourceOf(range, range.toString().trim()) }
}

it('a quote selected on into the next message is told to go on past the message its range is in', () => {
  const { text, source } = placed(6, 'm2', 10)
  expect(source).toEqual({ messageId: 'm1', part: 0, start: 6, end: 21, before: 'First ', after: '', goesOn: true })
  const sent = `> ${text.replace(/\n/g, '\n> ')}`
  expect(quoteSourcesNote(sent, parseSentQuoteSources([{ quote: 0, ...source }], 1)!)).toContain(
    'message m1, offsets 6–21 in its text as shown, right after "First ", to its end, where the quote goes on into what comes after it')
})

it('a quote that ends with its message is told to end there', () => {
  const { text, source } = placed(6, 'm1', 21)
  expect(source).toEqual({ messageId: 'm1', part: 0, start: 6, end: 21, before: 'First ', after: '' })
  expect(quoteSourcesNote(`> ${text}`, [{ quote: 0, ...source! }])).toContain('right after "First ", at its end\n')
})
