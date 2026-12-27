/**
 * `files_attach` in a bot's turn (docs/plans/handed-files.md, slice 2): every file a bot hands its owner lives in its files
 * folder and shows under its next message, where another device reads it by its place there (`bots.chat.file`).
 * Inputs: a file already in the files folder, one in the turn's scratch folder, two of the same name, one outside every
 * folder the bot may read, a folder, a file over the size limit, more files than one message holds (also once pictures
 * arrive while files are copied), a `sent` folder that is a link out of the files folder, and a disk that writes a copy
 * a few bytes at a time or not at all. Also how often a file shows: once per message, however many calls of the turn, or of
 * the work whose report a reply relays, named it.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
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

import { keepToolImages } from '../../src/mms/bots/chat/toolImages'
import { readBotFilePage } from '../../src/mms/bridge/remote/botFiles'
import { remoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import { MAX_BOT_HANDED_FILE_BYTES } from '../../src/mms/handedFiles/botAttach'
import { callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { handedFileTools } from '../../src/mms/run/mcp/appTools/handedFiles'
import type { AppToolTurn, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import { LOST_FILE_LINE } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItem } from '../../src/mms/bots/memory/items'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from './botFixture'

let f: BotFixture
let outside: string

beforeEach(() => {
  f = botFixture()
  outside = mkdtempSync(join(tmpdir(), 'mousse-bot-handed-'))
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

  it('copies nothing into a sent folder that leads out of the files folder', async () => {
    const { bot } = await chatTurn()
    symlinkSync(outside, join(filesOf(), 'sent'), 'junction')
    const made = join(bot.workspace!.scratch, 'report.csv')
    writeFileSync(made, 'a,b\n')
    const { refusal } = await attach(bot, [{ path: made }])
    expect(refusal).toContain('sent folder leads outside it')
    expect(readdirSync(outside)).toEqual([])
  })

  it('promises nothing and removes only its own copies if the list cannot be saved', async () => {
    const { bot } = await chatTurn()
    const own = join(filesOf(), 'original.txt')
    const made = join(bot.workspace!.scratch, 'copy.txt')
    writeFileSync(own, 'original')
    writeFileSync(made, 'copy')
    vi.spyOn(f.store, 'keepWaitingFiles').mockImplementationOnce(() => { throw new Error('disk full') })
    const { refusal } = await attach(bot, [{ path: own }, { path: made }])
    expect(refusal).toContain('Nothing was attached')
    expect(readFileSync(own, 'utf8')).toBe('original')
    expect(readdirSync(join(filesOf(), 'sent', day()))).toEqual([])
    expect(bot.waitingFiles!.read()).toEqual([])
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
})

/**
 * A saved request whose work hands its owner a file with the real tool. Between the call, which says the owner sees it, and
 * the message that carries it: a restart, a long wait, a stop of the turn, a message in between, a failed write of the
 * message, and the file moved away. Attempts that failed and said so are the work's to report.
 */
