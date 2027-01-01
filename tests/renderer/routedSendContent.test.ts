import { describe, expect, it } from 'vitest'
import { sameSentMessage, withSentFileNames } from '../../src/renderer/lib/routedSendContent'
import { quoteSourcesNote } from '../../src/shared/quoteSources'
import { routedFileName } from '../../src/renderer/lib/attachmentPreparation'

/** The marker another computer appends to a message whose files it keeps: each sent name with its path there. */
const kept = (text: string, names: string[]) =>
  [text.trim(), `[Attached files: ${names.map((name, index) => `${name} (/tmp/mousse-attachments/t-1/0000000${index}-${name})`).join(', ')}]`].filter(Boolean).join('\n\n')

describe("a message with files to another computer, matched to that computer's saved copy", () => {
  const unclosed = 'See this:\n```\n[Attached files: quoted.txt]'
  const rows: Array<[string, string, string[], string, boolean]> = [
    ['the same text and files', 'Read these', ['report.pdf', 'notes.md'], kept('Read these', ['report.pdf', 'notes.md']), true],
    ['files only', '', ['report.pdf'], kept('', ['report.pdf']), true],
    ['the image placeholder of a message with images and no text', '[Image attachment]', ['report.pdf'], kept('[Image attachment]', ['report.pdf']), true],
    ['other files of the same count', 'Read these', ['report.pdf'], kept('Read these', ['old.pdf']), false],
    ['fewer files', 'Read these', ['report.pdf', 'notes.md'], kept('Read these', ['report.pdf']), false],
    ['the files in another order', 'Read these', ['report.pdf', 'notes.md'], kept('Read these', ['notes.md', 'report.pdf']), false],
    ['other text', 'Read these', ['report.pdf'], kept('Read those', ['report.pdf']), false],
    ['text with an unclosed code fence', unclosed, ['report.pdf'], kept(unclosed, ['report.pdf']), true],
    ['a marker quoted in the text, and the files after it', 'Was it [Attached files: x.md]?\n\n[Attached files: y.md]', ['report.pdf'],
      kept('Was it [Attached files: x.md]?\n\n[Attached files: y.md]', ['report.pdf']), true],
    ['the saved copy without its files', 'Read these', ['report.pdf'], 'Read these', false]
  ]
  it.each(rows)('%s', (_label, text, names, saved, same) => {
    expect(sameSentMessage(withSentFileNames(text, names), saved)).toBe(same)
  })

  it('sends a name with a comma, or one that computer would change, as that computer keeps it', () => {
    const name = routedFileName({ file: new File(['x'], 'Q3, final: draft.pdf') })
    expect(name).toBe('Q3_ final_ draft.pdf')
    expect(sameSentMessage(withSentFileNames('Read', [name]), kept('Read', [name]))).toBe(true)
  })
})

describe("a message with links, matched to the copy another computer saves", () => {
  // That computer saves a plain thread link naming the computer it points to (`outgoingMessageText`), and shows a bot tag
  // with the computer of the bot.
  const rows: Array<[string, string, string, boolean]> = [
    ['a thread link saved with its computer', 'mousse://thread/fc1ce9e2 see this', 'mousse://thread/nod_2wmvrmhvgmw5tqwqe179j61qj9:fc1ce9e2 see this', true],
    ['a thread link in capitals saved with its computer', 'MOUSSE://thread/fc1ce9e2 see this', 'MOUSSE://thread/nod_2wmvrmhvgmw5tqwqe179j61qj9:fc1ce9e2 see this', true],
    ['a thread link saved with its computer’s id', 'mousse://thread/fc1ce9e2 see this', `mousse://thread/cmp_${'a'.repeat(26)}:fc1ce9e2 see this`, true],
    ['a bot tag saved with its computer', 'Ask [@Helm](mousse://bot/bot_1)', 'Ask [@Helm](mousse://bot/nod_2wmvrmhvgmw5tqwqe179j61qj9:bot_1)', true],
    ['a link to another thread', 'mousse://thread/fc1ce9e2 see this', 'mousse://thread/nod_2wmvrmhvgmw5tqwqe179j61qj9:0000aaaa see this', false],
    ['other words around the same link', 'mousse://thread/fc1ce9e2 see this', 'mousse://thread/nod_2wmvrmhvgmw5tqwqe179j61qj9:fc1ce9e2 see that', false],
    ['a reply listed without the note of where its quote is from', `> Fix it\n\nWhy?\n\n${quoteSourcesNote('> Fix it\n\nWhy?', [{ quote: 0, messageId: 'm-1' }])}`, '> Fix it\n\nWhy?', true],
    ['a reply with that note and other words', `> Fix it\n\nWhy?\n\n${quoteSourcesNote('> Fix it\n\nWhy?', [{ quote: 0, messageId: 'm-1' }])}`, '> Fix it\n\nHow?', false],
    ['a link with files', withSentFileNames('mousse://thread/fc1ce9e2', ['a.md']), kept('mousse://thread/nod_2wmvrmhvgmw5tqwqe179j61qj9:fc1ce9e2', ['a.md']), true]
  ]
  it.each(rows)('%s', (_label, shown, saved, same) => {
    expect(sameSentMessage(shown, saved)).toBe(same)
  })
})
