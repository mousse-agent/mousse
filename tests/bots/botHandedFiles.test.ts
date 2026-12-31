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

import { linkedFiles } from '../../src/mms/bots/chat/linkedFiles'
import { liveFileLinks } from '../../src/shared/bots/personal/fileLinks'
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
import { botFixture, chatOf, createBot, finish, showUpdatesAtOnce, start, type BotFixture } from './botFixture'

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
describe('a file linked in the bot’s message', () => {
  // The words the owner reads, and what the message carries. Files there: plan.md, `my plan.md`, trips/kyoto.md.
  it.each<[string, string, string[]]>([
    ['Here: [plan.md](plan.md).', 'Here: plan.md.', ['plan.md']],
    ['[The plan](<my plan.md>) and [again](my%20plan.md)', 'The plan and again', ['my plan.md']],
    ['[kyoto](my plan.md), [trip](./trips/kyoto.md)', 'kyoto, trip', ['my plan.md', 'trips/kyoto.md']],
    ['Full path: [plan]({folder}/plan.md)', 'Full path: plan', ['plan.md']],
    // It should be there and is not: carried as missing, so the message can say so.
    ['[gone](gone.md)', 'gone', ['gone.md']],
    ['[gone]({folder}/no-such-folder/gone.md)', 'gone', ['no-such-folder/gone.md']],
    // Not the bot's to hand over, or no hand-over at all.
    ['[site](https://example.com/plan.md) [a](#plan) [mail](mailto:a@b.c)', '[site](https://example.com/plan.md) [a](#plan) [mail](mailto:a@b.c)', []],
    ['[code](src/mms/app.ts) [up](../plan.md) [etc](/etc/passwd) [dir](trips)', '[code](src/mms/app.ts) [up](../plan.md) [etc](/etc/passwd) [dir](trips)', []],
    ['`[plan.md](plan.md)`\n```\n[plan.md](plan.md)\n```\n![pic](plan.md)', '`[plan.md](plan.md)`\n```\n[plan.md](plan.md)\n```\n![pic](plan.md)', []]
  ])('%s', (written, shown, names) => {
    const folder = join(outside, 'files')
    mkdirSync(join(folder, 'trips'), { recursive: true })
    for (const name of ['plan.md', 'my plan.md', 'trips/kyoto.md']) writeFileSync(join(folder, name), 'x')
    const linked = linkedFiles(written.replace('{folder}', folder), folder, 10)
    expect(linked.text).toBe(shown)
    expect(linked.files.map((file) => [file.path, Boolean(file.fileId)])).toEqual(names.map((name) => [join(folder, name), !name.endsWith('gone.md')]))
    // The owner reads the same words as it writes them, also from another computer; only the app that posts them can tell
    // that a file's path leads nowhere.
    for (const id of ['pip', 'nod_11111111111111111111111111:pip'])
      expect(liveFileLinks(written.replace('{folder}', '/data/bots/files/pip'), id)).toBe(shown.replace('[code](src/mms/app.ts)', 'code'))
  })
})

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
    showUpdatesAtOnce()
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

  it.each([[true, 'done'], [false, 'building']] as const)('goes with a report that only links it (there: %s)', async (there, ends) => {
    const worker = await start(f, workId)
    if (there) own('sheet.csv')
    mkdirSync(filesOf(), { recursive: true })
    await finish(f, worker.payload, 'completed', { text: 'Here is [sheet.csv](sheet.csv).\n[ASK_COMPLETE]' })
    expect(said().map((message) => message.text)).toEqual([there ? 'Here is sheet.csv.' : `${LOST_FILE_LINE}\n\nHere is sheet.csv.`])
    expect(delivered()).toEqual([there ? ['sheet.csv'] : []])
    expect(state()).toBe(ends)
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

  /**
   * The chat turn closes a request itself (`item_save`) and its file is gone before the owner has it. Inputs: how the file
   * and the request belong together (its link, the only request the turn still held, nothing); what else the turn closed or
   * left open; what changed the request after it was closed; and how the turn ended (its reply, only [SILENT], a failure,
   * Stop, a restart before the reply).
   */
  describe('and closed by the chat turn itself', () => {
    const NOTICE = 'Not final: I couldn’t deliver an attachment.'
    const at = (id: string) => botItem(memory, botId, id)
    const save = async (turn: Turn, args: Record<string, unknown>) => {
      const result = await call(turn, 'item_save', args)
      expect(result.isError, result.text).toBe(false)
    }
    const resume = async (turn: Turn) => {
      const id = turn.payload.activationId
      return start(f, id, f.store.lastMainDispatch(id)!.n)
    }
    const replies = (turn: Turn) => chatOf(f, botId).filter((message) => message.activationId === turn.payload.activationId && message.author === 'bot' && message.kind === 'text')
    const names = (turn: Turn) => replies(turn).map((message) => (message.attachments ?? []).map((file) => file.name))
    /** A second message of the owner's, whose turn saves `texts` and hands none of them to work. */
    const ask = async (texts: string[]) => {
      await finish(f, chat.payload, 'completed', { text: 'On it.' })
      const { message } = await f.bots.service.chatSend({ botId, text: texts.join(' '), clientRequestId: randomUUID() })
      memory.append({ botId, activationId: message.activationId!, kind: 'owner_msg', lane: 'chat', who: 'owner', sourceKey: `bm:${message.id}`, text: message.text })
      const turn = await start(f, message.activationId!)
      const saved = await call(turn, 'asks_save', { asks: texts })
      expect(saved.isError, saved.text).toBe(false)
      return { turn, messageId: message.id, items: (JSON.parse(saved.text).asks as Array<{ item: string }>).map((entry) => entry.item) }
    }

    it.each([false, true])('opens the request again as it was, and says so once (restart before the reply: %s)', async (restart) => {
      const path = own('shops.csv')
      await save(chat, { id: other.item, state: 'building', note: 'Six shops so far.' })
      await attachFile(chat, path)
      await attachFile(chat, own('map.txt'))
      await save(chat, { id: other.item, state: 'done' })
      rmSync(path)
      if (restart) await crash()
      const turn = restart ? await resume(chat) : chat
      await finish(f, turn.payload, 'completed', { text: 'Here it is.' })
      expect(at(other.item)).toMatchObject({ state: 'building', note: 'Six shops so far.' })
      expect(at(other.item)!.closedAt).toBeUndefined()
      expect(replies(chat).map((message) => message.text)).toEqual([`${NOTICE} Still open: “Send me the list of shops.”\n\nHere it is.`])
      expect(names(chat)).toEqual([['map.txt']])
      expect(state()).toBe('building')
      await crash()
      expect(replies(chat)).toHaveLength(1)
      expect(at(other.item)!.state).toBe('building')
      // The bot reads why in its next turn, and can close it once the file is there.
      const { message } = await f.bots.service.chatSend({ botId, text: 'And?', clientRequestId: randomUUID() })
      const later = await start(f, message.activationId!)
      expect((await call(later, 'item_list', {})).text).toContain('an attachment for it never reached your owner')
      await attachFile(later, own('shops.csv'))
      await save(later, { id: other.item, state: 'done' })
      await finish(f, later.payload, 'completed', { text: 'Here it is.' })
      expect(names(later)).toEqual([['shops.csv']])
      expect(at(other.item)!.state).toBe('done')
    })

    it.each<[string, { links?: [number, string][]; done: number[]; lost: string[]; opened: number[] }]>([
      ['the one the lost file is linked to, of two', { links: [[0, 'a.csv'], [1, 'b.csv']], done: [0, 1], lost: ['b.csv'], opened: [1] }],
      ['the exact link when two names differ by a space', { links: [[0, 'new map.csv'], [1, 'new  map.csv']], done: [0, 1], lost: ['new  map.csv'], opened: [1] }],
      ['both, when each lost its own', { links: [[0, 'a.csv'], [1, 'b.csv']], done: [0, 1], lost: ['a.csv', 'b.csv'], opened: [0, 1] }],
      ['none of two when nothing says whose the file was', { done: [0, 1], lost: ['b.csv'], opened: [] }],
      ['none while another request of the message is still open', { done: [0], lost: ['b.csv'], opened: [] }],
      ['none when the file is linked to the one still open', { links: [[1, 'b.csv']], done: [0], lost: ['b.csv'], opened: [] }],
      ['the one that is linked, never the other for the file nobody linked', { links: [[0, 'a.csv']], done: [0, 1], lost: ['a.csv', 'b.csv'], opened: [0] }],
      ['none when every file arrives', { links: [[0, 'a.csv']], done: [0, 1], lost: [], opened: [] }]
    ])('several requests: opens %s', async (_name, { links = [], done, lost, opened }) => {
      const { turn, items } = await ask(['Send me the prices.', 'Send me the map.'])
      const files = [...new Set([...links.map(([, name]) => name), 'a.csv', 'b.csv'])].sort()
      for (const name of files) await attachFile(turn, own(name))
      for (const [n, name] of links) await save(turn, { id: items[n]!, links: [join(filesOf(), name)] })
      for (const n of done) await save(turn, { id: items[n]!, state: 'done' })
      for (const name of lost) rmSync(join(filesOf(), name))
      await crash()
      await finish(f, (await resume(turn)).payload, 'completed', { text: 'Both are here.' })
      expect(items.map((id) => at(id)!.state)).toEqual(items.map((_, n) => done.includes(n) && !opened.includes(n) ? 'done' : 'todo'))
      expect(names(turn)).toEqual([files.filter((name) => !lost.includes(name))])
      // The owner hears of a lost file either way, and reads only what Mousse knows to be open.
      const [reply] = replies(turn).map((message) => message.text)
      expect(reply!.startsWith(NOTICE)).toBe(lost.length > 0)
      expect(['Send me the prices.', 'Send me the map.'].map((text) => reply!.includes(`“${text}”`))).toEqual([opened.includes(0), opened.includes(1)])
    })

    it('links the delivered copy without keeping the scratch path and reopens only its request', async () => {
      const { turn, items } = await ask(['Send me the prices.', 'Give me the hours.'])
      const source = join(turn.prepared.authority.workspace!.scratch, 'prices.csv')
      writeFileSync(source, '1,2')
      await attachFile(turn, source)
      await save(turn, { id: items[0], state: 'done', links: [source] })
      await save(turn, { id: items[1], state: 'done' })
      const relative = `sent/${day()}/prices.csv`
      expect(at(items[0]!)!.links).toEqual([`files/${relative}`])
      rmSync(join(filesOf(), relative))
      await crash()
      await finish(f, (await resume(turn)).payload, 'completed', { text: 'Open all day. Here are the prices.' })
      expect(items.map((id) => at(id)!.state)).toEqual(['todo', 'done'])
    })

    it('does not assign an unlinked file from a joined message to an earlier request', async () => {
      await save(chat, { id: other.item, state: 'done' })
      await f.bots.service.chatSend({ botId, text: 'Separately, send a street map.', clientRequestId: randomUUID() })
      await finish(f, chat.payload, 'completed', { text: 'The shops are listed above.' })
      const turn = await resume(chat)
      const path = own('map.txt')
      await attachFile(turn, path)
      rmSync(path)
      await finish(f, turn.payload, 'completed', { text: 'Here is the street map.' })
      expect(replies(chat).map((message) => message.text.includes(NOTICE))).toEqual([false, true])
      expect(at(other.item)!.state).toBe('done')
    })

    it('leaves an earlier request the turn closed on the way alone', async () => {
      const { turn, items } = await ask(['Send me the prices.'])
      const path = own('prices.csv')
      await attachFile(turn, path)
      await save(turn, { id: other.item, state: 'done' })
      await save(turn, { id: items[0]!, state: 'done', links: [path] })
      rmSync(path)
      await finish(f, turn.payload, 'completed', { text: 'Here.' })
      expect([at(items[0]!)!.state, at(other.item)!.state]).toEqual(['todo', 'done'])
    })

    it('keeps the new wording the turn gave the request after closing it', async () => {
      const path = own('shops.csv')
      await attachFile(chat, path)
      await save(chat, { id: other.item, state: 'done' })
      await save(chat, { id: other.item, text: 'Send me the shops in Oslo.' })
      rmSync(path)
      await finish(f, chat.payload, 'completed', { text: 'Here it is.' })
      expect(at(other.item)).toMatchObject({ state: 'todo', text: 'Send me the shops in Oslo.' })
    })

    it('a missing file cannot revive an item that was already dropped', async () => {
      const path = own('shops.csv')
      await save(chat, { id: other.item, state: 'dropped' })
      await attachFile(chat, path)
      await save(chat, { id: other.item, state: 'done', links: [path] })
      rmSync(path)
      await finish(f, chat.payload, 'completed', { text: 'Here it is.' })
      expect(at(other.item)!.closedAt).toBeDefined()
      expect(replies(chat)[0]!.text).toContain(NOTICE)
    })

    it('leaves the request as another turn settled it after it was closed', async () => {
      const path = own('shops.csv')
      await attachFile(chat, path)
      await save(chat, { id: other.item, state: 'done' })
      await save(await start(f, workId), { ask: other.ask, state: 'done', note: 'The shops are in the sheet.' })
      rmSync(path)
      await finish(f, chat.payload, 'completed', { text: 'Here it is.' })
      expect(at(other.item)).toMatchObject({ state: 'done', note: 'The shops are in the sheet.' })
      expect(replies(chat)[0]!.text).toBe(`${NOTICE}\n\nHere it is.`)
    })

    it('opens the request with the reply that says so, never without it', async () => {
      const path = own('shops.csv')
      await attachFile(chat, path)
      await save(chat, { id: other.item, state: 'done' })
      rmSync(path)
      vi.spyOn(f.store, 'insertMessage').mockImplementationOnce(() => { throw new Error('disk full') })
      await finish(f, chat.payload, 'completed', { text: 'Here it is.' })
      expect([replies(chat).length, at(other.item)!.state]).toEqual([0, 'done'])
      await crash()
      expect(replies(chat).map((message) => message.text.startsWith(NOTICE))).toEqual([true])
      expect(at(other.item)!.state).toBe('todo')
    })

    it('decides at the last reply of the turn: a file put back while the owner wrote more arrives', async () => {
      const path = own('shops.csv')
      await attachFile(chat, path)
      await save(chat, { id: other.item, state: 'done' })
      rmSync(path)
      await f.bots.service.chatSend({ botId, text: 'Also the opening hours.', clientRequestId: randomUUID() })
      await finish(f, chat.payload, 'completed', { text: 'Here it is.' })
      expect([names(chat), at(other.item)!.state]).toEqual([[[]], 'done'])
      const turn = await resume(chat)
      own('shops.csv')
      await finish(f, turn.payload, 'completed', { text: 'Here it is, with the hours.' })
      expect(replies(chat).map((message) => message.text)).toEqual(['Here it is.', 'Here it is, with the hours.'])
      expect(names(chat)).toEqual([[], ['shops.csv']])
      expect(at(other.item)!.state).toBe('done')
    })

    it.each(['failed', 'stopped', 'stopped, then a restart'])('a turn that %s before its reply leaves the request open', async (end) => {
      await attachFile(chat, own('shops.csv'))
      await save(chat, { id: other.item, state: 'done' })
      if (end === 'failed') await finish(f, chat.payload, 'failed')
      else {
        await f.bots.stop(chat.payload.activationId, 'local')
        if (end === 'stopped') await finish(f, chat.payload, 'interrupted')
        else await crash()
      }
      expect(at(other.item)!.state).toBe('todo')
      expect(names(chat).flat()).toEqual([])
      expect(f.store.waitingFiles(botId, chat.payload.activationId)).toEqual([])
    })

    it('a reply of only [SILENT] cannot hide the lost file', async () => {
      const path = own('shops.csv')
      await attachFile(chat, path)
      await save(chat, { id: other.item, state: 'done' })
      rmSync(path)
      await finish(f, chat.payload, 'completed', { text: '[SILENT]' })
      expect(replies(chat)[0]!.text).toContain(NOTICE)
      expect(f.store.waitingFiles(botId, chat.payload.activationId)).toEqual([])
      expect(at(other.item)!.state).toBe('todo')
    })

    it('a background turn that ends without a message leaves the request it closed open', async () => {
      f.bots.tools.wakes!.add(botId, chat.payload.activationId, { brief: 'Send the list.', dueAt: new Date(f.clock.now + 60 * 60_000).toISOString() })
      await finish(f, chat.payload, 'completed', { text: 'Later.' })
      f.clock.now += 2 * 60 * 60_000
      await f.bots.deliverDueReminders()
      const id = f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith('wake:'))!.id
      const turn = await start(f, id)
      const path = own('shops.csv')
      await attachFile(turn, path)
      await save(turn, { ask: other.ask, state: 'done', links: [path] })
      expect(at(other.item)!.state).toBe('done')
      await finish(f, turn.payload, 'completed', { text: '[SILENT]' })
      expect(replies(turn)).toEqual([])
      expect(at(other.item)!.state).toBe('todo')
    })

    it('keeps credential-shaped names out of saved links even when the file was attached', async () => {
      const path = own('aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW0xYz.csv')
      const link = { id: other.item, links: [path] }
      expect((await call(chat, 'item_save', link)).text).toContain('looks like a password, key or token')
      await attachFile(chat, path)
      expect((await call(chat, 'item_save', link)).isError).toBe(true)
      expect(at(other.item)!.links).toEqual([])
    })

    it('a Forget of the request before the reply never brings it back', async () => {
      const { turn, messageId, items } = await ask(['Send me the map of Oslo.'])
      const path = own('map.csv')
      await attachFile(turn, path)
      await save(turn, { id: items[0]!, state: 'done' })
      const seq = memory.db.statement('SELECT seq FROM bot_journal WHERE source_key = ?').get(`bm:${messageId}`)!.seq
      expect(memory.forget(botId, { refs: [`j${seq}`], by: 'owner_ui' })).not.toHaveProperty('error')
      rmSync(path)
      await crash()
      expect(at(items[0]!)).toBeUndefined()
      expect(JSON.stringify(chatOf(f, botId).filter((message) => message.author === 'bot'))).not.toContain('Oslo')
    })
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
