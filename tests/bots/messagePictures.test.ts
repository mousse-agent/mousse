/**
 * The pictures a bot chat's messages show, described by the computer that has them: each file's size and content hash,
 * read once per version of the file (a picture written again at the same path is described anew), sent with the
 * message, and live messages kept in their order while their pictures are read.
 */
import { describe, expect, it } from 'vitest'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { describedInOrder } from '../../src/mms/bots/chat/messagePictures'

const at = '2026-12-01T00:00:00.000Z'
const message = (id: string, fields: Partial<BotChatMessage>): BotChatMessage => ({ seq: 1, id, at, author: 'bot', kind: 'text', text: '', chips: [], ...fields })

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
