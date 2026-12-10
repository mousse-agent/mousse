/**
 * `files_attach` in a bot's turn (docs/plans/handed-files.md, slice 2): every file a bot hands its owner lives in its files
 * folder and shows under its next message, where another device reads it by its place there (`bots.chat.file`).
 * Inputs: a file already in the files folder, one in the turn's scratch folder, two of the same name, one outside every
 * folder the bot may read, a folder, a file over the size limit, more files than one message holds (also once pictures
 * arrive while files are copied), a `sent` folder that is a link out of the files folder, and a disk that writes a copy
 * a few bytes at a time or not at all. Also how often a file shows: once per message, however many calls of the turn, or of
 * the work whose report a reply relays, named it.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** How the copy's writes behave (`short`: three bytes a call; `stuck`: none), and a step run after a file is opened. */
const disk = vi.hoisted(() => ({ writes: 'whole' as 'whole' | 'short' | 'stuck', afterOpen: undefined as undefined | ((count: number) => void), opened: 0 }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  const { constants: fsConstants } = await import('node:fs')
  const open = (async (path: string, flags?: number | string, mode?: number) => {
    const handle = await real.open(path, flags as number, mode)
    if (typeof flags !== 'number' || !(flags & fsConstants.O_CREAT) || disk.writes === 'whole') return handle
    const write = handle.write.bind(handle) as (buffer: Buffer, offset: number, length: number) => Promise<{ bytesWritten: number }>
    return Object.assign(handle, {
      write: async (buffer: Buffer, offset = 0, length = buffer.length - offset) =>
        disk.writes === 'stuck' ? { bytesWritten: 0, buffer } : write(buffer, offset, Math.min(3, length))
    })
  }) as typeof real.open
  return { ...real, open, default: { ...real, open } }
})
vi.mock('../../src/mms/bots/files/BotFileAccess', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/mms/bots/files/BotFileAccess')>()
  return {
    ...real,
    openReadChecked: async (...args: Parameters<typeof real.openReadChecked>) => {
      const opened = await real.openReadChecked(...args)
      disk.afterOpen?.(++disk.opened)
      return opened
    }
  }
})

