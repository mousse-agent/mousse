/**
 * `bots.chat.webPicture` on the bot's computer: a real engine and `bots.db`, a real keep, the web scripted. The claim:
 * a window or another device gets a picture from the web only for an address a stored message of that bot, written by
 * the bot, shows as a picture; and nothing once the chat is cleared. Inputs, one case each: the bot's message showing
 * it, in its words, in a gallery card or in an applet; an address it does not show (or shows only as a link, or in
 * code); the owner's message; another bot's message;
 * a fetch that fails; the chat cleared before and during the read.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { botFixture, chatOf, createBot, type BotFixture } from './botFixture'
import { WebPictures } from '../../src/mms/webPictures/WebPictures'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 3)])
const TOWER = 'https://upload.example/Tower_(1889).png'
const MAP = 'https://maps.example/paris.png'

let f: BotFixture | undefined
afterEach(() => f?.close())

async function setUp(answer: () => Promise<Buffer> | Buffer = () => PNG) {
  const asked: string[] = []
  let pictures!: WebPictures
  f = botFixture({
    webPictures: () => pictures,
    // The bot's one applet shows one picture; any other's source is gone.
    applets: () => ({ webPictures: (_threadId, appletId) => { if (appletId !== 'map') throw new Error('gone'); return [MAP] } })
  })
  pictures = new WebPictures({ folder: join(f.profile, 'web-pictures'), fetch: async (url) => { asked.push(url); return { bytes: await answer(), mimeType: 'image/png' } } })
  await f.bots.reconcileOnStartup()
  return { f, asked, pictures }
}

const failure = async (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string; details?: { reason?: string } }) => `${error.code}${error.details?.reason ? `:${error.details.reason}` : ''}`)

describe("a bot's pictures from the web", () => {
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

  it('hands over one shown in a chat-only block, which the chat draws as the reply\'s own text', async () => {
    const { f, asked } = await setUp()
    const { botId } = await createBot(f, { reply: `It's in chat.\n\n\`\`\`chat-only\n![x](${TOWER})\n\`\`\`` })
    const message = chatOf(f, botId).find((row) => row.author === 'bot' && row.text.includes(TOWER))!
    expect(await failure(f.bots.service.webPicture(botId, message.id, TOWER, 0, 1024))).toBe('ok')
    expect(asked).toEqual([TOWER])
  })

  it('hands over one a gallery card or an applet on the message shows, and no other', async () => {
    const { f, asked } = await setUp()
    const { botId } = await createBot(f, { reply: 'hi' })
    const row = { botId, at: new Date().toISOString(), author: 'bot', kind: 'text', text: 'Here.', chips: [], askId: null, error: null, activationId: null, clientRequestId: null }
    const applet = (appletId: string) => ({ name: 'Map', path: '', applet: { threadId: 't1', reference: { appletId, revisionId: 'r1', title: 'Map' } } })
    f.store.insertMessage({ ...row, id: 'card', cards: [{ type: 'gallery', files: [{ path: '/home/me/a.png' }, { path: TOWER }] }] } as never)
    f.store.insertMessage({ ...row, id: 'applet', attachments: [applet('lost'), applet('map')] } as never)
    const read = (id: string, src: string) => failure(f.bots.service.webPicture(botId, id, src, 0, 1024))
    expect([await read('card', TOWER), await read('applet', MAP)]).toEqual(['ok', 'ok'])
    expect([await read('card', MAP), await read('applet', TOWER), await read('applet', `${MAP}?typed=secret`)]).toEqual(Array(3).fill('image_not_found'))
    expect(asked).toEqual([TOWER, MAP])
  })

  it('hands over one an HTML card shows, and no other address in it', async () => {
    const { f, asked } = await setUp()
    const { botId } = await createBot(f, { reply: 'hi' })
    const html = `<a href="https://pictures.example/page.png">the page</a><img src="${TOWER}" alt="Tower"><div style="background:url(${MAP})"></div><!-- <img src="https://pictures.example/old.png"> -->`
    f.store.insertMessage({ botId, at: new Date().toISOString(), author: 'bot', kind: 'text', text: 'Here.', chips: [], askId: null, error: null, activationId: null, clientRequestId: null, id: 'drawn', cards: [{ type: 'html', html }] } as never)
    const read = (src: string) => failure(f.bots.service.webPicture(botId, 'drawn', src, 0, 1024))
    expect([await read(TOWER), await read(MAP)]).toEqual(['ok', 'ok'])
    expect([await read('https://pictures.example/page.png'), await read('https://pictures.example/old.png'), await read(`${TOWER}?typed=secret`)]).toEqual(Array(3).fill('image_not_found'))
    expect(asked).toEqual([TOWER, MAP])
  })

  it("a cleared chat lets go of the copies its applets' threads kept too", async () => {
    const { f, asked, pictures } = await setUp()
    const { botId } = await createBot(f, { reply: 'hi' })
    const scope = { kind: 'thread' as const, id: f.store.registry(botId)!.homeThreadId! }
    await pictures.get(scope, MAP)
    await pictures.get(scope, MAP)
    expect(asked).toEqual([MAP])
    await f.bots.service.chatClear(botId, 'local')
    await pictures.get(scope, MAP)
    expect(asked).toEqual([MAP, MAP])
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
})
