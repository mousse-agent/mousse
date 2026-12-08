/**
 * `bots.chat.webPicture` on the bot's computer: a real engine and `bots.db`, a real keep, the web scripted. The claim:
 * a window or another device gets a picture from the web only for an address a stored message of that bot, written by
 * the bot, shows as a picture; and nothing once the chat is cleared. Inputs, one case each: the bot's message showing
 * it; an address it does not show (or shows only as a link, or in code); the owner's message; another bot's message;
 * a fetch that fails; the chat cleared before and during the read.
 */
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { existsSync, readdirSync } from 'node:fs'
import { botFixture, chatOf, createBot, type BotFixture } from './botFixture'
import { WebPictures } from '../../src/mms/webPictures/WebPictures'
import { WebPictureError } from '../../src/mms/net-public/publicImageFetch'
import { BOT_WEB_PICTURE_PIECE_BYTES } from '../../src/shared/bots/personal/methods'
import sharp from 'sharp'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 3)])
const TOWER = 'https://upload.example/Tower_(1889).png'

let f: BotFixture | undefined
afterEach(() => f?.close())

async function setUp(answer: () => Promise<Buffer> | Buffer = () => PNG) {
  const asked: string[] = []
  let pictures!: WebPictures
  f = botFixture({ webPictures: () => pictures })
  pictures = new WebPictures({ folder: join(f.profile, 'web-pictures'), fetch: async (url) => { asked.push(url); return { bytes: await answer(), mimeType: 'image/png' } } })
  await f.bots.reconcileOnStartup()
  return { f, asked }
}

const failure = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string; details?: { reason?: string } }) => `${error.code}${error.details?.reason ? `:${error.details.reason}` : ''}`)

