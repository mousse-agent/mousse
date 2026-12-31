/**
 * What a personal bot was asked and said in a chat Group, saved while such bots still answered there, is kept: on disk only
 * as the OS vault encrypted it, or, from a version before that, as plain text that is read as before and never written
 * again. No turn goes on with it, and its owner can still have the bot forget what it holds. Over the real bot engine and
 * a real `bots.db`; every file of the profile is searched for the words, byte by byte.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createProfileBotMemory } from '../../../src/mms/bots/memory/profileMemory'
import { osVault } from '../../fixtures/osVault'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'
import { earlierMention, mentionId } from '../../bots/earlierGroupTurns'

const ASKED = 'canary-asked'
const ANSWER = 'canary-answer'
const QUESTION = 'canary-question'
const words = [ASKED, ANSWER, QUESTION]
type VaultState = { answers?: boolean; protects?: boolean }

let f: BotFixture
let bot: string
let state: VaultState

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
const QUESTION_KEY = (id: string) => `group-question:${id}`
/** A turn as it was left: asked, answered with `text`, and with a question put to the Group. */
async function answered(text: string, n = '1', question = `${QUESTION}?`) {
  const id = await earlierMention(f, bot, `Now: ${ASKED}`, mentionId(n))
  const { payload } = await start(f, id)
  f.store.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', bot, QUESTION_KEY(id), f.store.stateToWrite(id, QUESTION_KEY(id), { question, choices: [{ label: 'Yes' }, { label: 'No' }], other: true }))
  await finish(f, payload, 'completed', { text })
  await flush()
  return id
}
/** What is kept of turn `id`, opened. */
const kept = (id: string) => {
  const question = f.store.get('SELECT value FROM bot_memory_state WHERE key = ?', QUESTION_KEY(id))
  return {
    asked: (f.store.activation(id)!.trigger as { input: string }).input, sent: f.store.dispatch(id, 1)!.prompt.text, result: f.store.activation(id)!.result,
    said: f.store.all("SELECT id FROM bot_messages WHERE activation_id = ? AND author = 'bot' AND kind = 'text'", id).map((row) => f.store.message(String(row.id))!.text),
    question: question && f.store.openState(QUESTION_KEY(id), String(question.value))
  }
}
const memory = () => createProfileBotMemory({ memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store }).memory
function remember(secret: string): string {
  const saved = memory().save(bot, { lane: 'owner_ui', kind: 'owner', text: 'A code', secret })
  if ('error' in saved) throw new Error(JSON.stringify(saved))
  return saved.id
}
const forget = (id: string) => expect(memory().forget(bot, { id, by: 'owner_ui' })).not.toHaveProperty('error')

describe('a turn whose words are encrypted', () => {
  it('stays so through restarts, whole, and an earlier version finds no encrypted text to run or post', async () => {
    await open()
    const id = await answered(`  ${ANSWER}\r\n\n\t“quoted” 👩‍👩‍👧 e\u0301`)
    const before = kept(id)
    expect(before).toMatchObject({ asked: expect.stringContaining(ASKED), sent: expect.stringContaining(ASKED), result: expect.stringContaining('\r\n\n\t“quoted” 👩‍👩‍👧 e\u0301'), said: [expect.stringContaining(ANSWER)], question: { question: `${QUESTION}?` } })
    const waits = await earlierMention(f, bot, `Now: ${ASKED}`, mentionId('2'))
    for (let n = 0; n < 2; n += 1) {
      await f.restart({ crashed: n === 0 })
      expect(kept(id)).toEqual(before)
      expect(f.store.activation(waits)).toMatchObject({ status: 'paused', trigger: { input: expect.stringContaining(ASKED) } })
      expect(onDisk()).toEqual([])
    }
    const rows = JSON.stringify(['bot_activations', 'bot_dispatches', 'bot_messages'].map((table) => f.store.all(`SELECT * FROM ${table}`)))
    expect(rows).not.toContain('mousse:sealed')
    expect(rows).toContain('Reply with exactly [SILENT].')
  })

  it('that was in memory only, for want of a vault, was never on disk, and is held with its words gone', async () => {
    await open({ protects: false })
    const id = await earlierMention(f, bot, ASKED, mentionId('1'))
    expect(onDisk()).toEqual([])
    await f.restart({ crashed: true })
    expect(f.store.activation(id)).toMatchObject({ status: 'paused', endedAt: null, wordsUnreadable: { input: 'gone' } })
    expect(f.runs.store.listNonTerminalRuns()).toEqual([])
  })

  it('goes with the turn when that is deleted', async () => {
    await open()
    const id = await answered(ANSWER)
    const own = () => f.store.all('SELECT key FROM bot_memory_state').filter(({ key }) => String(key).startsWith(`group-words:${id}:`)).length
    expect(own()).toBeGreaterThan(1)
    f.store.deleteActivation(id)
    expect(own()).toBe(0)
  })

  it('is apart from a private notice, which is kept and written as before', async () => {
    await open()
    await answered(ANSWER)
    await f.restart()
    await f.bots.receiveBotMessage({ botId: bot, from: { node: 'node-1', botId: 'e'.repeat(32), name: 'x', chain: 0 }, message: 'private-words', messageId: '2'.repeat(32), origin: 'webhook' })
    await flush()
    const row = f.store.laneActivations(bot, 'chat', ['running'])[0]!
    await start(f, row.id)
    expect(f.store.threadRole(f.store.lastMainDispatch(row.id)!.threadId)).toBe('notices')
    expect([onDisk(['private-words']).length > 0, onDisk()]).toEqual([true, []])
  })
})

