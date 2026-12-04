/**
 * `files_attach` in a bot's turn (docs/plans/handed-files.md, slice 2): every file a bot hands its owner lives in its files
 * folder and shows under its next message, where another device reads it by its place there (`bots.chat.file`).
 * Inputs: a file already in the files folder, one in the turn's scratch folder, two of the same name, one outside every
 * folder the bot may read, a folder, a file over the size limit, and more files than one message holds.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetToolImages } from '../../src/mms/bots/chat/toolImages'
import { readBotFilePage } from '../../src/mms/bridge/remote/botFiles'
import { remoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import { MAX_BOT_HANDED_FILE_BYTES } from '../../src/mms/handedFiles/botAttach'
import { handedFileTools } from '../../src/mms/run/mcp/appTools/handedFiles'
import type { AppToolTurn, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

let f: BotFixture
let outside: string

beforeEach(() => {
  f = botFixture()
  outside = mkdtempSync(join(tmpdir(), 'mousse-bot-handed-'))
  resetToolImages()
})

afterEach(() => {
  f.close()
  rmSync(outside, { recursive: true, force: true })
})

const tool = handedFileTools()[0]!
const attach = async (bot: BotAuthority, files: unknown[]) => {
  const turn = { bot } as unknown as AppToolTurn
  expect(tool.offered!(turn)).toBe(true)
  const outcome = await tool.handler({ files }, { turn } as unknown as ToolCallContext)
  return { outcome, answer: outcome.isError ? undefined : JSON.parse(outcome.text), refusal: outcome.isError ? (JSON.parse(outcome.text) as { refused: { message: string } }).refused.message : '' }
}
const day = () => readdirSync(join(filesOf(), 'sent'))[0]!
let filesOf: () => string = () => ''

async function chatTurn() {
  const { botId, firstActivation } = await createBot(f)
  const { payload, prepared } = await start(f, firstActivation)
  const bot = prepared.authority
  filesOf = () => bot.workspace!.files!
  mkdirSync(bot.workspace!.files!, { recursive: true })
  return { botId, payload, bot }
}

describe('files_attach in a bot\'s turn', () => {
  it('is held by a bot\'s chat turn', async () => {
    const { bot } = await chatTurn()
    expect(bot.appTools.has('files_attach')).toBe(true)
  })

  it('hands a file of its files folder as it is, copies one from its scratch folder, and its next message carries both', async () => {
    const { botId, payload, bot } = await chatTurn()
    const own = join(filesOf(), 'notes.md')
    writeFileSync(own, '# Notes\n')
    const made = join(bot.workspace!.scratch, 'report.csv')
    writeFileSync(made, 'a,b\n1,2\n')

    const { answer } = await attach(bot, [{ path: own }, { path: made, name: 'Weekly report' }])
    expect(answer.refused).toEqual([])
    expect(answer.note).toMatch(/under your next message/)
    const copy = join(filesOf(), 'sent', day(), 'report.csv')
    expect(readFileSync(copy, 'utf8')).toBe('a,b\n1,2\n')

    await finish(f, payload, 'completed', { text: 'Here they are.' })
    const reply = chatOf(f, botId).filter((message) => message.author === 'bot').at(-1)!
    expect(reply.attachments).toEqual([{ name: 'notes.md', path: own }, { name: 'Weekly report', path: copy }])
    // Another device names each by its place in the files folder, and reads it there.
    expect(remoteBotMessage(reply, botId).attachments?.map((file) => file.path)).toEqual(['notes.md', `sent/${day()}/report.csv`])
    const page = await readBotFilePage(filesOf(), `sent/${day()}/report.csv`)
    expect(Buffer.from(page.dataB64, 'base64').toString()).toBe('a,b\n1,2\n')
  })

  it('never copies over a file already in sent/', async () => {
    const { bot } = await chatTurn()
    mkdirSync(join(bot.workspace!.scratch, 'b'))
    writeFileSync(join(bot.workspace!.scratch, 'a.txt'), 'one')
    writeFileSync(join(bot.workspace!.scratch, 'b', 'a.txt'), 'two')
    await attach(bot, [{ path: join(bot.workspace!.scratch, 'a.txt') }, { path: join(bot.workspace!.scratch, 'b', 'a.txt') }])
    expect(readdirSync(join(filesOf(), 'sent', day())).sort()).toEqual(['a (2).txt', 'a.txt'])
  })

  it('refuses a file outside the folders it may read, a folder and a file over the limit, and nothing is kept', async () => {
    const { bot } = await chatTurn()
    const stranger = join(outside, 'secret.txt')
    writeFileSync(stranger, 'no')
    const big = join(bot.workspace!.scratch, 'big.bin')
    writeFileSync(big, '')
    truncateSync(big, MAX_BOT_HANDED_FILE_BYTES + 1)

    const { outcome, refusal } = await attach(bot, [{ path: stranger }, { path: bot.workspace!.scratch }, { path: big }])
    expect(outcome.isError).toBe(true)
    expect(refusal).toContain(`${stranger} is outside the folders you're allowed`)
    expect(refusal).toContain('That is a folder')
    expect(refusal).toContain(`larger than ${MAX_BOT_HANDED_FILE_BYTES / 1024 / 1024} MB`)
    expect(() => readdirSync(join(filesOf(), 'sent'))).toThrow()
  })

  it('holds at most what one message carries', async () => {
    const { bot } = await chatTurn()
    const files = Array.from({ length: 10 }, (_, index) => {
      const path = join(bot.workspace!.scratch, `f${index}.txt`)
      writeFileSync(path, String(index))
      return { path }
    })
    expect((await attach(bot, files)).answer.attached).toHaveLength(10)
    const extra = join(bot.workspace!.scratch, 'extra.txt')
    writeFileSync(extra, 'x')
    const { outcome } = await attach(bot, [{ path: extra }])
    expect(outcome.text).toContain('already holds 10 files')
  })
})
