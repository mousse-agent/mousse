/**
 * What a bot is asked and says in a chat Group is on disk only as the OS vault encrypted it, from this version on. What
 * an earlier version wrote stays as it is: read as before, and never written again. Over the real bot engine and a real
 * `bots.db`; every file of the profile is searched for the words, byte by byte.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createProfileBotMemory } from '../../../src/mms/bots/memory/profileMemory'
import { GROUP_WORDS_LOST } from '../../../src/mms/bots/store/BotStore'
import { GroupWordsUnreadable } from '../../../src/mms/bots/store/groupWords'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { questionAsksOf } from '../../../src/shared/bots/personal/questions'
import { osVault } from '../../fixtures/osVault'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

const hex = (c: string) => c.repeat(32)
const ASKED = 'canary-asked'
const RECENT = 'canary-recent'
const ANSWER = 'canary-answer'
const QUESTION = 'canary-question'
const words = [ASKED, RECENT, ANSWER, QUESTION]
type VaultState = { answers?: boolean; protects?: boolean }

let f: BotFixture
let bot: string
let state: VaultState
const from = { node: `group-${hex('a')}`, botId: hex('e'), name: 'A Group member', chain: 0 }
const messageId = (n: string) => `${hex('b')}-${hex(n)}`

async function open(vault: VaultState = {}) {
  state = vault
  const codec = osVault(state)
  f = botFixture({ codec: () => codec })
  await f.bots.reconcileOnStartup()
  bot = (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId
}
afterEach(() => f.close())

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path] })
/** Every file of the profile that holds one of `of`, `-wal` files included. */
const onDisk = (of = words) => files(f.profile).filter((path) => { const bytes = readFileSync(path); return of.some((word) => bytes.includes(word)) })
const running = () => f.store.laneActivations(bot, 'chat', ['running'])[0]!
const mention = (n = '1') => f.bots.receiveBotMessage({ botId: bot, from, message: `Earlier: ${RECENT}. Now: ${ASKED}`, messageId: messageId(n), device: { limit: 'ask' }, origin: 'webhook' })
async function begin(n = '1') {
  await mention(n)
  await flush()
  const row = running()
  return { row, ...(await start(f, row.id)) }
}
/** The Group bridge's side: it asks again after a restart, and reads what was said. */
const turns = () => engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 })
const asking = (n = '1') => ({ mousseBotId: bot, groupBotId: hex('b'), groupId: hex('a'), channelId: hex('c'), messageId: hex(n), memberId: hex('e'), text: `Now: ${ASKED}` })

