/**
 * Pictures a bot's chat shows by a file's path last: each is copied into the bot's files folder as its message posts, and
 * the message shows the copy. Over a real engine, a real `bots.db` and real files; the picture is read as the chat reads
 * it, from the path the message names. Moving a bot with its pictures: botTransfer.test.ts.
 *
 * Inputs: where the file is (the files folder, another folder, the turn's scratch folder, which goes as the turn ends), what
 * happens to it (deleted, drawn anew), how the words name it (Markdown, spaces, parentheses, a reference, HTML, a plain
 * mention beside it), a gallery; what is not kept (a file the bot may not read, no picture by its bytes, one over the
 * limit); when copies go: Forget by the owner and by the bot, of one of two messages with one picture and of both, a
 * clear, a reset, "forget history", a Forget while pictures are copied, and what is left over when Mousse starts.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { replyImages } from '../../src/renderer/components/bots/botReplyImages'
import { readBotFilePage } from '../../src/mms/bridge/remote/botFiles'
import { keepReplyCard, resetReplyCards } from '../../src/mms/bots/chat/replyCards'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { replyPictureFiles } from '../../src/mms/webPictures/replyWebImage'
import { botFileRef } from '../../src/shared/bots/personal/remoteFiles'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { REPLY_IMAGE_MAX_BYTES } from '../../src/shared/replyImages'
import { botFixture, chatOf, createBot, finish, removeCommands, start, type BotFixture } from './botFixture'

const picture = (words: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(words)])

let f: BotFixture
let botId: string
let folder: string
let outside: string

beforeEach(async () => {
  f = botFixture()
  outside = mkdtempSync(join(tmpdir(), 'mousse-bot-shown-'))
  botId = (await createBot(f, { reply: 'Hello.' })).botId
  folder = f.bots.filesFolder(botId)
  mkdirSync(folder, { recursive: true })
})

afterEach(() => {
  resetReplyCards()
  f.close()
  rmSync(outside, { recursive: true, force: true })
})

/** A chat turn that replies with the words `reply` gives for its scratch folder, once it ended. */
async function replies(reply: (scratch: string, activationId: string) => string): Promise<() => BotChatMessage> {
  await f.bots.service.chatSend({ botId, text: 'Show me.', clientRequestId: `m${Math.random()}` })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const { payload, prepared } = await start(f, activation.id)
  await finish(f, payload, 'completed', { text: reply(prepared.authority.workspace!.scratch, activation.id) })
  return () => chatOf(f, botId).filter((message) => message.activationId === activation.id && message.author === 'bot').at(-1)!
}
const file = (path: string, bytes: Buffer) => { writeFileSync(path, bytes); return path }
const shownIn = (message: BotChatMessage) => replyPictureFiles(message.text).map((path) => readFileSync(path).toString('latin1').slice(8))
/** The files kept of what the chat showed. */
const kept = () => { try { return readdirSync(join(folder, 'shown-files')) } catch { return [] } }

it('shows the pictures of a reply after their files are deleted or drawn anew, here and on another device', async () => {
  const chart = file(join(folder, 'chart.png'), picture('chart one'))
  const shot = file(join(outside, 'shot.png'), picture('shot'))
  const message = await replies((scratch) => `![Chart](${chart})\n\n![Shot](${shot})\n\n![Draft](${file(join(scratch, 'draft.png'), picture('draft'))})`)
  await vi.waitFor(() => expect(kept()).toHaveLength(3))
  await vi.waitFor(() => expect(shownIn(message())).toEqual(['chart one', 'shot', 'draft']))
  writeFileSync(chart, picture('chart two'))
  rmSync(shot)
  expect(shownIn(message())).toEqual(['chart one', 'shot', 'draft'])
  const there = await Promise.all(replyPictureFiles(message().text).map((path) => readBotFilePage(folder, botFileRef(path, botId)!)))
  expect(there.map((page) => Buffer.from(page.dataB64, 'base64').toString('latin1').slice(8))).toEqual(['chart one', 'shot', 'draft'])
})

it('keeps a picture however the words name it, and leaves the other words as they are', async () => {
  const at = join(outside, 'my shot (1).png')
  const plain = join(outside, 'plain.png')
  file(at, picture('odd'))
  file(plain, picture('plain'))
  const message = await replies(() => [
    `Saved at ${plain} and in \`${at}\`.`, `![a](<${at}>)`, `![b](${at.replaceAll(' ', '%20')} "Shot")`, `<img alt="c" src="${plain}">`, '![d][shot]', `[shot]: ${plain}`, `[open it](${plain})`
  ].join('\n\n'))
  await vi.waitFor(() => expect(kept()).toHaveLength(2))
  rmSync(at)
  rmSync(plain)
  await vi.waitFor(() => expect(shownIn(message()).sort()).toEqual(['odd', 'plain']))
  expect(message().text).toContain(`Saved at ${plain} and in \`${at}\`.`)
  expect(message().text).toContain(`[open it](${plain})`)
})

it('shows a picture once when the words also name its file', async () => {
  const shot = file(join(outside, 'shot.png'), picture('shot'))
  const message = await replies(() => `I saved ${shot}:\n\n![Shot](${shot})`)
  await vi.waitFor(() => expect(kept()).toHaveLength(1))
  await vi.waitFor(() => expect(replyPictureFiles(message().text)).not.toContain(shot))
  expect(replyImages(message()).images.map((image) => image.path)).toEqual(replyPictureFiles(message().text))
})

