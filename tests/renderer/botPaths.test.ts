/**
 * Paths in a bot's message become file links, drawn as chips (botPaths.ts): which text is a path, which is left as
 * written, and what each chip reads.
 */
import { describe, expect, it } from 'vitest'
import { botFileHref, botPathLabel, joinCodeToPunctuation, linkBotPaths } from '../../src/renderer/components/bots/botPaths'

const FILES = 'C:\\Users\\me\\.mousse\\profiles\\d9d018ad-5de0\\bots\\files\\bot-8f8f'
const link = (path: string, name = path.split(/[\\/]/).at(-1)!) => `[${name}](${botFileHref(path)})`

describe('linkBotPaths', () => {
  // [what, the bot wrote, what the chat reads]
  const rows: Array<[string, string, string]> = [
    ['a bare Windows path after a label', `Picture (1600 × 1200): ${FILES}\\chip-clouds-boy.png`, `Picture (1600 × 1200): ${link(`${FILES}\\chip-clouds-boy.png`)}`],
    ['a full stop after it stays text', `Saved to ${FILES}\\notes.md.`, `Saved to ${link(`${FILES}\\notes.md`)}.`],
    ['a closing bracket it never opened stays text', `(see ${FILES}\\a.txt)`, `(see ${link(`${FILES}\\a.txt`)})`],
    ['forward slashes on a drive', 'C:/work/plan.md', link('C:/work/plan.md')],
    ['a network path', '\\\\nas\\share\\report.pdf', link('\\\\nas\\share\\report.pdf')],
    ['a home path', 'Open /home/me/notes/todo.md now', `Open ${link('/home/me/notes/todo.md')} now`],
    ['a macOS path', '/Users/me/Desktop/shot.png', link('/Users/me/Desktop/shot.png')],
    ['a code span that is one path', `\`${FILES}\\make.py\``, link(`${FILES}\\make.py`)],
    ['a code span with more than a path stays code', `\`python ${FILES}\\make.py\``, `\`python ${FILES}\\make.py\``],
    ['a fenced block stays as written', `\`\`\`\n${FILES}\\make.py\n\`\`\``, `\`\`\`\n${FILES}\\make.py\n\`\`\``],
    ['a Markdown link keeps its own target', `[the plan](${FILES}\\plan.md)`, `[the plan](${FILES}\\plan.md)`],
    ['a web address is not a path', 'https://example.com/home/me/x', 'https://example.com/home/me/x'],
    ['and/or and a network size are text', 'Use and/or with a /24 network', 'Use and/or with a /24 network'],
    ['a folder written with its closing separator', 'Rename C:\\Users\\me\\.mousse\\net\\ first', `Rename ${link('C:\\Users\\me\\.mousse\\net')} first`],
    ['a folder with its closing separator, then a full stop', 'It is in /home/me/.mousse/net/.', `It is in ${link('/home/me/.mousse/net')}.`],
    ['a code span that is one folder, with spaces and a closing separator', '`C:\\My keys\\net\\`', link('C:\\My keys\\net')],
    ['a drive alone is not a file', 'Free space on C:\\ is low', 'Free space on C:\\ is low'],
    ['an angle-bracketed link target stays as written', `[skill.zip](<${FILES}\\skill.zip>)`, `[skill.zip](<${FILES}\\skill.zip>)`],
    ['a link target after a space stays as written', `[skill.zip]( ${FILES}\\skill.zip)`, `[skill.zip]( ${FILES}\\skill.zip)`],
    ['a code-span link target stays as written', `[skill.zip](\`${FILES}\\skill.zip\`)`, `[skill.zip](\`${FILES}\\skill.zip\`)`],
    ['a path in a link’s text stays as written', `[Download ${FILES}\\skill.zip](https://example.com/a)`, `[Download ${FILES}\\skill.zip](https://example.com/a)`],
    ['an image with an angle-bracketed target stays as written', `![shot](<${FILES}\\shot.png>)`, `![shot](<${FILES}\\shot.png>)`],
    ['a link with parentheses and a title stays as written', `[a](C:/x/(1)/a.md "A") and ${FILES}\\b.md`, `[a](C:/x/(1)/a.md "A") and ${link(`${FILES}\\b.md`)}`],
    ['paths beside a link still link', `${FILES}\\a.md [b](<${FILES}\\b.md>) \`${FILES}\\c.md\``, `${link(`${FILES}\\a.md`)} [b](<${FILES}\\b.md>) ${link(`${FILES}\\c.md`)}`],
    ['a link inside a code span stays code, and a path code span after it links', 'Use `[foo](bar)` and `C:\\My notes\\plan.md`', `Use \`[foo](bar)\` and ${link('C:\\My notes\\plan.md')}`],
    ['an apostrophe in a link target stays as written', '[plan.md]( C:\\Users\\O\'Connor\\plan.md) and C:\\work\\b.md', `[plan.md]( C:\\Users\\O'Connor\\plan.md) and ${link('C:\\work\\b.md')}`],
    ['an unmatched backtick in a link’s text is text', '[Get C:/work/report.md `draft](https://example.com)', '[Get C:/work/report.md `draft](https://example.com)'],
    ['an escaped bracket in a link target is part of it', '[Get C:/work/report.md](/tmp/open\\(draft.md)', '[Get C:/work/report.md](/tmp/open\\(draft.md)'],
    ['brackets that are not a link do not stop links', `[note] ${FILES}\\a.md`, `[note] ${link(`${FILES}\\a.md`)}`],
    ['a list item keeps its marker', `- ${FILES}\\a.png`, `- ${link(`${FILES}\\a.png`)}`]
  ]
  it.each(rows)('%s', (_what, written, read) => {
    expect(linkBotPaths(written)).toBe(read)
  })

  it('reads a line of many unclosed brackets in linear time, still linking its path', () => {
    const line = `${'['.repeat(20_000)} /tmp/report.md`
    const started = performance.now()
    expect(linkBotPaths(line)).toBe(`${'['.repeat(20_000)} ${link('/tmp/report.md')}`)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it('the link holds the whole path, which a code span may hold with spaces', () => {
    expect(linkBotPaths(`\`${FILES}\\my notes.md\``)).toBe(`[my notes.md](${botFileHref(`${FILES}\\my notes.md`)})`)
    expect(decodeURIComponent(botFileHref(`${FILES}\\a b.png`).split('path=')[1]!)).toBe(`${FILES}\\a b.png`)
  })
})

describe('botPathLabel', () => {
  it('reads a file in the bot’s files folder as its path there, never the profile, and any other file as its name', () => {
    expect(botPathLabel(`${FILES}\\chip-clouds-boy.png`, 'bot-8f8f')).toBe('chip-clouds-boy.png')
    expect(botPathLabel(`${FILES}\\attachments\\2026-11-13\\notes.md`, 'bot-8f8f')).toBe('attachments/2026-11-13/notes.md')
    expect(botPathLabel(`${FILES}\\notes.md`, 'another-bot')).toBe('notes.md')
    expect(botPathLabel('/home/me/Desktop/shot.png', 'bot-8f8f')).toBe('shot.png')
  })
})

describe('joinCodeToPunctuation', () => {
  const J = '⁠'
  // [what, the bot wrote, what the chat reads]
  const rows: Array<[string, string, string]> = [
    ['a colon after code', 'Saved in `ssd-shortlist.md`: run it.', `Saved in \`ssd-shortlist.md\`${J}: run it.`],
    ['a full stop and a closing bracket', 'Run `npm test`. (or `npm t`)', `Run \`npm test\`${J}. (or \`npm t\`${J})`],
    ['a space after code is left alone', 'Run `npm test` now', 'Run `npm test` now'],
    ['fenced code is left as written', '```\n`a`: b\n```', '```\n`a`: b\n```'],
    ['text without code is left alone', 'Plain: text.', 'Plain: text.']
  ]
  it.each(rows)('%s', (_what, written, read) => {
    expect(joinCodeToPunctuation(written)).toBe(read)
  })
})