describe('a new Group turn', () => {
  it('leaves no words readable on disk, while it runs, once it answered and after a restart', async () => {
    await open()
    const { row, payload, prepared } = await begin()
    expect(prepared.prompt).toContain(ASKED)
    expect(onDisk()).toEqual([])
    const asks = questionAsksOf({ question: `${QUESTION}?`, choices: ['Yes', 'No'] })
    if ('problem' in asks) throw new Error(asks.problem)
    expect(f.bots.askOwner(bot, row.id, asks)).toMatchObject({ asked: true })
    // A chip of a tool it used, quoting the question.
    f.chips.set(`${row.id}:d1`, [{ kind: 'tool', label: `Searched for ${ASKED}` } as never])
    await finish(f, payload, 'completed', { text: `It is ${ANSWER}` })
    await flush()
    expect(onDisk()).toEqual([])
    await f.restart()
    expect(turns().said!(asking())).toMatchObject({ reply: `It is ${ANSWER}`, question: { question: `${QUESTION}?` } })
    expect(f.store.activation(row.id)).toMatchObject({ trigger: { input: expect.stringContaining(ASKED) }, result: `It is ${ANSWER}` })
    expect(f.store.dispatch(row.id, 1)!.prompt.text).toContain(RECENT)
    expect(onDisk()).toEqual([])
  })

  it('does so without an OS vault too: its words are in memory only', async () => {
    await open({ protects: false })
    const { payload, prepared } = await begin()
    expect(prepared.prompt).toContain(ASKED)
    await finish(f, payload, 'completed', { text: `It is ${ANSWER}` })
    await flush()
    expect(turns().said!(asking())).toEqual({ reply: `It is ${ANSWER}` })
    expect(onDisk()).toEqual([])
  })

  it('goes on when the vault goes away while it is at work', async () => {
    await open()
    const { payload } = await begin()
    state.answers = false
    await finish(f, payload, 'completed', { text: `It is ${ANSWER}` })
    await flush()
    expect(turns().said!(asking())).toEqual({ reply: `It is ${ANSWER}` })
    expect(onDisk()).toEqual([])
  })

  it('says it brings its message again when it carries on after a restart, on a thread that keeps no words', async () => {
    await open()
    const { row, prepared } = await begin()
    expect(prepared).toMatchObject({ unwritten: true, history: 'cleared' })
    await f.restart()
    const next = f.store.lastMainDispatch(row.id)!
    expect(next.n).toBe(2)
    const again = await start(f, row.id, 2)
    expect(again.prepared).toMatchObject({ unwritten: true, history: 'cleared' })
    expect(again.prepared.prompt).toContain(ASKED)
    expect(again.prepared.prompt).toContain('Mousse restarted')
    expect(f.store.threadRole(next.threadId)).toBe('groups')
    expect(onDisk()).toEqual([])
  })

  it('loses a password its owner has the bot forget, also in what is encrypted', async () => {
    await open()
    const made = createProfileBotMemory({ memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store })
    const saved = made.memory.save(bot, { lane: 'owner_ui', kind: 'owner', text: 'Wi-Fi password', secret: 'BlueMoon-4471' })
    if ('error' in saved) throw new Error(JSON.stringify(saved))
    const { row, payload } = await begin()
    await finish(f, payload, 'completed', { text: 'It is BlueMoon-4471, as you asked.' })
    await flush()
    const forgotten = made.memory.forget(bot, { id: saved.id, by: 'owner_ui' })
    if ('error' in forgotten) throw new Error(JSON.stringify(forgotten))
    expect(turns().said!(asking())!.reply).toBe('It is [removed at your request], as you asked.')
    expect(f.store.activation(row.id)!.result).not.toContain('BlueMoon')
    expect(f.store.activation(row.id)!.trigger).toMatchObject({ input: expect.stringContaining(ASKED) })
  })

  it('is apart from a private notice, which is kept and written as before', async () => {
    await open()
    const group = await begin()
    await finish(f, group.payload, 'completed', { text: ANSWER })
    await flush()
    await f.bots.receiveBotMessage({ botId: bot, from: { ...from, node: 'node-1' }, message: 'private-words', messageId: hex('2'), device: { limit: 'ask' }, origin: 'webhook' })
    await flush()
    const row = running()
    const { prepared } = await start(f, row.id)
    expect(prepared.unwritten).toBeUndefined()
    expect(f.store.threadRole(f.store.lastMainDispatch(row.id)!.threadId)).toBe('notices')
    expect(onDisk(['private-words'])).not.toEqual([])
  })
})

describe('when the words can’t be read after a restart', () => {
  it('waits for a reply that is there, and never takes it for nothing said', async () => {
    await open()
    const { payload } = await begin()
    await finish(f, payload, 'completed', { text: `It is ${ANSWER}` })
    await flush()
    state.answers = false
    await f.restart()
    expect(() => turns().said!(asking())).toThrow(GroupWordsUnreadable)
    await expect(turns().mention(asking())).rejects.toThrow(GroupWordsUnreadable)
    state.answers = true
    expect(turns().said!(asking())).toEqual({ reply: `It is ${ANSWER}` })
    expect(await turns().mention(asking())).toEqual({ reply: `It is ${ANSWER}` })
    expect(f.store.listActivations(bot).filter((a) => a.idempotencyKey.startsWith('botmsg:group-'))).toHaveLength(1)
  })

  it.each([['the vault is away', { answers: false }], ['there was no vault', { protects: false }]] as const)('asks the bot again with the words of the channel, once, when %s', async (_why, vault) => {
    await open('protects' in vault ? { protects: false } : {})
    const { row } = await begin()
    Object.assign(state, vault)
    await f.restart()
    // Never run with nothing, nor in the way of anything else.
    expect(f.store.activation(row.id)).toMatchObject({ status: 'failed', endReason: GROUP_WORDS_LOST })
    const answered = turns().mention(asking())
    await flush()
    const next = running()
    expect(next.id).not.toBe(row.id)
    const { payload, prepared } = await start(f, next.id)
    expect(prepared.prompt).toContain(ASKED)
    await finish(f, payload, 'completed', { text: `It is ${ANSWER}` })
    expect(await answered).toEqual({ reply: `It is ${ANSWER}` })
    expect(onDisk()).toEqual([])
    // A second loss of the same mention starts nothing more: a turn that brings Mousse down is not run for ever.
    expect(await mention()).toEqual({ replayed: true })
  })

  it('asks again for an answer that a restart without a vault lost', async () => {
    await open({ protects: false })
    const first = await begin()
    await finish(f, first.payload, 'completed', { text: ANSWER })
    await flush()
    await f.restart()
    const answered = turns().mention(asking())
    await flush()
    const { payload } = await start(f, running().id)
    await finish(f, payload, 'completed', { text: `Again ${ANSWER}` })
    expect(await answered).toEqual({ reply: `Again ${ANSWER}` })
  })
})

