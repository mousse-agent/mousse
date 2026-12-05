import { describe, expect, it } from 'vitest'
import { sameSentMessage, withSentFileNames } from '../../src/renderer/lib/routedSendContent'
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

  it('matches a message sent here only by the same text', () => {
    const local = 'Here\n\n[Attached files: a.md (/work/a.md)]'
    expect(sameSentMessage(local, local)).toBe(true)
    expect(sameSentMessage(local, 'Here\n\n[Attached files: b.md (/work/b.md)]')).toBe(false)
  })

  it('sends a name with a comma, or one that computer would change, as that computer keeps it', () => {
    const name = routedFileName({ file: new File(['x'], 'Q3, final: draft.pdf') })
    expect(name).toBe('Q3_ final_ draft.pdf')
    expect(sameSentMessage(withSentFileNames('Read', [name]), kept('Read', [name]))).toBe(true)
  })
})
