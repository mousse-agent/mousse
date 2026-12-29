/**
 * The pictures a bot chat's messages show, described by the computer that has them: each file's size and content hash,
 * read once per version of the file (a picture written again at the same path is described anew), sent with the
 * message, and live messages kept in their order while their pictures are read.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { describedInOrder, shownInOwnWords, shownPictures, withMessagePictures } from '../../src/mms/bots/chat/messagePictures'
import { devicePictureFiles } from '../../src/mms/bridge/remote/botFiles'
import { PictureInfos } from '../../src/mms/pictures/PictureInfos'

const at = '2026-12-01T00:00:00.000Z'
const message = (id: string, fields: Partial<BotChatMessage>): BotChatMessage => ({ seq: 1, id, at, author: 'bot', kind: 'text', text: '', chips: [], ...fields })

describe('pictures in a chat-only block', () => {
  const WEB = 'https://pictures.example/tower.png'
  const block = `\`\`\`chat-only\n![file](/shots/page.png) ![web](${WEB})\n\`\`\``

  it('count as shown in the bot\'s words, whose chat draws them, and not in the owner\'s or in ordinary code', () => {
    const own = message('own', { text: block })
    expect(shownPictures(own)).toEqual({ files: ['/shots/page.png'], web: [WEB] })
    expect(shownInOwnWords(own, '/shots/page.png')).toBe(true)
    for (const other of [message('owner', { author: 'owner', text: block }), message('code', { text: block.replace('chat-only', 'md') })]) {
      expect(shownPictures(other), other.id).toEqual({ files: [], web: [] })
      expect(shownInOwnWords(other, '/shots/page.png'), other.id).toBe(false)
    }
  })
})

describe('live messages with pictures', () => {
  it('go in the order they came, the ones after a picture waiting for it', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const send = describedInOrder(async (shown) => {
      await held
      return { ...shown, pictures: { '/p.png': { width: 1, height: 1 } } }
    })
    const sent: string[] = []
    send({ botId: 'b', message: message('with-picture', { text: '![p](/p.png)' }) }, (event) => sent.push(`${event.message.id}:${event.message.pictures ? 'described' : 'plain'}`))
    send({ botId: 'b', message: message('words', { text: 'Done.' }) }, (event) => sent.push(`${event.message.id}:plain`))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(sent).toEqual([])
    release()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(sent).toEqual(['with-picture:described', 'words:plain'])
    // Nothing waiting: a message without pictures goes at once.
    send({ botId: 'b', message: message('now', { text: 'Now.' }) }, (event) => sent.push(event.message.id))
    expect(sent.at(-1)).toBe('now')
  })
})

describe('pictures for another device', () => {
  afterEach(() => void vi.useRealTimers())

  it('have their size when their hash is not read in time', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-message-pictures-')))
    try {
      const botId = 'bot-0123456789ab'
      const folder = join(root, 'bots', 'files', botId)
      await mkdir(folder, { recursive: true })
      const path = join(folder, 'chart.gif')
      // A GIF of 40 by 30: its size is in its first bytes.
      writeFileSync(path, Buffer.from('474946383961' + '28001e00' + '000000', 'hex'))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      // The whole file is still being read when the wait ends.
      const infos = new PictureInfos({ colour: () => { vi.runAllTimers(); return new Promise(() => undefined) } })
      const [shown] = await withMessagePictures([message('m', { text: `![chart](${path})` })], { files: devicePictureFiles(folder, botId, infos) })
      expect(shown!.pictures).toEqual({ [path]: { width: 40, height: 30 } })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