describe("a bot's pictures from the web", () => {
  it('hands over a picture its message shows, fetched once by this computer', async () => {
    const { f, asked } = await setUp()
    const { botId } = await createBot(f, { reply: `Here:\n\n![Eiffel Tower](${TOWER})` })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    const piece = await f.bots.service.webPicture(botId, message.id, TOWER, 0, BOT_WEB_PICTURE_PIECE_BYTES)
    expect(piece).toMatchObject({ mime: 'image/png', size: PNG.length, offset: 0 })
    expect(Buffer.from(piece.dataB64, 'base64').equals(PNG)).toBe(true)
    await f.bots.service.webPicture(botId, message.id, TOWER, 8, 16)
    expect(asked).toEqual([TOWER])
  })

  it('describes a picture it keeps, in its first piece and in the chat’s messages, never fetching one for that', async () => {
    // A PNG 300 by 200, all one blue.
    const sized = await sharp({ create: { width: 300, height: 200, channels: 3, background: '#336699' } }).png().toBuffer()
    const { f, asked } = await setUp(() => sized)
    const { botId } = await createBot(f, { reply: `Here:\n\n![Eiffel Tower](${TOWER})` })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    // Not read yet: the list fetches nothing, and says nothing of it.
    const before = await f.bots.service.chatListShown(botId)
    expect(before.messages.find((row) => row.id === message.id)!.pictures).toBeUndefined()
    expect(asked).toEqual([])
    const piece = await f.bots.service.webPicture(botId, message.id, TOWER, 0, BOT_WEB_PICTURE_PIECE_BYTES)
    // Its size, hash and colour, for a box of its shape painted its colour before the bytes come.
    expect(piece.info).toMatchObject({ width: 300, height: 200, hash: createHash('sha256').update(sized).digest('hex'), color: '#336699' })
    const after = await f.bots.service.chatListShown(botId)
    expect(after.messages.find((row) => row.id === message.id)!.pictures).toEqual({ [TOWER]: piece.info })
    expect(asked).toEqual([TOWER])
  })

  it('hands over a large picture drawn as wide as the box that shows it, when asked, and the picture itself otherwise', async () => {
    const pixels = Buffer.alloc(2400 * 1600 * 3)
    for (let at = 0; at < pixels.length; at++) pixels[at] = (at * 2654435761) >>> 24
    const photo = await sharp(pixels, { raw: { width: 2400, height: 1600, channels: 3 } }).jpeg({ quality: 90 }).toBuffer()
    const { f } = await setUp(() => photo)
    const { botId } = await createBot(f, { reply: `Here:\n\n![Eiffel Tower](${TOWER})` })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    const drawn = await f.bots.service.webPicture(botId, message.id, TOWER, 0, BOT_WEB_PICTURE_PIECE_BYTES, 600)
    expect(drawn).toMatchObject({ mime: 'image/webp', thumb: { width: 640, height: 427 }, info: { width: 2400, height: 1600 } })
    expect(drawn.size).toBeLessThan(photo.length / 4)
    const whole = await f.bots.service.webPicture(botId, message.id, TOWER, 0, BOT_WEB_PICTURE_PIECE_BYTES)
    expect(whole).toMatchObject({ mime: 'image/jpeg', size: photo.length })
    expect(whole.thumb).toBeUndefined()
  })

  it('hands over a picture the message shows as HTML, as the chat draws it', async () => {
    const { f, asked } = await setUp()
    const { botId } = await createBot(f, { reply: 'Here: <img src="https://upload.example/a.png?w=1&amp;h=2" alt="a">' })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes('<img'))!
    await f.bots.service.webPicture(botId, message.id, 'https://upload.example/a.png?w=1&h=2', 0, 1024)
    expect(asked).toEqual(['https://upload.example/a.png?w=1&h=2'])
  })

  it.each([
    ['an address the message does not show', (id: string) => ({ text: `![x](${TOWER})`, src: 'https://evil.example/leak?key=1', id })],
    ['an address the message shows only as a link', (id: string) => ({ text: `[the tower](${TOWER})`, src: TOWER, id })],
    ['an address the message shows only in code', (id: string) => ({ text: '```\n![x](' + TOWER + ')\n```', src: TOWER, id })]
  ])('refuses %s, fetching nothing', async (_label, made) => {
    const { f, asked } = await setUp()
    const { botId } = await createBot(f, { reply: made('').text })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    expect(await failure(f.bots.service.webPicture(botId, message.id, made('').src, 0, 1024))).toBe('image_not_found')
    expect(asked).toEqual([])
  })

  it("refuses a picture in the owner's words, a message of another bot, and another bot's message here", async () => {
    const { f, asked } = await setUp()
    const { botId } = await createBot(f, { reply: `![x](${TOWER})` })
    const other = await createBot(f, { name: 'Other', reply: 'hi' })
    const mine = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    f.store.insertMessage({ id: 'owner-1', botId, at: new Date().toISOString(), author: 'owner', kind: 'text', text: `![x](${TOWER})`, chips: [], askId: null, error: null, activationId: null, clientRequestId: 'owner-1' } as never)
    expect(await failure(f.bots.service.webPicture(botId, 'owner-1', TOWER, 0, 1024))).toBe('image_not_found')
    expect(await failure(f.bots.service.webPicture(other.botId, mine.id, TOWER, 0, 1024))).toBe('image_not_found')
    // A message from another bot is posted here as a notice, its text written on that bot's computer: no proof.
    f.store.insertMessage({ id: 'from-bot-1', botId, at: new Date().toISOString(), author: 'bot', kind: 'notice', text: `From Loki: ![x](${TOWER})`, chips: [], askId: null, error: null, activationId: null, clientRequestId: 'from-bot-1' } as never)
    expect(await failure(f.bots.service.webPicture(botId, 'from-bot-1', TOWER, 0, 1024))).toBe('image_not_found')
    expect(asked).toEqual([])
  })

  it('says why a picture could not be read, as a code the window words', async () => {
    const { f } = await setUp(() => { throw new WebPictureError('blocked_address', 'private') })
    const { botId } = await createBot(f, { reply: `![x](${TOWER})` })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    expect(await failure(f.bots.service.webPicture(botId, message.id, TOWER, 0, 1024))).toBe('web_picture_failed:web_blocked_address')
  })

  it('hands nothing over once the chat is cleared, even for a read under way, and drops the copies', async () => {
    let release: (() => void) | undefined
    let slow = false
    const { f } = await setUp(() => (slow ? new Promise<Buffer>((done) => { release = () => done(PNG) }) : PNG))
    const { botId } = await createBot(f, { reply: `![a](${TOWER}) and ![b](https://upload.example/b.png)` })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    await f.bots.service.webPicture(botId, message.id, TOWER, 0, 1024)
    slow = true
    const late = f.bots.service.webPicture(botId, message.id, 'https://upload.example/b.png', 0, 1024)
    await new Promise((done) => setTimeout(done, 20))
    await f.bots.service.chatClear(botId)
    release?.()
    expect(await failure(late)).not.toBe('ok')
    expect(await failure(f.bots.service.webPicture(botId, message.id, TOWER, 0, 1024))).toBe('image_not_found')
    await new Promise((done) => setTimeout(done, 20))
    const kept = join(f!.profile, 'web-pictures', 'bot')
    expect(existsSync(kept) ? readdirSync(kept) : []).toEqual([])
  })
})