describe('a password the owner has the bot forget', () => {
  it.each([['BlueMoon-4471'], ['sealed'], ['mousse'], ['words'], ['unkept:1'], ['question'], ['label'], ['true']])('goes out of what is encrypted, and nothing else does, also when it reads like Mousse’s own marks: %s', async (secret) => {
    await open()
    const saved = remember(secret)
    const id = await answered(`Code ${secret}, ${ANSWER}`)
    await f.restart()
    forget(saved)
    await f.restart()
    const said = `Code [removed at your request], ${ANSWER}`
    expect(kept(id)).toMatchObject({ asked: expect.stringContaining(ASKED), result: said, said: [said], question: { question: `${QUESTION}?`.replace(secret, '[removed at your request]'), choices: [{ label: 'Yes' }, { label: 'No' }] } })
    expect(onDisk([...words, 'BlueMoon'])).toEqual([])
  })

  it('takes with it words that can’t be read then, so that it never comes back with the vault', async () => {
    await open()
    const saved = remember('FakeCanary-0052')
    const id = await answered('Value FakeCanary-0052')
    expect(kept(id).result).toContain('FakeCanary')
    state.answers = false
    await f.restart()
    forget(saved)
    state.answers = true
    await f.restart()
    expect(JSON.stringify([kept(id), f.store.listActivations(bot)])).not.toContain('FakeCanary')
    expect(f.store.activation(id)!.wordsUnreadable).toMatchObject({ input: 'gone' })
  })
})

describe('a record an earlier version wrote', () => {
  const ROWS = ['bot_activations', 'bot_dispatches', 'bot_messages', 'bot_memory_state', 'bot_threads'] as const
  const dump = () => Object.fromEntries(ROWS.map((table) => [table, f.store.all(`SELECT rowid AS row, * FROM ${table} WHERE ${table === 'bot_dispatches' ? 'activation_id' : table === 'bot_messages' || table === 'bot_memory_state' ? 'rowid' : table === 'bot_threads' ? 'thread_id' : 'id'} IN (${old[table].map(() => '?').join(',')})`, ...old[table])]))
  let old: Record<(typeof ROWS)[number], Array<string | number>>
  let OLD = 'legacy-asked'
  let OLD_ANSWER = 'legacy-answer'
  afterEach(() => { OLD = 'legacy-asked'; OLD_ANSWER = 'legacy-answer' })

  /** Turns a finished new turn into what the version before this one left: the same rows, with their words as plain text. */
  async function legacy() {
    const row = { id: await answered(OLD_ANSWER, '9') }
    const turn = f.store.activation(row.id)!
    const notices = `thread:bot:${bot}:notices`
    f.store.run("INSERT INTO bot_threads(thread_id, bot_id, role, key) VALUES(?, ?, 'home', '@notices')", notices, bot)
    f.store.run('UPDATE bot_activations SET trigger_json = ?, result = ?, thread_id = ? WHERE id = ?', JSON.stringify({ ...turn.trigger, input: OLD, wordsApart: undefined }), OLD_ANSWER, notices, row.id)
    f.store.run("DELETE FROM bot_memory_state WHERE bot_id = ? AND key GLOB 'group-words:*'", bot)
    f.store.run('UPDATE bot_dispatches SET prompt_json = ?, thread_id = ? WHERE activation_id = ?', JSON.stringify({ text: OLD }), notices, row.id)
    f.store.run("UPDATE bot_messages SET text = CASE WHEN author = 'bot' AND kind = 'text' THEN ? ELSE ? END WHERE activation_id = ? OR id LIKE ?", OLD_ANSWER, OLD, row.id, '%_group-%')
    f.store.run('UPDATE bot_memory_state SET value = ? WHERE key = ?', JSON.stringify({ question: 'legacy-question?', choices: [], other: true }), QUESTION_KEY(row.id))
    old = {
      bot_activations: [row.id], bot_dispatches: [row.id], bot_threads: [notices],
      bot_messages: f.store.all('SELECT rowid AS row FROM bot_messages WHERE activation_id = ? OR id LIKE ?', row.id, '%_group-%').map((r) => Number(r.row)),
      bot_memory_state: f.store.all('SELECT rowid AS row FROM bot_memory_state WHERE key = ?', QUESTION_KEY(row.id)).map((r) => Number(r.row))
    }
    return row.id
  }

  it.each(['mousse:unkept:1:example', 'mousse:sealed:1:AAAA', '[Mousse] A newer version of Mousse saved this message'])('stays when what it says looks like Mousse’s own marks: %s', async (text) => {
    await open()
    OLD = OLD_ANSWER = text
    const id = await legacy()
    const before = dump()
    await f.restart()
    expect(kept(id)).toMatchObject({ asked: text, result: text, said: expect.arrayContaining([text]) })
    expect(dump()).toEqual(before)
  })

  it.each([['with a vault', {}], ['with the vault away', { answers: false }], ['without a vault', { protects: false }]] as const)('is read as before and stays as it is, %s', async (_how, vault) => {
    await open()
    const id = await legacy()
    const before = dump()
    expect(old.bot_messages.length).toBeGreaterThan(1)
    Object.assign(state, vault)
    await f.restart()
    expect(kept(id)).toMatchObject({ asked: OLD, sent: OLD, result: OLD_ANSWER, said: expect.arrayContaining([OLD_ANSWER]), question: { question: 'legacy-question?' } })
    await f.restart({ crashed: true })
    expect(dump()).toEqual(before)
    expect(onDisk([OLD_ANSWER])).not.toEqual([])
  })
})