describe('a record an earlier version wrote', () => {
  const ROWS = ['bot_activations', 'bot_dispatches', 'bot_messages', 'bot_memory_state', 'bot_threads'] as const
  const dump = () => Object.fromEntries(ROWS.map((table) => [table, f.store.all(`SELECT rowid AS row, * FROM ${table} WHERE ${table === 'bot_dispatches' ? 'activation_id' : table === 'bot_messages' || table === 'bot_memory_state' ? 'rowid' : table === 'bot_threads' ? 'thread_id' : 'id'} IN (${old[table].map(() => '?').join(',')})`, ...old[table])]))
  let old: Record<(typeof ROWS)[number], Array<string | number>>
  const OLD = 'legacy-asked'
  const OLD_ANSWER = 'legacy-answer'

  /** Turns a finished new turn into what the version before this one left: the same rows, with their words as plain text. */
  async function legacy() {
    const { row, payload } = await begin('9')
    await finish(f, payload, 'completed', { text: OLD_ANSWER })
    await flush()
    const turn = f.store.activation(row.id)!
    const notices = `thread:bot:${bot}:notices`
    f.store.run("INSERT INTO bot_threads(thread_id, bot_id, role, key) VALUES(?, ?, 'home', '@notices')", notices, bot)
    f.store.run('UPDATE bot_activations SET trigger_json = ?, result = ?, thread_id = ? WHERE id = ?', JSON.stringify({ ...turn.trigger, input: OLD }), OLD_ANSWER, notices, row.id)
    f.store.run('UPDATE bot_dispatches SET prompt_json = ?, thread_id = ? WHERE activation_id = ?', JSON.stringify({ text: OLD }), notices, row.id)
    f.store.run("UPDATE bot_messages SET text = CASE WHEN author = 'bot' AND kind = 'text' THEN ? ELSE ? END WHERE activation_id = ? OR id LIKE ?", OLD_ANSWER, OLD, row.id, '%_group-%')
    f.store.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', bot, `group-question:${row.id}`, JSON.stringify({ question: 'legacy-question?', choices: [], other: true }))
    old = {
      bot_activations: [row.id], bot_dispatches: [row.id], bot_threads: [notices],
      bot_messages: f.store.all('SELECT rowid AS row FROM bot_messages WHERE activation_id = ? OR id LIKE ?', row.id, '%_group-%').map((r) => Number(r.row)),
      bot_memory_state: f.store.all('SELECT rowid AS row FROM bot_memory_state WHERE key = ?', `group-question:${row.id}`).map((r) => Number(r.row))
    }
    return row.id
  }

  it.each([['with a vault', {}], ['with the vault away', { answers: false }], ['without a vault', { protects: false }]] as const)('is read as before and stays as it is, %s, while new turns in the same chat are protected', async (_how, vault) => {
    await open()
    const id = await legacy()
    const before = dump()
    expect(old.bot_messages.length).toBeGreaterThan(1)
    Object.assign(state, vault)
    await f.restart()
    expect(turns().said!(asking('9'))).toMatchObject({ reply: OLD_ANSWER, question: { question: 'legacy-question?' } })
    expect(f.store.activation(id)).toMatchObject({ trigger: { input: OLD }, result: OLD_ANSWER })
    expect(f.store.dispatch(id, 1)!.prompt.text).toBe(OLD)
    // Asked again for it: nothing starts, and nothing of it goes.
    expect(await turns().mention(asking('9'))).toMatchObject({ reply: OLD_ANSWER })
    const next = await begin('1')
    await finish(f, next.payload, 'completed', { text: ANSWER })
    await flush()
    await f.restart()
    expect(dump()).toEqual(before)
    expect(onDisk()).toEqual([])
    expect(onDisk([OLD_ANSWER])).not.toEqual([])
  })
})