it('shows a gallery\'s picture after its file is drawn anew', async () => {
  const chart = file(join(folder, 'chart.png'), picture('chart one'))
  const message = await replies((_, activationId) => {
    keepReplyCard(activationId, { type: 'gallery', files: [{ path: chart, caption: 'Sales' }] })
    return 'Here.'
  })
  await vi.waitFor(() => expect(kept()).toHaveLength(1))
  writeFileSync(chart, picture('chart two'))
  await vi.waitFor(() => {
    const [card] = message().cards!
    const shown = card!.type === 'gallery' ? card!.files[0]! : undefined
    expect(shown).toMatchObject({ name: 'chart.png', caption: 'Sales' })
    expect([shown!.path, message().attachments![0]!.path].map((path) => readFileSync(path).toString('latin1').slice(8))).toEqual(['chart one', 'chart one'])
  })
})

it('keeps no copy of a file the bot may not read, of no picture and of one over the limit', async () => {
  removeCommands(f, botId)
  const closed = file(join(outside, 'closed.png'), picture('closed'))
  const words = file(join(folder, 'words.png'), Buffer.from('only words'))
  const large = file(join(folder, 'large.png'), picture('large'))
  truncateSync(large, REPLY_IMAGE_MAX_BYTES + 1)
  const small = file(join(folder, 'small.png'), picture('small'))
  const message = await replies(() => [closed, words, large, small].map((path) => `![](${path})`).join('\n'))
  await vi.waitFor(() => expect(replyPictureFiles(message().text)).not.toContain(small))
  expect(replyPictureFiles(message().text).slice(0, 3)).toEqual([closed, words, large])
  expect(kept()).toHaveLength(1)
})

/** Forget over a real journal and memory in the same `bots.db`: the owner's, or the bot's own (`memory_forget`). */
async function forgetting(): Promise<(message: BotChatMessage, by?: 'owner_ui' | 'chat') => void> {
  const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  f.host.journal!.appendInTx = (tx, row) => { memory.appendInTx(tx, row) }
  f.host.ownerAskMemory = memory
  await f.bots.reconcileOnStartup()
  return (message, by = 'owner_ui') => {
    const { seq } = f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${message.id}`)!
    expect(memory.forget(botId, { refs: [`j${seq as number}`], by })).not.toHaveProperty('error')
  }
}

/** Holds each copying once its copy is in the folder, before its message names it. Answers what lets them go on. */
function holdCopying(): () => void {
  const engine = f.bots as unknown as { keepPicture(row: unknown, path: string): Promise<string | undefined> }
  const keep = engine.keepPicture.bind(engine)
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  vi.spyOn(engine, 'keepPicture').mockImplementation(async (row, path) => {
    const copy = await keep(row, path)
    await held
    return copy
  })
  return release
}

it.each(['owner_ui', 'chat'] as const)('a copy two messages show goes with the second one forgotten (%s)', async (by) => {
  const forget = await forgetting()
  const shot = file(join(outside, 'shot.png'), picture('shot'))
  const first = await replies(() => `![Shot](${shot})`)
  const second = await replies((_, activationId) => {
    keepReplyCard(activationId, { type: 'gallery', files: [{ path: shot }] })
    return 'Again.'
  })
  await vi.waitFor(() => expect([first().text, second().attachments?.[0]?.path]).toEqual([expect.stringContaining('shown-files'), expect.stringContaining('shown-files')]))
  expect(kept()).toHaveLength(1)
  forget(first(), by)
  expect(kept()).toHaveLength(1)
  expect(readFileSync(second().attachments![0]!.path)).toEqual(picture('shot'))
  forget(second(), by)
  await vi.waitFor(() => expect(kept()).toEqual([]))
  expect(readFileSync(shot)).toEqual(picture('shot'))
})

it.each(['clearChat', 'resetBot', 'forget history'] as const)('no copy is left after %s, and the bot\'s own files stay', async (how) => {
  const chart = file(join(folder, 'chart.png'), picture('chart'))
  const other = file(join(folder, 'other.png'), picture('other'))
  await replies(() => `![Chart](${chart})\n\n![Other](${other})`)
  await vi.waitFor(() => expect(kept()).toHaveLength(2))
  const own = file(join(folder, 'shown-files', 'notes.md'), Buffer.from('its own'))
  if (how === 'forget history') await f.bots.wipeMemory(botId, 'saved', 'local')
  else await f.bots[how](botId, 'local')
  await vi.waitFor(() => expect(kept()).toEqual(['notes.md']))
  expect([chart, other, own].map((path) => readFileSync(path).toString('latin1').slice(-5))).toEqual(['chart', 'other', 's own'])
})

it('a message forgotten while its picture is copied keeps no copy, and the next message keeps its own', async () => {
  const forget = await forgetting()
  const [one, two] = ['one', 'two'].map((name) => file(join(outside, `${name}.png`), picture(name)))
  const release = holdCopying()
  const forgotten = await replies(() => `![One](${one})`)
  const stays = await replies(() => `![Two](${two})`)
  await vi.waitFor(() => expect(kept()).toHaveLength(2))
  forget(forgotten())
  expect(kept()).toHaveLength(2)
  release()
  await vi.waitFor(() => expect(kept()).toHaveLength(1))
  rmSync(two!)
  expect(shownIn(stays())).toEqual(['two'])
  expect(forgotten().text).not.toContain('png')
})

it('a copy Mousse had no time to remove goes when it starts', async () => {
  const shot = file(join(outside, 'shot.png'), picture('shot'))
  const message = await replies(() => `![Shot](${shot})`)
  await vi.waitFor(() => expect(message().text).toContain('shown-files'))
  mkdirSync(join(folder, 'shown-files', '0123abcd'))
  file(join(folder, 'shown-files', '0123abcd', 'old.png'), picture('old'))
  file(join(folder, 'shown-files', `.${randomUUID()}.part`), picture('cut off'))
  await f.bots.reconcileOnStartup()
  expect(kept()).toHaveLength(1)
  expect(shownIn(message())).toEqual(['shot'])
})