import { keepToolImages, resetToolImages, takeToolImages } from '../../src/mms/bots/chat/toolImages'
import { readBotFilePage } from '../../src/mms/bridge/remote/botFiles'
import { remoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import { MAX_BOT_HANDED_FILE_BYTES } from '../../src/mms/handedFiles/botAttach'
import { handedFileTools } from '../../src/mms/run/mcp/appTools/handedFiles'
import type { AppToolTurn, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

let f: BotFixture
let outside: string

beforeEach(() => {
  f = botFixture()
  outside = mkdtempSync(join(tmpdir(), 'mousse-bot-handed-'))
  resetToolImages()
  disk.writes = 'whole'
  disk.afterOpen = undefined
  disk.opened = 0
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

  it('refuses a file whose room was taken by pictures while it was copied, and removes its copy', async () => {
    const { bot } = await chatTurn()
    keepToolImages({ activationId: bot.activationId, filesFolder: filesOf(), source: 'tool', images: Array.from({ length: 4 }, () => ({ data: PNG })) })
    const early = Array.from({ length: 4 }, (_, index) => {
      const path = join(bot.workspace!.scratch, `early${index}.txt`)
      writeFileSync(path, 'x')
      return { path }
    })
    await attach(bot, early)
    const a = join(bot.workspace!.scratch, 'a.txt')
    const b = join(bot.workspace!.scratch, 'b.txt')
    writeFileSync(a, 'a')
    writeFileSync(b, 'b')
    // Both pass the first look at the room (two left); a picture arrives once the second file is open.
    disk.opened = 0
    disk.afterOpen = (count) => { if (count === 2) keepToolImages({ activationId: bot.activationId, filesFolder: filesOf(), source: 'tool', images: [{ data: PNG }] }) }
    const { answer } = await attach(bot, [{ path: a }, { path: b }])
    expect(answer.attached.map((file: { name: string }) => file.name)).toEqual(['a.txt'])
    expect(answer.refused).toEqual([{ path: b, reason: 'Your next message already holds 10 files.' }])
    expect(readdirSync(join(filesOf(), 'sent', day()))).not.toContain('b.txt')
    expect(takeToolImages(bot.activationId)).toHaveLength(10)
  })

  it('copies nothing into a sent folder that leads out of the files folder', async () => {
    const { bot } = await chatTurn()
    symlinkSync(outside, join(filesOf(), 'sent'), 'junction')
    const made = join(bot.workspace!.scratch, 'report.csv')
    writeFileSync(made, 'a,b\n')
    const { refusal } = await attach(bot, [{ path: made }])
    expect(refusal).toContain('sent folder leads outside it')
    expect(readdirSync(outside)).toEqual([])
  })

  it('writes the whole copy when the disk takes a few bytes at a time', async () => {
    const { bot } = await chatTurn()
    disk.writes = 'short'
    const made = join(bot.workspace!.scratch, 'notes.txt')
    writeFileSync(made, 'all of these words arrive')
    await attach(bot, [{ path: made }])
    expect(readFileSync(join(filesOf(), 'sent', day(), 'notes.txt'), 'utf8')).toBe('all of these words arrive')
  })

  it('refuses a copy the disk stops writing, and leaves no part of it', async () => {
    const { bot } = await chatTurn()
    disk.writes = 'stuck'
    const made = join(bot.workspace!.scratch, 'notes.txt')
    writeFileSync(made, 'never written')
    const { refusal } = await attach(bot, [{ path: made }])
    expect(refusal).toContain('could not be saved in your files folder')
    expect(readdirSync(join(filesOf(), 'sent', day()))).toEqual([])
  })

  it('refuses a scratch file an earlier call copied, and still takes another file of the same name', async () => {
    const { bot } = await chatTurn()
    mkdirSync(join(bot.workspace!.scratch, 'b'))
    const first = join(bot.workspace!.scratch, 'report.csv')
    const other = join(bot.workspace!.scratch, 'b', 'report.csv')
    writeFileSync(first, 'one')
    writeFileSync(other, 'two')
    expect((await attach(bot, [{ path: first }])).answer.attached).toHaveLength(1)
    expect((await attach(bot, [{ path: first }])).refusal).toContain('already attached')
    expect((await attach(bot, [{ path: other }])).answer.attached).toHaveLength(1)
    expect(readdirSync(join(filesOf(), 'sent', day())).sort()).toEqual(['report (2).csv', 'report.csv'])
    expect(takeToolImages(bot.activationId).map((file) => file.name)).toEqual(['report.csv', 'report (2).csv'])
  })

  it('shows the files a relayed reply hands, once each, not every file its work handed on the way', async () => {
    // As seen in a real chat: work attached a note and the RFQ, a steering note had it attach the renamed note and the RFQ
    // again, and the chat turn relaying its report attached the renamed note and the RFQ too. The reply showed all six.
    const { botId, payload, bot } = await chatTurn()
    const [note, study, rfq] = ['Selection.pdf', 'study.pdf', 'rfq.pdf'].map((name) => {
      writeFileSync(join(filesOf(), name), '%PDF-1.4\n')
      return join(filesOf(), name)
    })
    const work = { ...bot, activationId: 'act_work' } as BotAuthority
    expect((await attach(work, [{ path: note }, { path: rfq }])).answer.attached).toHaveLength(2)
    const steered = (await attach(work, [{ path: study }, { path: rfq }])).answer
    expect(steered.attached.map((file: { name: string }) => file.name)).toEqual(['study.pdf'])
    expect(steered.refused).toEqual([{ path: rfq, reason: 'That file is already attached.' }])
    keepToolImages({ activationId: 'act_work', filesFolder: filesOf(), source: 'browser', images: [{ data: PNG }] })
    expect((await attach(bot, [{ path: study }, { path: rfq }])).answer.attached).toHaveLength(2)

    const reply = f.bots.chat.post({
      botId, author: 'bot', kind: 'text', text: 'Here is the new RFQ.', activationId: bot.activationId, threadId: payload.threadId,
      workMedia: { activationId: 'act_work', threadId: 'work-thread', result: 'Rebuilt the RFQ.' }
    })
    // The work's screenshot still shows; its handed files gave way to the ones the reply chose.
    expect(reply.attachments?.map((file) => file.name)).toEqual(['study.pdf', 'rfq.pdf', expect.stringMatching(/^browser.*\.png$/)])
    expect(takeToolImages('act_work')).toEqual([])
  })

  it('shows the work\'s files, once each, under a relayed reply that hands none', async () => {
    const { botId, payload, bot } = await chatTurn()
    const pdf = join(filesOf(), 'rfq.pdf')
    writeFileSync(pdf, '%PDF-1.4\n')
    await attach({ ...bot, activationId: 'act_work' } as BotAuthority, [{ path: pdf }])
    const reply = f.bots.chat.post({
      botId, author: 'bot', kind: 'text', text: 'Here is the new RFQ.', activationId: bot.activationId, threadId: payload.threadId,
      workMedia: { activationId: 'act_work', threadId: 'work-thread', result: 'Rebuilt the RFQ.' }
    })
    expect(reply.attachments).toEqual([{ name: 'rfq.pdf', path: pdf }])
  })

  it('refuses a file an earlier call of the turn attached, and the reply shows it once', async () => {
    const { botId, payload, bot } = await chatTurn()
    const pdf = join(filesOf(), 'rfq.pdf')
    writeFileSync(pdf, '%PDF-1.4\n')
    expect((await attach(bot, [{ path: pdf }])).answer.attached).toHaveLength(1)
    const again = await attach(bot, [{ path: pdf }])
    expect(again.refusal).toContain('already attached')

    await finish(f, payload, 'completed', { text: 'Here it is.' })
    const reply = chatOf(f, botId).filter((message) => message.author === 'bot').at(-1)!
    expect(reply.attachments).toEqual([{ name: 'rfq.pdf', path: pdf }])
  })
})
