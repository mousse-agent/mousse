/**
 * A file link in a bot's chat stays in the bot's chat (BotFiles.tsx): a full path is its chip, a short path opens from
 * the bot's files folder, and any other is plain text, never a link that switches to a thread's Files panel.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BotFilesProvider, BotLink, BotMarkdown } from '../../src/renderer/components/bots/BotFiles'
import { resolveInBotFolder } from '../../src/renderer/components/bots/botFilesHost'

const FOLDER = 'C:\\Users\\me\\.mousse\\bots\\files\\bot-1'

function render(child: ReturnType<typeof createElement>, filesFolder: string | null = FOLDER): string {
  return renderToStaticMarkup(createElement(BotFilesProvider, { botId: 'bot-1', open: () => {}, filesFolder }, child))
}
const link = (href: string) => render(createElement(BotLink, { href }, 'the file'))
const titles = (html: string) => [...html.matchAll(/class="bot-path-open" title="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'))

describe('resolveInBotFolder', () => {
  it('resolves a short path inside the folder and refuses one that leaves it', () => {
    expect(resolveInBotFolder(FOLDER, 'notes/plan.md')).toBe(`${FOLDER}\\notes\\plan.md`)
    expect(resolveInBotFolder('/home/me/bot', './a/../b.md')).toBe('/home/me/bot/b.md')
    expect(resolveInBotFolder(FOLDER, '../other/secret.txt')).toBeNull()
    expect(resolveInBotFolder(FOLDER, 'a/../../secret.txt')).toBeNull()
    expect(resolveInBotFolder(FOLDER, '/etc/passwd')).toBeNull()
    expect(resolveInBotFolder(null, 'a.md')).toBeNull()
  })
})

describe('BotLink file links', () => {
  it('opens a short path from the bot’s files folder', () => {
    expect(titles(link('skill.zip'))).toEqual([`${FOLDER}\\skill.zip`])
    expect(titles(link('notes/plan.md'))).toEqual([`${FOLDER}\\notes\\plan.md`])
    expect(titles(link('mousse-file://open?path=notes%2Fplan.md'))).toEqual([`${FOLDER}\\notes\\plan.md`])
  })

  it('is plain text, never a link out of the chat, when the path leaves the folder or there is no folder', () => {
    for (const html of [link('../secret.txt'), link('mousse-file://open?path=..%2Fsecret.txt'),render(createElement(BotLink, { href: 'skill.zip' }, 'the file'), null)]) {
      expect(html).not.toContain('<a')
      expect(html).not.toContain('bot-path-open')
      expect(html).toContain('the file')
    }
  })

  it('a link to a full path in angle brackets opens that clean path', () => {
    const html = render(createElement(BotMarkdown, { text: `Get [skill.zip](<${FOLDER}\\skill.zip>) now` }))
    expect(titles(html)).toEqual([`${FOLDER}\\skill.zip`])
    expect(html).not.toContain('__mousse_file_open__')
  })
})
