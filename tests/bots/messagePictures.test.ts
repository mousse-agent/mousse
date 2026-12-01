/**
 * The pictures a bot chat's messages show, described by the computer that has them: each file's size and content hash,
 * read once per version of the file (a picture written again at the same path is described anew), sent with the
 * message, and live messages kept in their order while their pictures are read.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { PictureInfos } from '../../src/mms/pictures/PictureInfos'
import { describedInOrder, localPictureFiles, shownPictures, withMessagePictures } from '../../src/mms/bots/chat/messagePictures'

const be32 = (value: number) => Buffer.from([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255])
/** A PNG of `width` by `height`, `size` bytes long, its last byte `mark`. */
function png(width: number, height: number, size = 200, mark = 0): Buffer {
  const data = Buffer.alloc(size)
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), be32(13), Buffer.from('IHDR'), be32(width), be32(height)]).copy(data)
  data[size - 1] = mark
  return data
}
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const at = '2026-12-01T00:00:00.000Z'
const message = (id: string, fields: Partial<BotChatMessage>): BotChatMessage => ({ seq: 1, id, at, author: 'bot', kind: 'text', text: '', chips: [], ...fields })

describe('the pictures a message shows', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'message-pictures-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('names its image files and, in the bot’s own words, its pictures from the web; never code, links or other files', () => {
    const shown = shownPictures(message('m1', {
      text: `![a](${join(dir, 'a.png')}) ![web](https://example.com/p.png#x) \`![code](${join(dir, 'code.png')})\` [link](https://example.com/l.png)`,
      attachments: [{ name: 'b.jpg', path: join(dir, 'b.jpg') }, { name: 'notes.txt', path: join(dir, 'notes.txt') }]
    }))
    expect(shown).toEqual({ files: [join(dir, 'b.jpg'), join(dir, 'a.png')], web: ['https://example.com/p.png'] })
    // The owner's words: a web picture there is never fetched.
    expect(shownPictures(message('m2', { author: 'owner', text: '![web](https://example.com/p.png)' })).web).toEqual([])
  })

  it('describes each file with its size and hash, once per version: a picture written again at the same path is described anew', async () => {
    const path = join(dir, 'chart.png')
    const first = png(640, 480, 300, 1)
    writeFileSync(path, first)
    // Its colour as Sharp reads it from the same bytes (`pictureThumbs.test.ts` reads a real one).
    const infos = new PictureInfos({ colour: async (bytes) => (bytes.at(-1) === 1 ? '#000001' : '#000002') })
    const list = [message('m1', { text: `![chart](${path})` }), message('m2', { text: 'No picture.' })]
    const described = await withMessagePictures(list, { files: localPictureFiles(infos), waitMs: 10_000 })
    expect(described[0]!.pictures).toEqual({ [path]: { width: 640, height: 480, hash: sha(first), color: '#000001' } })
    // A message that shows none is the same object.
    expect(described[1]).toBe(list[1])
    await withMessagePictures(list, { files: localPictureFiles(infos), waitMs: 10_000 })
    expect(infos.hashed).toBe(1)
    // The bot saves a new chart over the old one, the same size in bytes.
    const second = png(800, 600, 300, 2)
    writeFileSync(path, second)
    utimesSync(path, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    expect((await withMessagePictures(list, { files: localPictureFiles(infos), waitMs: 10_000 }))[0]!.pictures).toEqual({ [path]: { width: 800, height: 600, hash: sha(second), color: '#000002' } })
    expect(infos.hashed).toBe(2)
  })

  it('leaves out a file that is gone or no picture', async () => {
    writeFileSync(join(dir, 'fake.png'), 'not a picture')
    const list = [message('m1', { text: `![gone](${join(dir, 'gone.png')}) ![fake](${join(dir, 'fake.png')})` })]
    expect((await withMessagePictures(list, { files: localPictureFiles(new PictureInfos()), waitMs: 10_000 }))[0]!.pictures).toBeUndefined()
  })

  it('waits for hashes only so long: a picture whose bytes are still read goes with its size alone', async () => {
    const path = join(dir, 'big.png')
    writeFileSync(path, png(10, 20))
    const infos = new PictureInfos()
    await infos.of(path)
    const slow = { file: () => new Promise<undefined>(() => {}), known: (asked: string) => infos.peek(asked) }
    const described = await withMessagePictures([message('m1', { text: `![big](${path})` })], { files: slow, waitMs: 5 })
    expect(described[0]!.pictures).toEqual({ [path]: { width: 10, height: 20 } })
  })

  it('describes a picture from the web only from the copy this computer keeps', async () => {
    const kept = new Map([['https://example.com/kept.png', { width: 3, height: 4 }]])
    const described = await withMessagePictures([message('m1', { text: '![k](https://example.com/kept.png) ![n](https://example.com/new.png)' })], {
      files: localPictureFiles(new PictureInfos()),
      web: async (address) => kept.get(address),
      waitMs: 10_000
    })
    expect(described[0]!.pictures).toEqual({ 'https://example.com/kept.png': { width: 3, height: 4 } })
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
