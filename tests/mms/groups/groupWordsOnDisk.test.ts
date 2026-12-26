/**
 * What a bot is asked and says in a chat Group is on disk only as the OS vault encrypted it, from this version on. What
 * an earlier version wrote stays as it is: read as before, and never written again. Over the real bot engine and a real
 * `bots.db`; every file of the profile is searched for the words, byte by byte.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { botManifestDigest } from '../../../src/mms/bots/grants/compile'
import { createProfileBotMemory } from '../../../src/mms/bots/memory/profileMemory'
import { GROUP_WORDS_LOST } from '../../../src/mms/bots/store/BotStore'
import { GroupWordsUnreadable } from '../../../src/mms/bots/store/groupWords'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { TurnRunning, TurnUnread } from '../../../src/mms/groups/bots/GroupBotBridge'
import { questionAsksOf } from '../../../src/shared/bots/personal/questions'
import type { BotTurnPayload } from '../../../src/mms/run/types'
import { osVault } from '../../fixtures/osVault'
import { botFixture, createBot, finish, flush, payloadOf, start, type BotFixture } from '../../bots/botFixture'

// Bots answer in a Group only in a build with Groups.
vi.mock('../../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: true }))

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
/** The rows an earlier version of Mousse reads and acts on. */
const readByOlder = () => JSON.stringify(['bot_activations', 'bot_dispatches', 'bot_messages'].map((table) => f.store.all(`SELECT * FROM ${table}`)))
const running = () => f.store.laneActivations(bot, 'chat', ['running'])[0]!
const mention = (n = '1') => f.bots.receiveBotMessage({ botId: bot, from, message: `Earlier: ${RECENT}. Now: ${ASKED}`, messageId: messageId(n), device: { limit: 'ask' }, origin: 'webhook' })
async function begin(n = '1') {
  await mention(n)
  await flush()
  const row = running()
  return { row, ...(await start(f, row.id)) }
}
/** The Group bridge's side: it asks again after a restart, and reads what was said. */
const ask = (activationId: string) => {
  const asks = questionAsksOf({ question: `${QUESTION}?`, choices: ['Yes', 'No'] })
  if ('problem' in asks) throw new Error(asks.problem)
  expect(f.bots.askOwner(bot, activationId, asks)).toMatchObject({ asked: true })
}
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
    f.chips.set(`${row.id}:d1`, [{ icon: 'web', text: `Searched for ${ASKED}` }])
    await finish(f, payload, 'completed', { text: `It is ${ANSWER}` })
    await flush()
    expect(onDisk()).toEqual([])
    await f.restart()
    expect(turns().said!(asking())).toMatchObject({ replies: [`It is ${ANSWER}`], question: { question: `${QUESTION}?` } })
    // An earlier version finds no encrypted text to run or to post, only what keeps it silent.
    expect(readByOlder()).not.toContain('mousse:sealed')
    expect(readByOlder()).toContain('Reply with exactly [SILENT].')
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
    expect(turns().said!(asking())).toEqual({ replies: [`It is ${ANSWER}`] })
    expect(onDisk()).toEqual([])
  })

  it('goes on when the vault goes away while it is at work', async () => {
    await open()
    const { payload } = await begin()
    state.answers = false
    await finish(f, payload, 'completed', { text: `It is ${ANSWER}` })
    await flush()
    expect(turns().said!(asking())).toEqual({ replies: [`It is ${ANSWER}`] })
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
    expect(turns().said!(asking())!.replies).toEqual(['It is [removed at your request], as you asked.'])
    expect(f.store.activation(row.id)!.result).not.toContain('BlueMoon')
    expect(f.store.activation(row.id)!.trigger).toMatchObject({ input: expect.stringContaining(ASKED) })
  })

  it.each([['sealed'], ['mousse'], ['words'], ['unkept:1'], ['question'], ['label'], ['true']])('keeps what it holds whole when a forgotten password reads like Mousse’s own marks: %s', async (secret) => {
    await open()
    const made = createProfileBotMemory({ memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store })
    const saved = made.memory.save(bot, { lane: 'owner_ui', kind: 'owner', text: 'Alarm code', secret })
    if ('error' in saved) throw new Error(JSON.stringify(saved))
    const { row, payload } = await begin()
    ask(row.id)
    await finish(f, payload, 'completed', { text: `Code ${secret}, ${ANSWER}` })
    await flush()
    const forgotten = made.memory.forget(bot, { id: saved.id, by: 'owner_ui' })
    if ('error' in forgotten) throw new Error(JSON.stringify(forgotten))
    await f.restart()
    expect(turns().said!(asking())).toMatchObject({ replies: [`Code [removed at your request], ${ANSWER}`], question: { question: `${QUESTION}?`.replace(secret, '[removed at your request]'), choices: [{ label: 'Yes' }, { label: 'No' }] } })
    expect(f.store.activation(row.id)!.result).toBe(`Code [removed at your request], ${ANSWER}`)
  })

  it('gives up words it can’t read when a password is forgotten, so that none comes back with the vault', async () => {
    await open()
    const made = createProfileBotMemory({ memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store })
    const saved = made.memory.save(bot, { lane: 'owner_ui', kind: 'owner', text: 'Wi-Fi password', secret: 'FakeCanary-0052' })
    if ('error' in saved) throw new Error(JSON.stringify(saved))
    const { payload } = await begin()
    await finish(f, payload, 'completed', { text: 'Value FakeCanary-0052' })
    await flush()
    state.answers = false
    await f.restart()
    const after = createProfileBotMemory({ memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store })
    expect(after.memory.forget(bot, { id: saved.id, by: 'owner_ui' })).not.toHaveProperty('error')
    state.answers = true
    await f.restart()
    expect(JSON.stringify([turns().said!(asking()) ?? null, f.store.listActivations(bot), f.store.all('SELECT * FROM bot_messages').map((m) => f.store.message(String(m.id)))])).not.toContain('FakeCanary')
    // The Group still waits for it, so it is asked again, with what the channel holds.
    const answered = turns().mention(asking())
    await flush()
    const { payload: again } = await start(f, running().id)
    await finish(f, again, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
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
    await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    state.answers = true
    expect(turns().said!(asking())).toEqual({ replies: [`It is ${ANSWER}`] })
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

describe('a stop or a vault at a bad moment', () => {
  const groupTurns = () => f.store.listActivations(bot).filter((a) => a.idempotencyKey.startsWith('botmsg:group-'))

  it('posts an answer that was saved but not yet written to the chat, once the vault is back', async () => {
    await open()
    const { row, payload } = await begin()
    await finish(f, payload, 'completed', { text: ANSWER })
    await flush()
    f.store.run("DELETE FROM bot_messages WHERE activation_id = ? AND author = 'bot'", row.id)
    state.answers = false
    await f.restart()
    await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    state.answers = true
    expect(await turns().mention(asking())).toEqual({ reply: ANSWER })
    expect(turns().said!(asking())).toEqual({ replies: [ANSWER] })
    expect(groupTurns()).toHaveLength(1)
  })

  it.each([['there', true], ['away at first', false]] as const)('writes its answer to the chat again when only the chat’s copy was lost, with the vault %s after the restart', async (_how, there) => {
    const real = osVault((state = {}))
    f = botFixture({ codec: () => ({ ...real, encrypt: (plain) => (plain.includes('group-words:message:bm_act') ? null : real.encrypt(plain)) }) })
    await f.bots.reconcileOnStartup()
    bot = (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId
    const { row, payload } = await begin()
    await finish(f, payload, 'completed', { text: ANSWER })
    await flush()
    state.answers = there
    await f.restart()
    if (!there) {
      expect(() => turns().said!(asking())).toThrow(GroupWordsUnreadable)
      await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
      state.answers = true
    }
    expect(await turns().mention(asking())).toEqual({ reply: ANSWER })
    expect(groupTurns().map((turn) => turn.id)).toEqual([row.id])
  })

  it('waits with an answer that can’t be written to the chat, and posts it once it can', async () => {
    await open()
    const waits = turns().mention(asking())
    waits.catch(() => undefined)
    await flush()
    const { payload } = await start(f, running().id)
    f.store.db.database.exec("CREATE TRIGGER full BEFORE INSERT ON bot_messages WHEN NEW.kind = 'text' BEGIN SELECT RAISE(ABORT, 'full'); END")
    await finish(f, payload, 'completed', { text: ANSWER })
    await flush()
    await expect(waits).rejects.toThrow(TurnUnread)
    await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    f.store.db.database.exec('DROP TRIGGER full')
    expect(await turns().mention(asking())).toEqual({ reply: ANSWER })
    expect(groupTurns()).toHaveLength(1)
  })

  it('saves an answer that came late with its words, or not at all', async () => {
    await open()
    const { row, payload } = await begin()
    await finish(f, payload, 'completed', {})
    await flush()
    f.store.db.database.exec("CREATE TRIGGER cut BEFORE INSERT ON bot_memory_state WHEN NEW.key LIKE 'group-words:%' BEGIN SELECT RAISE(ABORT, 'cut'); END")
    expect(() => f.store.setLateResult(row.id, ANSWER)).toThrow()
    expect(f.store.get('SELECT result FROM bot_activations WHERE id = ?', row.id)!.result).toBeFalsy()
    f.store.db.database.exec('DROP TRIGGER cut')
    f.store.setLateResult(row.id, ANSWER)
    expect(f.store.activation(row.id)!.result).toBe(ANSWER)
  })

  it.each([['is on its way', false], ['could not be saved', true]] as const)('asks again for an answer that %s when Mousse stopped, once its turn had ended', async (_what, fails) => {
    await open()
    const { row, payload } = await begin()
    // The run's end is known before the runtime hands over the last message.
    f.runs.markTerminal(payload.runId, 'completed')
    await f.bots.settleRun(payload.runId)
    await flush()
    expect(f.store.activation(row.id)).toMatchObject({ status: 'done' })
    if (fails) {
      f.store.db.database.exec("CREATE TRIGGER cut BEFORE INSERT ON bot_memory_state WHEN NEW.key LIKE 'group-words:%' BEGIN SELECT RAISE(ABORT, 'cut'); END")
      f.bots.settle(payload, { text: ANSWER })
      await flush()
      // Not lost while Mousse runs: it is waited for.
      await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    }
    await f.restart({ crashed: true })
    if (fails) f.store.db.database.exec('DROP TRIGGER cut')
    const answered = turns().mention(asking())
    await flush()
    const { payload: again } = await start(f, running().id)
    await finish(f, again, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
  })

  it('saves an answer after all once the disk takes it, and asks nothing again of a turn that said nothing', async () => {
    await open()
    const { row, payload } = await begin()
    f.runs.markTerminal(payload.runId, 'completed')
    await f.bots.settleRun(payload.runId)
    await flush()
    f.store.db.database.exec("CREATE TRIGGER cut BEFORE INSERT ON bot_memory_state WHEN NEW.key LIKE 'group-words:%' BEGIN SELECT RAISE(ABORT, 'cut'); END")
    f.bots.settle(payload, { text: ANSWER })
    await flush()
    f.store.db.database.exec('DROP TRIGGER cut')
    expect(await turns().mention(asking())).toEqual({ reply: ANSWER })
    expect(groupTurns().map((turn) => turn.id)).toEqual([row.id])
    // Another one ends, and its runtime has no last message.
    const silent = await begin('2')
    f.runs.markTerminal(silent.payload.runId, 'completed')
    await f.bots.settleRun(silent.payload.runId)
    f.bots.settle(silent.payload, {})
    await flush()
    await f.restart({ crashed: true })
    expect(await turns().mention(asking('2'))).toEqual({})
    expect(groupTurns()).toHaveLength(2)
  })

  /** The run of a turn ended, and its runtime has not handed over the last message. */
  async function ended(payload: BotTurnPayload) {
    f.runs.markTerminal(payload.runId, 'completed')
    await f.bots.settleRun(payload.runId)
    await flush()
  }

  it('asks again for an answer lost with a stop right after its run ended, before the turn did', async () => {
    await open()
    const { payload } = await begin()
    f.runs.markTerminal(payload.runId, 'completed')
    await f.restart({ crashed: true })
    const answered = turns().mention(asking())
    await flush()
    const { payload: again } = await start(f, running().id)
    await finish(f, again, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
  })

  it('waits for an answer that is long on its way, and posts it', async () => {
    await open()
    const { payload } = await begin()
    const waits = turns().mention(asking())
    waits.catch(() => undefined)
    await ended(payload)
    for (const timer of f.timers.splice(0)) timer.fn()
    await expect(waits).rejects.toThrow(TurnUnread)
    await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    f.bots.settle(payload, { text: ANSWER })
    await flush()
    expect(await turns().mention(asking())).toEqual({ reply: ANSWER })
    expect(groupTurns()).toHaveLength(1)
  })

  it('takes nothing an earlier dispatch says late for what the last one said', async () => {
    await open()
    const { row, payload } = await begin()
    await f.restart()
    const second = await start(f, row.id, 2)
    f.bots.settle(payload, {})
    await ended(second.payload)
    f.bots.settle(payload, {})
    await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    await f.restart({ crashed: true })
    const answered = turns().mention(asking())
    await flush()
    const next = running()
    expect(next.id).not.toBe(row.id)
    await finish(f, (await start(f, next.id)).payload, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
  })

  it('knows that the last dispatch said nothing, though an earlier one says so after it', async () => {
    await open()
    const { row, payload } = await begin()
    await f.restart()
    const second = await start(f, row.id, 2)
    await ended(second.payload)
    f.bots.settle(second.payload, {})
    f.bots.settle(payload, {})
    await flush()
    expect(await turns().mention(asking())).toEqual({})
    await f.restart({ crashed: true })
    expect(await turns().mention(asking())).toEqual({})
    expect(groupTurns()).toHaveLength(1)
  })

  it.each(['failed', 'interrupted'] as const)('does not wait for an answer of a turn that %s, whatever could not be saved', async (how) => {
    await open()
    const { payload } = await begin()
    const waits = turns().mention(asking())
    f.store.db.database.exec("CREATE TRIGGER cut BEFORE INSERT ON bot_memory_state WHEN NEW.key LIKE '%:silent:%' BEGIN SELECT RAISE(ABORT, 'cut'); END")
    f.runs.markTerminal(payload.runId, how, how === 'interrupted' ? { interruptedBy: 'user' } : { error: 'no' })
    await f.bots.settleRun(payload.runId)
    f.bots.settle(payload, {})
    await flush()
    f.store.db.database.exec('DROP TRIGGER cut')
    expect(await waits).toEqual({})
    expect(await turns().mention(asking())).toEqual({})
  })

  it('never posts what a paused turn had written when it was cut off', async () => {
    await open()
    const { row, payload } = await begin()
    f.bots.service.pause(bot)
    f.runs.markTerminal(payload.runId, 'interrupted', { interruptedBy: 'bot_paused' })
    await f.bots.settleRun(payload.runId)
    await flush()
    f.bots.settle(payload, { text: 'half of an ans' })
    await flush()
    await f.bots.service.resume(bot)
    await flush()
    const next = f.store.lastMainDispatch(row.id)!
    if (next.n > 1) {
      const { payload: second } = await start(f, row.id, next.n)
      await ended(second)
      f.bots.settle(second, {})
      await flush()
    }
    expect(JSON.stringify([await turns().mention(asking()), f.store.activation(row.id)!.result])).not.toContain('half of an ans')
  })

  it.each([['is forgotten', false], ['is not, as that failed', true]] as const)('answers without a password that %s while the answer could not be saved', async (_what, fails) => {
    await open()
    const { payload } = await begin()
    await ended(payload)
    f.store.db.database.exec("CREATE TRIGGER cut BEFORE INSERT ON bot_memory_state WHEN NEW.key LIKE 'group-words:%' BEGIN SELECT RAISE(ABORT, 'cut'); END")
    f.bots.settle(payload, { text: 'The code is hunter2.' })
    await flush()
    f.store.db.database.exec('DROP TRIGGER cut')
    const forget = () => f.store.db.transaction(() => {
      f.store.cutGroupWords(bot, (text) => text.replaceAll('hunter2', '[removed]'))
      if (fails) throw new Error('late')
    })
    if (fails) expect(forget).toThrow('late')
    else forget()
    expect(await turns().mention(asking())).toEqual({ reply: fails ? 'The code is hunter2.' : 'The code is [removed].' })
  })

  describe('a password forgotten while its answer is on its way', () => {
    const forget = () => f.store.cutGroupWords(bot, (text) => text.replaceAll('hunter2', '[removed]'))
    const SAID = 'The code is hunter2.'

    it('is not in what a turn that went on past its runtime’s cap had said before', async () => {
      await open()
      const { row, payload } = await begin()
      await finish(f, payload, 'failed', { outcome: { error: '[provider_turn_cap] Reached maximum number of turns (30)' }, text: SAID })
      const next = await start(f, row.id, 2)
      forget()
      await finish(f, next.payload, 'completed', { text: '' })
      expect(await turns().mention(asking())).toEqual({ reply: 'The code is [removed].' })
    })

    it.each([['before', true], ['after', false]] as const)('is not in an answer that came %s the end of its run was known, and is not saved yet', async (_when, first) => {
      await open()
      const { row, payload } = await begin()
      f.runs.markTerminal(payload.runId, 'completed')
      if (first) f.bots.settle(payload, { text: SAID })
      const settled = f.bots.settleRun(payload.runId)
      if (!first) f.bots.settle(payload, { text: SAID })
      // Nothing of it is in the record yet.
      expect(f.store.activation(row.id)!.result).toBeFalsy()
      forget()
      await settled
      await flush()
      expect(await turns().mention(asking())).toEqual({ reply: 'The code is [removed].' })
      expect(f.store.activation(row.id)!.result).toBe('The code is [removed].')
    })

    it('is not in a question the turn asks after that, and the words of a later turn are its own', async () => {
      await open()
      const { row, payload } = await begin()
      forget()
      const asks = questionAsksOf({ question: 'Is it hunter2?', choices: ['Yes', 'No'] })
      if ('problem' in asks) throw new Error(asks.problem)
      expect(f.bots.askOwner(bot, row.id, asks)).toMatchObject({ asked: true })
      await finish(f, payload, 'completed', { text: '' })
      expect(turns().said!(asking())).toMatchObject({ question: { question: 'Is it [removed]?' } })
      const later = await begin('2')
      await finish(f, later.payload, 'completed', { text: SAID })
      expect(turns().said!(asking('2'))).toEqual({ replies: [SAID] })
    })

    it('leaves a later turn its words also when it takes the place of one that was deleted', async () => {
      await open()
      const { row, payload } = await begin()
      await finish(f, payload, 'completed', { text: 'Hello.' })
      const place = () => f.store.get('SELECT max(rowid) AS n FROM bot_activations')!.n
      const before = place()
      forget()
      f.store.deleteActivation(row.id)
      const later = await begin('2')
      expect(place()).toBe(before)
      await finish(f, later.payload, 'completed', { text: SAID })
      expect(turns().said!(asking('2'))).toEqual({ replies: [SAID] })
    })
  })

  it('knows that a turn said nothing, also when that could not be saved at first', async () => {
    await open()
    const { payload } = await begin()
    await ended(payload)
    f.store.db.database.exec("CREATE TRIGGER cut BEFORE INSERT ON bot_memory_state WHEN NEW.key LIKE '%:silent:%' BEGIN SELECT RAISE(ABORT, 'cut'); END")
    f.bots.settle(payload, {})
    await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    f.store.db.database.exec('DROP TRIGGER cut')
    expect(await turns().mention(asking())).toEqual({})
    await f.restart({ crashed: true })
    expect(await turns().mention(asking())).toEqual({})
    expect(groupTurns()).toHaveLength(1)
  })

  it('goes on with a turn an earlier version left on the notices thread, on a thread that keeps no words', async () => {
    await open()
    // As that version starts it.
    const engine = f.bots as unknown as { ensureGroups: unknown; ensureNotices: unknown }
    engine.ensureGroups = engine.ensureNotices
    const { row } = await begin()
    expect(f.store.threadRole(f.store.lastMainDispatch(row.id)!.threadId)).toBe('notices')
    await f.restart()
    const next = f.store.lastMainDispatch(row.id)!
    expect(f.store.threadRole(next.threadId)).toBe('groups')
    const { payload: again, prepared } = await start(f, row.id, next.n)
    expect(prepared.prompt).toContain(ASKED)
    await finish(f, again, 'completed', { text: ANSWER })
    await flush()
    expect(turns().said!(asking())).toEqual({ replies: [ANSWER] })
  })

  it('asks again when only the prompt was lost', async () => {
    const real = osVault()
    f = botFixture({ codec: () => ({ ...real, encrypt: (plain) => (plain.includes(':d1"') ? null : real.encrypt(plain)) }) })
    await f.bots.reconcileOnStartup()
    bot = (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId
    await begin()
    await f.restart()
    const answered = turns().mention(asking())
    await flush()
    const { payload, prepared } = await start(f, running().id)
    expect(prepared.prompt).toContain(ASKED)
    await finish(f, payload, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
  })

  it('never starts a turn with nothing when the vault goes away before it is sent, and answers it later', async () => {
    await open()
    const waits = turns().mention(asking())
    waits.catch(() => undefined)
    await flush()
    const row = running()
    const payload1 = payloadOf(f, row.id)
    // What was sealed lately is known without the vault: enough other text pushes it out.
    const words = (f.store as unknown as { words: { seal(place: string, text: string): string } }).words
    for (let n = 0; n < 300; n += 1) { state.answers = true; words.seal(`other:${n}`, 'x') }
    state.answers = false
    const refused = f.bots.prepare(payload1)
    expect(refused).toMatchObject({ code: GROUP_WORDS_LOST })
    await expect(waits).rejects.toThrow(TurnUnread)
    state.answers = true
    const answered = turns().mention(asking())
    await flush()
    const { payload } = await start(f, running().id)
    await finish(f, payload, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
  })

  it('gives back exactly what was saved, whatever is in it', async () => {
    await open()
    const text = `  ${ANSWER}\r\n\n\t“quoted” \u0000 👩‍👩‍👧 e\u0301 \ud800 end  \n`
    const { row, payload } = await begin()
    await finish(f, payload, 'completed', { text: ANSWER })
    await flush()
    f.bots.chat.post({ botId: bot, author: 'bot', kind: 'text', text, activationId: row.id, lane: 'chat', id: 'bm_exact' })
    const posted = f.store.message('bm_exact')!.text
    await f.restart()
    expect(turns().said!(asking())!.replies.at(-1)).toBe(posted)
    expect(posted).toContain('\r\n\n\t“quoted” \u0000 👩‍👩‍👧 e\u0301')
  })

  it('ends a paused turn whose words are gone when it would go on, and asks again', async () => {
    await open({ protects: false })
    const { row } = await begin()
    f.bots.service.pause(bot)
    await flush()
    await f.restart()
    expect(f.store.activation(row.id)).toMatchObject({ endedAt: null, wordsUnreadable: { input: 'gone' } })
    await f.bots.service.resume(bot)
    await flush()
    expect(f.store.activation(row.id)).toMatchObject({ status: 'failed', endReason: GROUP_WORDS_LOST })
    const answered = turns().mention(asking())
    await flush()
    const { payload } = await start(f, running().id)
    await finish(f, payload, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
  })

  it.each([['paused', 'reconcile_failed'], ['blocked', 'bot_grant_revoked'], ['waiting_grant', 'wall']] as const)('never starts a turn anew that stopped for its owner, though its words are gone (%s)', async (status, endReason) => {
    await open({ protects: false })
    const { row } = await begin()
    f.bots.service.pause(bot)
    await flush()
    await f.restart()
    f.store.run('UPDATE bot_registry SET paused_reason = NULL WHERE bot_id = ?', bot)
    f.store.run('UPDATE bot_activations SET status = ?, end_reason = ? WHERE id = ?', status, endReason, row.id)
    expect(f.store.registry(bot)!.pausedReason).toBeNull()
    expect(f.store.activation(row.id)).toMatchObject({ endedAt: null, wordsUnreadable: { input: 'gone' } })
    const dispatches = f.store.dispatches(row.id).length
    await expect(engineGroupTurns({ engine: f.bots, store: f.store, timeoutMs: 100 }).mention(asking())).rejects.toBeInstanceOf(TurnRunning)
    await flush()
    expect(f.store.activation(row.id)).toMatchObject({ status, endReason, endedAt: null })
    expect(f.store.dispatches(row.id)).toHaveLength(dispatches)
    expect(f.store.laneActivations(bot, 'chat', ['queued', 'running'])).toEqual([])
  })

  it('leaves a turn its owner stopped stopped, though the question it had asked is lost', async () => {
    await open({ protects: false })
    const { row, payload } = await begin()
    ask(row.id)
    const stopping = f.bots.stop(row.id, 'local')
    await flush()
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    await stopping
    expect(f.store.activation(row.id)).toMatchObject({ status: 'cancelled', endReason: 'stopped' })
    await f.restart()
    expect(f.store.groupQuestion(row.id)).toBeUndefined()
    for (const endReason of ['stopped', 'grant_replaced', 'grant_revoked']) {
      f.store.run('UPDATE bot_activations SET end_reason = ? WHERE id = ?', endReason, row.id)
      expect(f.store.groupTurnLost(f.store.activation(row.id)!)).toBe(false)
    }
    expect(await turns().mention(asking())).toEqual({})
    await flush()
    expect(f.store.activation(row.id)).toMatchObject({ status: 'cancelled' })
    expect(f.store.laneActivations(bot, 'chat', ['queued', 'running'])).toEqual([])
    // Cancelled as Mousse quit: nobody decided that.
    for (const endReason of ['cancelled', 'daemon_restart']) {
      f.store.run('UPDATE bot_activations SET end_reason = ? WHERE id = ?', endReason, row.id)
      expect(f.store.groupTurnLost(f.store.activation(row.id)!)).toBe(true)
    }
  })

  it.each([['Mousse quit', false], ['its owner stopped it', true]] as const)('asks again for a turn that was about to go on only when nobody decided its end: %s', async (_who, stopped) => {
    await open({ protects: false })
    const { row, payload } = await begin()
    ask(row.id)
    // Its next dispatch waits to start.
    await finish(f, payload, 'failed', { outcome: { error: '[provider_turn_cap] Reached maximum number of turns (30)' } })
    expect(f.runs.getRun(f.store.lastMainDispatch(row.id)!.runId!)?.status).toBe('queued')
    if (stopped) await f.bots.stop(row.id, 'local')
    await f.restart()
    const ended = f.store.activation(row.id)!
    expect(ended).toMatchObject(stopped ? { status: 'cancelled', endReason: 'stopped' } : { status: 'failed', endReason: GROUP_WORDS_LOST })
    const answered = turns().mention(asking())
    await flush()
    const again = f.store.laneActivations(bot, 'chat', ['queued', 'running'])
    expect(again).toHaveLength(stopped ? 0 : 1)
    if (stopped) return expect(await answered).toEqual({})
    await finish(f, (await start(f, again[0]!.id)).payload, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
  })

  it.each([['taken back', 'grant_revoked'], ['replaced by less', 'grant_replaced']] as const)('leaves a turn ended when what it may do was %s, though the question it had asked is lost, and answers the next mention', async (_how, endReason) => {
    await open({ protects: false })
    const { row, payload } = await begin()
    ask(row.id)
    const held = f.store.activeGrant(bot)!.manifest
    const approve = (permissions: typeof held) => {
      const entry = f.host.definitions.get(bot)
      const revision = f.host.definitions.publishRevision({ ...(entry.published ?? entry.draft), permissions })
      f.store.setPublished(bot, revision.revision!)
      f.bots.approve(bot, botManifestDigest(revision.permissions))
    }
    if (endReason === 'grant_revoked') f.bots.revoke(bot)
    else approve({ ...held, budget: { ...held.budget, maxUsd: 0.5 } })
    await finish(f, payload, 'interrupted', { outcome: { interruptedBy: 'user' } })
    await flush()
    // Approved again, so nothing but how it ended keeps the turn from being asked anew.
    if (endReason === 'grant_revoked') approve(held)
    expect(f.store.activation(row.id)).toMatchObject({ status: 'cancelled', endReason })
    await f.restart()
    expect(f.store.groupQuestion(row.id)).toBeUndefined()
    expect(await turns().mention(asking())).toEqual({})
    await flush()
    expect(f.store.laneActivations(bot, 'chat', ['queued', 'running'])).toEqual([])
    const next = turns().mention(asking('2'))
    await flush()
    await finish(f, (await start(f, running().id)).payload, 'completed', { text: ANSWER })
    expect(await next).toEqual({ reply: ANSWER })
  })

  it('asks the bot again once at most, also when its second answer is lost too', async () => {
    await open({ protects: false })
    for (const turn of [1, 2]) {
      const answered = turns().mention(asking())
      await flush()
      const { payload } = await start(f, running().id)
      await finish(f, payload, 'completed', { text: `${turn} ${ANSWER}` })
      await answered
      await f.restart()
    }
    expect(await turns().mention(asking())).toEqual({})
    expect(f.store.laneActivations(bot, 'chat', ['running', 'queued'])).toEqual([])
  })

  it('waits for a paused bot to be resumed before it asks again', async () => {
    await open({ protects: false })
    await begin()
    await f.restart()
    f.bots.service.pause(bot)
    await expect(turns().mention(asking())).rejects.toThrow(TurnUnread)
    f.bots.service.resume(bot)
    await flush()
    const answered = turns().mention(asking())
    await flush()
    const { payload } = await start(f, running().id)
    await finish(f, payload, 'completed', { text: ANSWER })
    expect(await answered).toEqual({ reply: ANSWER })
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
    const { row, payload } = await begin('9')
    await finish(f, payload, 'completed', { text: OLD_ANSWER })
    await flush()
    const turn = f.store.activation(row.id)!
    const notices = `thread:bot:${bot}:notices`
    f.store.run("INSERT INTO bot_threads(thread_id, bot_id, role, key) VALUES(?, ?, 'home', '@notices')", notices, bot)
    f.store.run('UPDATE bot_activations SET trigger_json = ?, result = ?, thread_id = ? WHERE id = ?', JSON.stringify({ ...turn.trigger, input: OLD, wordsApart: undefined }), OLD_ANSWER, notices, row.id)
    f.store.run("DELETE FROM bot_memory_state WHERE bot_id = ? AND key GLOB 'group-words:*'", bot)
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

  it.each(['mousse:unkept:1:example', 'mousse:sealed:1:AAAA', '[Mousse] A newer version of Mousse saved this message'])('stays when what it says looks like Mousse’s own marks: %s', async (text) => {
    await open()
    OLD = OLD_ANSWER = text
    const id = await legacy()
    const before = dump()
    await f.restart()
    expect(await turns().mention(asking('9'))).toMatchObject({ reply: text })
    expect(f.store.activation(id)).toMatchObject({ trigger: { input: text }, result: text })
    expect(dump()).toEqual(before)
  })

  it.each([['with a vault', {}], ['with the vault away', { answers: false }], ['without a vault', { protects: false }]] as const)('is read as before and stays as it is, %s, while new turns in the same chat are protected', async (_how, vault) => {
    await open()
    const id = await legacy()
    const before = dump()
    expect(old.bot_messages.length).toBeGreaterThan(1)
    Object.assign(state, vault)
    await f.restart()
    expect(turns().said!(asking('9'))).toMatchObject({ replies: [OLD_ANSWER], question: { question: 'legacy-question?' } })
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