describe('a file handed for a saved request', () => {
  const DONE = 'Here is the comparison.\n[ASK_COMPLETE]'
  type Turn = Awaited<ReturnType<typeof start>>
  let botId: string
  let memory: BotMemoryStore
  let item: string
  let chat: Turn & { messageId: string }
  let workId: string
  let other: { ask: string; item: string }

  const call = async ({ payload, prepared }: Turn, name: string, args: Record<string, unknown>) => {
    const app = appToolRegistry(f.runs, fakeAppToolHost({ botRole: () => 'home' }).host, {
      bots: () => ({ host: f.bots.tools, models: { pickable: async () => [] } }),
      botMemory: { memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks }
    })
    app.turns.register(appTurn({ threadId: payload.threadId, runId: payload.runId, bot: prepared.authority }))
    const result = await app.registry.call(name, args, app.request({ threadId: payload.threadId, runId: payload.runId, toolCallId: `mcp:${randomUUID()}` }))
    return { isError: result.isError === true, text: result.text }
  }
  const attachFile = async (turn: Turn, path: string) => {
    const result = await call(turn, 'files_attach', { files: [{ path }] })
    expect(result.isError, result.text).toBe(false)
    expect(result.text).toContain('Your owner sees these under your next message')
  }
  const own = (name: string, text = 'a,b\n') => {
    const path = join(filesOf(), name)
    mkdirSync(filesOf(), { recursive: true })
    writeFileSync(path, text)
    return path
  }
  /** A crash, after which this process holds nothing. */
  const crash = async () => {
    await f.restart({ crashed: true })
  }
  const next = () => start(f, workId, f.store.lastMainDispatch(workId)!.n)
  const said = () => chatOf(f, botId).filter((message) => message.author === 'bot' && message.activationId === workId && message.kind !== 'error')
  const delivered = () => said().map((message) => (message.attachments ?? []).map((file) => file.name))
  const state = () => botItem(memory, botId, item)!.state

  beforeEach(async () => {
    memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
    // Recovery reads the memory in the database it opened, as in the app.
    Object.defineProperty(f.host, 'ownerAskMemory', { configurable: true, get: () => {
      if (memory.db !== f.host.store.db) memory = new BotMemoryStore({ db: f.host.store.db, clock: () => f.clock.now })
      return memory
    } })
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', reply: 'Hi.' })).botId
    const { message } = await f.bots.service.chatSend({ botId, text: 'Compare three vacuums and send me the sheet.', clientRequestId: randomUUID() })
    memory.append({ botId, activationId: message.activationId!, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: `bm:${message.id}`, text: message.text })
    const [saved, second] = f.bots.tools.ownerAsks!.save(botId, message.activationId!, [message.text, 'Send me the list of shops.'], memory)
    other = second!
    item = saved!.item
    chat = { ...(await start(f, message.activationId!)), messageId: message.id }
    const started = await call(chat, 'thread_create', { kind: 'subagent', ask: saved!.ask, title: 'Compare vacuums', brief: message.text })
    expect(started.isError, started.text).toBe(false)
    workId = JSON.parse(started.text).runId
    const files = chat.prepared.authority.workspace!.files!
    filesOf = () => files
  })

  it('goes with the report once, which closes the request, and never again after a restart', async () => {
    const worker = await start(f, workId)
    await attachFile(worker, own('sheet.csv'))
    await finish(f, worker.payload, 'completed', { text: DONE })
    expect(delivered()).toEqual([['sheet.csv']])
    expect(state()).toBe('done')
    await crash()
    expect(delivered()).toEqual([['sheet.csv']])
    expect(f.store.waitingFiles(botId, workId)).toEqual([])
  })

  it('still goes with the report when Mousse stopped before it, and is known as attached', async () => {
    const worker = await start(f, workId)
    const made = join(worker.prepared.authority.workspace!.scratch, 'made.csv')
    writeFileSync(made, 'a,b\n')
    await attachFile(worker, own('sheet.csv'))
    await attachFile(worker, made)
    await crash()
    await crash()
    const again = await next()
    // The work goes on from what it was told: attaching it once more adds nothing.
    expect((await call(again, 'files_attach', { files: [{ path: own('sheet.csv') }] })).text).toContain('already attached')
    await finish(f, again.payload, 'completed', { text: DONE })
    expect(delivered()).toEqual([['sheet.csv', 'made.csv']])
    expect(readdirSync(join(filesOf(), 'sent', day()))).toEqual(['made.csv'])
    expect(state()).toBe('done')
  })

  it('goes with the report when Mousse stopped after the turn ended and before its message was written', async () => {
    const worker = await start(f, workId)
    await attachFile(worker, own('sheet.csv'))
    f.runs.markTerminal(worker.payload.runId, 'completed')
    f.store.run('UPDATE bot_dispatches SET ended_at = ? WHERE activation_id = ?', f.store.now(), workId)
    f.store.moveActivation(workId, ['running'], 'done', { endReason: null, result: DONE })
    await crash()
    expect(delivered()).toEqual([['sheet.csv']])
    expect(state()).toBe('done')
  })

  it('stays for the message that is saved when an earlier one could not be', async () => {
    const worker = await start(f, workId)
    await attachFile(worker, own('sheet.csv'))
    const post = () => f.bots.chat.post({ botId, author: 'bot', kind: 'notice', text: 'So far.', activationId: workId, threadId: worker.payload.threadId, lane: 'run' })
    expect(() => f.store.db.transaction(() => { post(); throw new Error('disk full') })).toThrow('disk full')
    expect(delivered()).toEqual([])
    // An update carries it: the owner has it, so the report needs none, after a restart either.
    post()
    await crash()
    await finish(f, (await next()).payload, 'completed', { text: DONE })
    expect(delivered()).toEqual([['sheet.csv'], []])
    expect(state()).toBe('done')
  })

  it.each(['before', 'after'])('keeps the request open if the first of two files disappears %s attaching the second', async (when) => {
    const worker = await start(f, workId)
    const first = own('sheet.csv')
    const second = own('notes.txt')
    await attachFile(worker, first)
    if (when === 'before') rmSync(first)
    await attachFile(worker, second)
    if (when === 'after') rmSync(first)
    await crash()
    await finish(f, (await next()).payload, 'completed', { text: DONE })
    expect(state()).toBe('building')
    expect(delivered()).toEqual([['notes.txt']])
    expect(said()[0]!.text).toContain(LOST_FILE_LINE)
  })

  it('drops a file that became a link before delivery', async () => {
    const worker = await start(f, workId)
    const file = own('sheet.csv')
    await attachFile(worker, file)
    rmSync(file)
    symlinkSync(own('alternate.csv'), file)
    await finish(f, worker.payload, 'completed', { text: DONE })
    expect(delivered()).toEqual([[]])
    expect(state()).toBe('building')
  })

  it('a second attachment cannot overwrite the first if a connector returns a picture during the copy', async () => {
    const worker = await start(f, workId)
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString('base64')
    await attachFile(worker, own('sheet.csv'))
    disk.afterOpen = () => {
      const authority = worker.prepared.authority
      keepToolImages({ activationId: workId, filesFolder: filesOf(), waiting: authority.waitingFiles, source: 'figure', images: [{ data: png }] })
    }
    await attachFile(worker, own('notes.txt'))
    await crash()
    await finish(f, (await next()).payload, 'completed', { text: DONE })
    expect(delivered()).toEqual([['sheet.csv', expect.stringMatching(/\.png$/), 'notes.txt']])
    expect(state()).toBe('done')
  })

  it('an update cannot turn a missing file into a delivered one', async () => {
    const worker = await start(f, workId)
    const path = own('sheet.csv')
    await attachFile(worker, path)
    rmSync(path)
    f.bots.chat.post({ botId, author: 'bot', kind: 'notice', text: 'So far.', activationId: workId, threadId: worker.payload.threadId, lane: 'run' })
    await finish(f, worker.payload, 'completed', { text: DONE })
    expect(state()).toBe('building')
    expect(delivered()).toEqual([[], []])
  })

  it('a report that says it is done without the file that went missing is not final, and the request stays open', async () => {
    const worker = await start(f, workId)
    const path = own('sheet.csv')
    await attachFile(worker, path)
    renameSync(path, join(filesOf(), 'final.csv'))
    await finish(f, worker.payload, 'completed', { text: DONE })
    expect(said().map((message) => message.text)).toEqual([`${LOST_FILE_LINE}\n\nHere is the comparison.`])
    expect(state()).toBe('building')
    expect((await call(chat, 'item_list', {})).text).toContain('recheck it before you close it')
    expect(delivered()).toEqual([[]])
    // Nothing is sent back to the work by itself.
    expect(f.store.dispatches(workId)).toHaveLength(1)
    await crash()
    expect(said()).toHaveLength(1)
    expect(state()).toBe('building')
  })

  it.each<[string, string, (turn: Turn, path: string) => Promise<unknown>]>([
    ['it moved the file and attached it where it is now', 'final.csv', async (turn, path) => {
      renameSync(path, join(filesOf(), 'final.csv'))
      await attachFile(turn, join(filesOf(), 'final.csv'))
    }],
    ['it corrected the file in place', 'sheet.csv', async (_turn, path) => writeFileSync(path, 'a,b\n3,4\n')],
    ['a second file could not be attached', 'sheet.csv', async (turn) => expect((await call(turn, 'files_attach', { files: [{ path: join(filesOf(), 'none.csv') }] })).isError).toBe(true)]
  ])('closes the request when %s', async (_name, expected, then) => {
    const worker = await start(f, workId)
    const path = own('sheet.csv')
    await attachFile(worker, path)
    await then(worker, path)
    await finish(f, worker.payload, 'completed', { text: DONE })
    expect(said().map((message) => message.text)).toEqual(['Here is the comparison.'])
    expect(delivered()).toEqual([[expected]])
    expect(state()).toBe('done')
  })

  // The tool can't tell a file its owner needs from one the work could do without: the work was told, and answers for it.
  it('a file that was never attached holds nothing: only the report says whether it mattered', async () => {
    const worker = await start(f, workId)
    expect((await call(worker, 'files_attach', { files: [{ path: join(filesOf(), 'none.csv') }] })).isError).toBe(true)
    await finish(f, worker.payload, 'completed', { text: DONE })
    expect(delivered()).toEqual([[]])
    expect(state()).toBe('done')
  })

  it('a file missing from other work leaves this request alone', async () => {
    const path = own('shops.csv')
    await attachFile(chat, path)
    rmSync(path)
    const worker = await start(f, workId)
    await finish(f, worker.payload, 'completed', { text: DONE })
    expect(said().map((message) => message.text)).toEqual(['Here is the comparison.'])
    expect(state()).toBe('done')
  })

  it('a chat turn that attached it and closed the request itself still sends it after a restart', async () => {
    await attachFile(chat, own('shops.csv'))
    const closed = await call(chat, 'item_save', { id: other.item, state: 'done' })
    expect(closed.isError, closed.text).toBe(false)
    await crash()
    expect(botItem(memory, botId, other.item)!.state).toBe('done')
    const id = chat.payload.activationId
    await finish(f, (await start(f, id, f.store.lastMainDispatch(id)!.n)).payload, 'completed', { text: 'Here it is.' })
    expect(chatOf(f, botId).filter((message) => message.activationId === id && message.author === 'bot').flatMap((message) => message.attachments ?? []).map((file) => file.name)).toEqual(['shops.csv'])
  })

  it('a picture a connected tool returned survives a restart the same way', async () => {
    const worker = await start(f, workId)
    const tool = { server: 'srv', tool: 'shot', name: 'Shots__shot', providerName: 'Shots__shot', serverName: 'Shots', description: '', inputSchema: {} }
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString('base64')
    const { activationId, workspace, time, waitingFiles } = worker.prepared.authority
    const result = await callForBot({
      bot: { activationId, workspace, time, ...(waitingFiles ? { waitingFiles } : {}), mcpTools: [tool], check: () => ({ ok: true }) }, name: tool.name, args: {}, signal: new AbortController().signal,
      mcp: { call: async (_tool, _args, _signal, options) => ({ text: options.keepImages!([{ data: png, mimeType: 'image/png' }])! }) }
    })
    expect(result.text).toContain('Your owner sees this picture under your next message')
    await crash()
    await finish(f, (await next()).payload, 'completed', { text: DONE })
    expect(delivered()).toEqual([[expect.stringMatching(/\.png$/)]])
  })

  it.each(['the request', 'something else'])('is not sent after a Forget of %s ended the conversation it was made in', async (what) => {
    const worker = await start(f, workId)
    await attachFile(worker, own('sheet.csv'))
    const key = what === 'the request' ? `bm:${chat.messageId}` : 'elsewhere'
    if (what !== 'the request') memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: key, text: 'My sister lives in Oslo.' })
    const seq = memory.db.statement('SELECT seq FROM bot_journal WHERE source_key = ?').get(key)!.seq
    expect(memory.forget(botId, { refs: [`j${seq}`], by: 'owner_ui' })).not.toHaveProperty('error')
    // An old callback cannot put the forgotten name back, even before the next dispatch.
    expect(() => worker.prepared.authority.waitingFiles!.write([{ kind: 'file', name: 'sheet.csv', path: join(filesOf(), 'sheet.csv') }])).toThrow(/turn ended/)
    expect(JSON.stringify(f.store.waitingFiles(botId, workId))).not.toContain('sheet.csv')
    await crash()
    const row = f.store.activation(workId)!
    expect(row.status).toBe(what === 'the request' ? 'cancelled' : 'running')
    if (row.status === 'running') {
      await finish(f, (await next()).payload, 'completed', { text: DONE })
      expect(said().map((message) => message.text)).toEqual([`${LOST_FILE_LINE}\n\nHere is the comparison.`])
      expect(state()).toBe('building')
    }
    expect(delivered().flat()).toEqual([])
    expect(JSON.stringify(f.store.waitingFiles(botId, workId))).not.toContain('sheet.csv')
  })
})
