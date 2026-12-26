/**
 * A bot asks a Group channel a question, and the first valid answer carries it on: over the real bot engine, a real
 * `bots.db` and the real bridge state on disk; only the provider and the Group server are scripted. The server is one
 * ordered log that every person writes to, as Spaces keeps it.
 *
 * - who: the one who asked, another allowed person, one never allowed, one taken off after answering, one who left
 * - what: a choice, own words, a choice never offered, an answer from another channel, a forged settlement
 * - when: two at once, after it is settled, replayed, across a restart, while the connection is down, while access or the
 *   bound bot changes between any two steps, while the bot can't start
 * - never: the owner's private chat, an owner action, a second turn for one answer
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { questionAsksOf } from '../../../src/shared/bots/personal/questions'
import { groupAnswerText, groupQuestionText, groupSettlementText, readGroupQuestion, readGroupSettlement, type GroupAnswer } from '../../../src/shared/groupQuestions'
import type { GroupSendGuard } from '../../../src/mms/groups/GroupService'
import { GROUP_BOT_METHODS } from '../../../src/shared/groups'
import { BotMemoryStore } from '../../../src/mms/bots/memory/BotMemoryStore'
import { GroupBotBridge, fileBridgeStore, type GroupBotBinding } from '../../../src/mms/groups/bots/GroupBotBridge'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { osVault } from '../../fixtures/osVault'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

// Bots answer in a Group only in a build with Groups.
vi.mock('../../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: true }))

const id = (c: string) => c.repeat(32)
const [groupId, botId, general, design, ana, ben, eve] = ['a', 'b', 'c', 'd', '1', '2', '3'].map(id)

const names: Record<string, string> = { [ana]: 'Ana', [ben]: 'Ben', [eve]: 'Eve' }

type Row = { messageId: string; sequence: string; channelId: string; memberId: string; text: string; botId?: string; mentions?: string[] }
let f: BotFixture
let dir: string
let binding: GroupBotBinding
let log: Row[]
let members: string[]
let inDesign: string[]
let offline: string | undefined
/** The message arrives, and the client's answer to it is lost. */
let loseReceipt: ((opId: string) => boolean) | undefined
/** Runs before a call is answered: what changes while the bridge waits. */
let during: ((method: string, input: Record<string, string>) => void) | undefined
let bridge: GroupBotBridge
let vault: { answers: boolean; protects?: boolean }
let timeoutMs: number | undefined
/** The channel's messages are numbered from here. */
let start0 = 0
let codec: ReturnType<typeof osVault>
/** The vault as the bot's own records see it. */
/** Asked at each text of the bot's records that the vault opens: whether it does not answer this time. */
let readFails: (() => boolean) | undefined
let botVault: { answers: boolean; protects?: boolean }
const kept = () => fileBridgeStore(dir, {}, () => codec)

const post = (row: Omit<Row, 'messageId' | 'sequence'>) => {
  const sequence = String(Number(log.at(-1)?.sequence ?? start0) + 1)
  const message = { messageId: sequence.padStart(32, '0'), sequence, ...row }
  log.push(message)
  return message
}
const mention = (memberId: string, text: string, channelId = general) => post({ channelId, memberId, text, mentions: [botId] })
const answer = (memberId: string, words: string, over: Partial<GroupAnswer> = {}, channelId = general) =>
  mention(memberId, groupAnswerText({ question: asked().question, answer: words, ...over }), channelId)
const byBot = () => log.filter((m) => m.botId)
const asked = () => byBot().flatMap((m) => readGroupQuestion(m.text)?.question ?? []).at(-1)!
const settled = () => byBot().flatMap((m) => readGroupSettlement(m.text) ?? [])
const turns = () => f.store.listActivations(binding.mousseBotId).filter((a) => a.idempotencyKey.startsWith('botmsg:'))

// As the client does: which bot wrote a message, and whom it mentions, only when asked for.
const page = (rows: Row[], input: object) => ('includeMeta' in input ? rows : rows.map(({ botId: _bot, mentions: _mentions, ...row }) => row))

let callAs: (method: string, input: Record<string, string>) => Promise<unknown>
function open() {
  const replies = new Map<string, Row>()
  const call = async (method: string, input: Record<string, string>) => {
    during?.(method, input)
    if (offline === method) throw Object.assign(new Error('offline'), { code: 'unavailable' })
    switch (method) {
      case 'groups.bots.mentions': {
        const rows = log.filter((m) => !m.botId && m.mentions?.includes(botId) && Number(m.sequence) > Number(input.after ?? 0))
        return { groupId, botId, start: '0', head: String(log.length), mentions: rows.map((m) => ({ ...m, cursor: m.sequence })) }
      }
      case 'groups.info':
        return { groupId, channels: [], bots: [{ botId }], members: members.map((memberId) => ({ memberId, name: names[memberId] })) }
      case 'groups.channels.info':
        return { channelId: input.channelId, isGeneral: input.channelId === general, adminsOnly: false, botIds: [botId], memberIds: input.channelId === general ? [] : inDesign }
      case 'groups.history':
        return { head: String(log.length), messages: page(log.filter((m) => m.channelId === input.channelId && Number(m.sequence) < Number(input.before)).slice(-12), input) }
      case 'groups.bots.reply': {
        const sent = replies.get(input.opId) ?? post({ channelId: input.channelId, memberId: ana, botId, text: input.text })
        replies.set(input.opId, sent)
        if (loseReceipt?.(input.opId)) throw Object.assign(new Error('lost'), { code: 'unavailable' })
        return sent
      }
      case 'groups.bots.reply.status':
        return replies.has(input.opId) ? { state: 'committed', ...replies.get(input.opId) } : { state: 'not_committed', messageId: id('9') }
    }
    throw new Error(`unexpected ${method}`)
  }
  callAs = call
  return () =>
    new GroupBotBridge(
      { call: call as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] },
      engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40, timeoutMs }),
      kept(),
      () => binding
    )
}
let restart: () => GroupBotBridge

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'group-questions-'))
  botVault = { answers: true }
  const own = osVault(botVault)
  readFails = undefined
  f = botFixture({ codec: () => ({ ...own, decrypt: (sealed) => (readFails?.() ? null : own.decrypt(sealed)) }) })
  await f.bots.reconcileOnStartup()
  const bot = await createBot(f, { name: 'Notes', reply: 'Hello.' })
  binding = { groupId, botId, mousseBotId: bot.botId, allowed: [ana, ben] }
  log = []
  members = [ana, ben, eve]
  inDesign = [ana, ben, eve]
  offline = during = loseReceipt = undefined
  vault = { answers: true }
  timeoutMs = undefined
  start0 = 0
  codec = osVault(vault)
  restart = open()
  bridge = restart()
})
afterEach(() => {
  f.close()
  rmSync(dir, { recursive: true, force: true })
})

/** The bot's running Group turn, as its provider gets it. */
async function turn() {
  await expect.poll(() => f.store.laneActivations(binding.mousseBotId, 'chat', ['running']).length).toBe(1)
  await flush()
  const row = f.store.laneActivations(binding.mousseBotId, 'chat', ['running'])[0]!
  const started = await start(f, row.id)
  return {
    ...started,
    may: (tool: string) => started.prepared.authority.check({ kind: 'app', tool, args: {} }).ok,
    ask: (args: Record<string, unknown>) => {
      const asks = questionAsksOf(args)
      if ('problem' in asks) throw new Error(asks.problem)
      return f.bots.askOwner(binding.mousseBotId, row.id, asks)
    },
    end: (text: string) => finish(f, started.payload, 'completed', { text })
  }
}
const COLOUR = { question: 'Which colour?', choices: ['Blue', { label: 'Red', detail: 'As last year' }] }

/** Ana mentions the bot, and it asks the channel. */
async function askColour(channelId = general, args: Record<string, unknown> = COLOUR) {
  mention(ana, 'make the poster', channelId)
  const poll = bridge.poll(binding)
  const first = await turn()
  expect(first.ask(args)).toMatchObject({ asked: true })
  await first.end('I can do that.')
  await poll
}
/** Reads the channel, and lets the turn an answer starts say this. */
async function carryOn(text = 'Here is the poster.') {
  const poll = bridge.poll(binding)
  const next = await turn()
  await next.end(text)
  await poll
  return next.prepared.prompt
}

describe('a question in a Group', () => {
  it('is posted once in the channel with what the bot said, and never in the owner’s own chat', async () => {
    await askColour(design)
    expect(byBot()).toHaveLength(1)
    expect(byBot()[0]).toMatchObject({ channelId: design })
    expect(readGroupQuestion(byBot()[0]!.text)).toMatchObject({
      lead: 'I can do that.',
      question: { question: 'Which colour?', choices: [{ label: 'Blue' }, { label: 'Red', detail: 'As last year' }], other: true }
    })
    expect(f.store.all('SELECT id FROM bot_questions')).toEqual([])
    await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
  })

  it('carries on in the same channel when someone else who may mention the bot answers, with what was asked', async () => {
    await askColour(design)
    answer(ben, 'Blue', {}, design)
    const prompt = await carryOn()
    expect(settled()).toEqual([{ question: 'Which colour?', words: 'Answered by Ben: Blue' }])
    for (const words of ['make the poster', 'Which colour?', 'Blue', `member ${ana.slice(0, 8)}`, `from member ${ben.slice(0, 8)}`]) expect(prompt).toContain(words)
    expect(byBot().map((m) => m.channelId)).toEqual([design, design, design])
    expect(byBot().at(-1)!.text).toBe('Here is the poster.')
  })

  it('counts the first of two answers for everyone, and later or repeated ones start nothing', async () => {
    await askColour()
    answer(ben, 'Red')
    answer(ana, 'Blue')
    await carryOn()
    answer(ana, 'Blue')
    await bridge.poll(binding)
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Red'])
    expect(turns()).toHaveLength(2)
  })

  it.each([
    ['was never allowed', eve, () => {}],
    ['was taken off after answering', ben, () => void (binding = { ...binding, allowed: [ana] })],
    ['left the Group after answering', ben, () => void (members = [ana])],
  ] as const)('skips an answer from a person who %s, and takes the next', async (_name, person, change) => {
    await askColour()
    answer(person, 'Red')
    change()
    await bridge.poll(binding)
    expect(settled()).toEqual([])
    expect(turns()).toHaveLength(1)
    answer(ana, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ana: Blue'])
  })

  it('takes an answer from a person allowed only after it was asked', async () => {
    await askColour()
    binding = { ...binding, allowed: [ana, ben, eve] }
    answer(eve, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Eve: Blue'])
  })

  it('skips an answer from a person no longer in a private channel', async () => {
    await askColour(design)
    answer(ben, 'Blue', {}, design)
    inDesign = [ana]
    await bridge.poll(binding)
    expect(settled()).toEqual([])
  })

  it('takes only what the question offers, in its own channel', async () => {
    await askColour(general, { ...COLOUR, other: false })
    answer(ben, 'Green')
    await bridge.poll(binding)
    expect(settled()).toEqual([])
    expect(turns()).toHaveLength(1)
  })

  it('takes a quote of anything else, or of what it asked in another channel, as an ordinary mention', async () => {
    await askColour(design)
    for (const [question, channelId] of [['Which size?', design], ['Which colour?', general]] as const) {
      const before = turns().length
      answer(ben, 'Blue', { question }, channelId)
      expect(await carryOn('Sure.')).toContain(`> ${question}`)
      expect(turns()).toHaveLength(before + 1)
    }
    expect(settled()).toEqual([])
  })

  it('never takes a late answer to one question for the same question asked again', async () => {
    await askColour(general, { ...COLOUR, choices: ['Blue', 'Red'] })
    const first = asked().question
    answer(ben, 'Red')
    await carryOn()
    // Asked in the same words, also after a restart, while a late and a repeated answer to the first are on their way.
    bridge = restart()
    await askColour(general, { ...COLOUR, choices: ['Blue', 'Red'] })
    expect([first, asked().question]).toEqual(['Which colour?', 'Which colour? (asked again)'])
    answer(ana, 'Red', { question: first })
    answer(ben, 'Red', { question: first })
    await bridge.poll(binding)
    expect(settled()).toHaveLength(1)
    answer(ana, 'Blue')
    await carryOn()
    expect(settled()).toEqual([
      { question: 'Which colour?', words: 'Answered by Ben: Red' },
      { question: 'Which colour? (asked again)', words: 'Answered by Ana: Blue' }
    ])
    // In another channel it is new: nothing there tells that it was asked elsewhere.
    await askColour(design)
    expect(asked().question).toBe('Which colour?')
  })

  it.each([['known', false], ['not known', true]] as const)('does not count words sent before the question, when its place is %s', async (_name, lost) => {
    if (lost) forgets('group-question-')
    // Both are there before the bot reads the channel.
    mention(ana, 'make the poster')
    mention(ben, '> Which colour?\n\nRed')
    const poll = bridge.poll(binding)
    const first = await turn()
    first.ask(COLOUR)
    await first.end('I can do that.')
    await poll
    expect(settled()).toEqual([])
    expect(turns()).toHaveLength(1)
    if (lost) await bridge.poll(binding)
    // Far below other messages it still counts.
    for (let i = 0; i < 1300; i++) post({ channelId: general, memberId: eve, text: `chat ${i}` })
    answer(ben, 'Blue')
    await carryOn()
    expect(settled()).toEqual([{ question: 'Which colour?', words: 'Answered by Ben: Blue' }])
  })

  it('does not take an old question of the same words for the new one, should the bot have lost its state', async () => {
    post({ channelId: general, memberId: ana, botId, text: groupQuestionText({ question: 'Which colour?', choices: [{ label: 'Blue' }], other: true }) })
    forgets('group-question-')
    mention(ana, 'make the poster')
    mention(ben, '> Which colour?\n\nRed')
    const poll = bridge.poll(binding)
    const first = await turn()
    first.ask(COLOUR)
    await first.end('I can do that.')
    await poll
    expect(settled()).toEqual([])
    expect(turns()).toHaveLength(1)
  })

  /** Everything the bridge has on disk. */
  const onDisk = () => readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join()

  it('leaves no words readable on disk, whether it is open, answered or being carried on with', async () => {
    const seen: string[] = []
    during = () => void seen.push(onDisk())
    await askColour()
    seen.push(onDisk())
    answer(ben, 'Teal, like the logo')
    await carryOn()
    expect(seen.length).toBeGreaterThan(5)
    expect(seen.join()).toContain('"answered":[{')
    for (const words of ['colour', 'Blue', 'last year', 'poster', 'Teal']) expect(seen.join()).not.toContain(words)
  })

  it.each([['the vault is away', true], ['a restart without a vault lost its words', false]] as const)('is answered as ever when %s: the channel has them', async (_name, sealed) => {
    vault.answers = sealed
    await askColour()
    vault.answers = false
    bridge = restart()
    answer(ben, 'Green, of no choice')
    const prompt = await carryOn()
    for (const words of ['make the poster', 'Which colour?', 'Green, of no choice']) expect(prompt).toContain(words)
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Green, of no choice'])
    expect(turns()).toHaveLength(2)
    for (const words of ['colour', 'poster', 'Green']) expect(onDisk()).not.toContain(words)
  })

  it('still takes only what it offers when its words come from the channel', async () => {
    await askColour(general, { ...COLOUR, other: false })
    vault.answers = false
    bridge = restart()
    answer(ben, 'Green')
    await bridge.poll(binding)
    expect(settled()).toEqual([])
    answer(ben, 'Red')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Red'])
  })

  it('waits while neither the vault nor the channel can be read, and loses no answer', async () => {
    await askColour()
    vault.answers = false
    bridge = restart()
    answer(ben, 'Blue')
    offline = 'groups.history'
    await expect(bridge.poll(binding)).rejects.toThrow('offline')
    offline = undefined
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it('stays sealed when the vault goes away while the bot is still at work', async () => {
    during = (method) => { if (method === 'groups.bots.reply') vault.answers = false }
    await askColour()
    during = undefined
    bridge = restart()
    vault.answers = true
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it.each([['is away', true], ['never was', false]] as const)('tells and carries on once with an answer that counted before a stop, when the vault %s', async (_name, sealed) => {
    vault.answers = sealed
    await askColour()
    answer(ben, 'Blue')
    offline = 'groups.bots.reply'
    void bridge.poll(binding).catch(() => undefined)
    const cut = await turn()
    expect(settled()).toEqual([])
    vault.answers = false
    offline = undefined
    bridge = restart()
    const poll = bridge.poll(binding)
    await expect.poll(() => settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
    await cut.end('Here is the poster.')
    await poll
    vault.answers = sealed
    bridge = restart()
    await bridge.poll(binding)
    expect(settled()).toHaveLength(1)
    expect(byBot().filter((m) => m.text === 'Here is the poster.')).toHaveLength(1)
    expect(turns()).toHaveLength(2)
  })

  it('is not answered or closed by a person who may not answer, while the vault is away', async () => {
    await askColour()
    vault.answers = false
    bridge = restart()
    answer(eve, 'Red')
    await bridge.poll(binding)
    expect(settled()).toEqual([])
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  /** Open questions of the bot that stand in the channel. */
  const opened = (n: number) => Array.from({ length: n }, (_, i) => {
    const question = { question: `Old ${i}?`, choices: [{ label: 'Blue' }], other: true }
    const { sequence } = post({ channelId: general, memberId: ana, botId, text: groupQuestionText(question) })
    const key = createHash('sha256').update(`${general}\n${question.question}`).digest('hex').slice(0, 32)
    return { questionId: createHash('md5').update(`${start0} ${key}`).digest('hex'), key, mousseBotId: binding.mousseBotId, channelId: general, since: '0', at: sequence, asker: ana, text: { ...question, asked: 'hi' } }
  })
  const seed = (questions: ReturnType<typeof opened>, over = {}) => kept().save(binding, { handled: [], pending: [], caughtUp: true, cursor: log.at(-1)?.sequence ?? '0', questions, ...over })
  const stands = () => kept().load(binding)
  const closed = () => settled().filter((s) => s.words === 'Closed without an answer.').map((s) => s.question)
  /** No question may be posted for now. */
  const stuck = () => { during = (method, input) => { if (method === 'groups.bots.reply' && input.opId!.startsWith('group-question-')) throw Object.assign(new Error('busy'), { code: 'busy' }) } }

  it.each([['can be read', true], ['are sealed and the vault is away', false]] as const)('closes the oldest for all to see to make room, when they %s, and never the new one', async (_name, readable) => {
    seed(opened(16))
    vault.answers = readable
    for (const n of [1, 2, 3]) {
      bridge = restart()
      await askColour(general, { ...COLOUR, question: `New ${n}?` })
      expect(stands().questions).toHaveLength(16)
    }
    expect(closed()).toEqual(['Old 0?', 'Old 1?', 'Old 2?'])
    // Every one that is still open can be answered, whatever happened to the vault.
    vault.answers = true
    for (const question of ['Old 3?', 'Old 15?', 'New 1?', 'New 3?']) {
      answer(ben, 'Blue', { question })
      await carryOn()
      expect(settled().at(-1)).toEqual({ question, words: 'Answered by Ben: Blue' })
    }
  }, 60_000)

  it('forgets without a word only a question that is not in the channel any more', async () => {
    const questions = opened(16)
    // Removed by the Group's retention.
    log = log.filter((m) => m.sequence !== questions[0]!.at)
    seed(questions.map((q) => ({ ...q, text: undefined as never })))
    await askColour()
    expect(closed()).toEqual([])
    expect(stands().questions).toHaveLength(16)
  })

  it('posts every question that waited, and closes none before it was posted', async () => {
    stuck()
    for (let i = 0; i < 18; i++) await askColour(general, { ...COLOUR, question: `Waits ${i}?` })
    expect([byBot().length, stands().questions?.length]).toEqual([0, 18])
    during = undefined
    // Whatever the vault does: the bot's own record has the words. Then the two oldest make room, once they stand there.
    vault.answers = false
    bridge = restart()
    await bridge.poll(binding)
    expect(byBot().filter((m) => readGroupQuestion(m.text))).toHaveLength(18)
    expect(closed()).toEqual(['Waits 0?', 'Waits 1?'])
    vault.answers = true
    for (const question of ['Waits 17?', 'Waits 2?']) {
      answer(ben, 'Blue', { question })
      await carryOn()
    }
    await askColour()
    expect(closed().length + settled().filter((s) => s.words.startsWith('Answered')).length + stands().questions!.length).toBe(19)
    // Each was answered, was closed for all to see after it stood there, or is open.
    for (const { question } of settled()) {
      const at = (read: (m: Row) => boolean) => log.findIndex(read)
      expect(at((m) => readGroupQuestion(m.text)?.question.question === question)).toBeLessThan(at((m) => readGroupSettlement(m.text)?.question === question))
    }
  }, 60_000)

  it('refuses the sixty-fifth while none was posted, and lets the bot ask again once they are', async () => {
    const waiting = opened(64).map(({ at: _at, ...q }) => q)
    log = []
    const pending = waiting.map((q) => ({ opId: `group-question-${q.questionId}`, channelId: general, memberId: ana, mousseBotId: binding.mousseBotId, text: groupQuestionText(q.text), dispatched: false }))
    kept().save(binding, { handled: [], pending, caughtUp: true, cursor: '0', questions: waiting })
    stuck()
    ;(f.bots as unknown as { host: { groupMayAsk?: () => boolean } }).host.groupMayAsk = () => bridge.mayAsk(binding)
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding)
    const full = await turn()
    expect(full.ask(COLOUR)).toMatchObject({ asked: false, text: expect.stringContaining('Too many of your questions') })
    await full.end('I will ask later.')
    await poll
    expect(byBot().map((m) => m.text)).toEqual(['I will ask later.'])
    expect(stands().questions).toHaveLength(64)
    during = undefined
    bridge = restart()
    await bridge.poll(binding)
    expect(byBot().filter((m) => readGroupQuestion(m.text))).toHaveLength(64)
    await askColour()
    expect(asked().question).toBe('Which colour?')
    expect(stands().questions).toHaveLength(16)
    expect(closed()).toHaveLength(49)
  }, 60_000)

  it.each([['its reply', false], ['its question', true]] as const)('posts %s once after a restart, though the vault was down and it had not gone out', async (_name, asks) => {
    vault.answers = false
    during = (method) => { if (method === 'groups.bots.reply') throw Object.assign(new Error('busy'), { code: 'busy' }) }
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding)
    const first = await turn()
    if (asks) expect(first.ask(COLOUR)).toMatchObject({ asked: true })
    await first.end('I can do that.')
    await poll
    for (let i = 0; i < 3; i++) {
      bridge = restart()
      await bridge.poll(binding)
    }
    expect(byBot()).toEqual([])
    expect(onDisk()).not.toContain('I can do that')
    during = undefined
    bridge = restart()
    await bridge.poll(binding)
    await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
    expect(byBot()[0]!.text).toContain('I can do that.')
    if (!asks) return
    expect(asked().question).toBe('Which colour?')
    answer(ben, 'Blue')
    expect(await carryOn()).toContain('make the poster')
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  /** The bot's own record can't be opened for now. */
  const unreadable = () => {
    const { turnReplies, groupQuestion } = f.store
    f.store.turnReplies = f.store.groupQuestion = () => { throw new Error('vault is down') }
    return () => Object.assign(f.store, { turnReplies, groupQuestion })
  }

  it('waits, and holds nothing else up, while neither the vault nor the bot’s record can be read', async () => {
    vault.answers = false
    stuck()
    await askColour()
    during = undefined
    const readable = unreadable()
    for (let i = 0; i < 2; i++) {
      bridge = restart()
      await bridge.poll(binding)
    }
    expect(byBot()).toEqual([])
    expect(stands()).toMatchObject({ pending: [{ dispatched: false }], questions: [{ channelId: general }] })
    readable()
    await bridge.poll(binding)
    await bridge.poll(binding)
    expect(byBot().map((m) => readGroupQuestion(m.text)?.question.question)).toEqual(['Which colour?'])
  })

  it('posts what a turn said once it can be read, when that failed right as the turn ended', async () => {
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding).then(() => 'read', (error: Error) => error.message)
    const first = await turn()
    first.ask(COLOUR)
    const readable = unreadable()
    await first.end('I can do that.')
    expect(await poll).toBe('what the bot said cannot be read now: vault is down')
    expect([byBot().length, stands().asking?.length]).toEqual([0, 1])
    // Again and again, also after a restart: it stays, and what others write is read.
    bridge = restart()
    const chat = mention(eve, 'and hello')
    await expect(bridge.poll(binding)).rejects.toThrow()
    expect(stands().handled).toContain(chat.messageId)
    readable()
    bridge = restart()
    await bridge.poll(binding)
    expect(byBot().filter((m) => readGroupQuestion(m.text))).toHaveLength(1)
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  }, 60_000)

  it('takes what a slow turn asked only when it has ended, and reads what others write meanwhile', async () => {
    timeoutMs = 60
    vault.answers = false
    bridge = restart()
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding).then(() => '', (error: Error) => error.message)
    const slow = await turn()
    expect(await poll).toContain('has not ended')
    // It asks only now.
    expect(slow.ask(COLOUR)).toMatchObject({ asked: true })
    const chat = mention(eve, 'hello')
    await expect(bridge.poll(binding)).rejects.toThrow('has not ended')
    expect(stands().handled).toContain(chat.messageId)
    expect(byBot()).toEqual([])
    await slow.end('I can do that.')
    for (let i = 0; i < 2; i++) await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
    expect(asked().question).toBe('Which colour?')
    expect(turns()).toHaveLength(1)
  })

  it('never posts other words than were first kept, though the bot’s record has more by now', async () => {
    vault.answers = false
    stuck()
    await askColour()
    during = undefined
    const { turnReplies } = f.store
    f.store.turnReplies = (id) => [...turnReplies.call(f.store, id), 'From memory: the budget is 9000.']
    bridge = restart()
    await bridge.poll(binding)
    f.store.turnReplies = turnReplies
    expect(byBot().map((m) => m.text)).toEqual([groupQuestionText({ question: 'Which colour?', choices: [{ label: 'Blue' }, { label: 'Red', detail: 'As last year' }], other: true }, 'I can do that.')])
  })

  it('still has a question after hundreds of newer ones, and drops one a month after its turn', async () => {
    await askColour()
    const [first] = turns()
    for (let i = 0; i < 300; i++) f.store.saveGroupQuestion(binding.mousseBotId, `none-${i}`, { question: `${i}?`, choices: [], other: true })
    expect(f.store.groupQuestion(first!.id)).toMatchObject({ question: 'Which colour?' })
    f.clock.now += 31 * 86_400_000
    await askColour()
    expect(f.store.groupQuestion(first!.id)).toBeUndefined()
  })

  it.each([['the Group removed the message it was asked in', true], ['the record of what it rests on failed for a moment', false]] as const)('posts what an ended turn asked though %s', async (_name, removed) => {
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding).catch(() => undefined)
    const first = await turn()
    first.ask(COLOUR)
    const readable = unreadable()
    await first.end('I can do that.')
    await poll
    readable()
    if (removed) log = [post({ channelId: general, memberId: eve, text: 'later' })]
    bridge = restart()
    await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
    expect(asked().question).toBe('Which colour?')
  })

  it('posts what an ended turn asked without asking the engine again, whatever that would say', async () => {
    timeoutMs = 60
    bridge = restart()
    mention(ana, 'make the poster')
    const poll = expect(bridge.poll(binding)).rejects.toThrow('has not ended')
    const slow = await turn()
    await poll
    // The engine fails while the turn goes on: that is no refusal.
    const { receiveBotMessage } = f.bots
    f.bots.receiveBotMessage = async () => { throw new Error('disk') }
    const cut = stands()
    kept().save(binding, { ...cut, asking: cut.asking!.map(({ slow: _slow, ...a }) => a) })
    bridge = restart()
    await expect(bridge.poll(binding)).rejects.toThrow('disk')
    expect(stands().asking).toHaveLength(1)
    slow.ask(COLOUR)
    await slow.end('I can do that.')
    bridge = restart()
    await bridge.poll(binding)
    f.bots.receiveBotMessage = receiveBotMessage
    expect(asked().question).toBe('Which colour?')
    expect(byBot()).toHaveLength(1)
  })

  it.each([['hands them over', true], ['has none', false]] as const)('posts a question with the words that were not in the record yet, when the engine %s', async (_name, has) => {
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding).catch(() => undefined)
    const first = await turn()
    first.ask(COLOUR)
    const readable = unreadable()
    await first.end('Use the April budget.')
    await poll
    readable()
    // Mousse stopped before the reply was written to the bot's chat.
    const { turnReplies } = f.store
    const { receiveBotMessage } = f.bots
    f.store.turnReplies = () => []
    f.bots.receiveBotMessage = async (...input) => {
      const done = await receiveBotMessage.call(f.bots, ...input)
      // As `postReply` does: into the record first.
      if (has) Object.assign(f.store, { turnReplies })
      return done
    }
    bridge = restart()
    await bridge.poll(binding)
    Object.assign(f.store, { turnReplies })
    Object.assign(f.bots, { receiveBotMessage })
    expect(byBot()).toHaveLength(1)
    expect(readGroupQuestion(byBot()[0]!.text)).toMatchObject({ lead: has ? 'Use the April budget.' : '', question: { question: 'Which colour?' } })
  })

  /** The owner has the bot forget the code: in its own record, and in what the bridge keeps. */
  const cut = (text: string) => text.replaceAll('hunter2', '[removed]')
  function forgetCode() {
    const { turnReplies, groupQuestion } = f.store
    const asks = (q: NonNullable<ReturnType<typeof groupQuestion>>) => ({ ...q, question: cut(q.question) })
    f.store.turnReplies = (id) => turnReplies.call(f.store, id).map(cut)
    f.store.groupQuestion = (id) => { const q = groupQuestion.call(f.store, id); return q && asks(q) }
    bridge.forget(binding.mousseBotId, cut)
  }
  const said = () => byBot().map((m) => m.text).join('\n')
  const busy = () => { during = (method) => { if (method === 'groups.bots.reply') throw Object.assign(new Error('busy'), { code: 'busy' }) } }

  it.each([['its own copy', true, false], ['the bot’s record', false, false], ['its own copy, locked while that was forgotten', true, true]] as const)('posts what waited without what the owner had the bot forget, from %s', async (_name, own, locked) => {
    vault.answers = own
    busy()
    mention(ana, 'what is the code?')
    const poll = bridge.poll(binding)
    await (await turn()).end('The code is hunter2.')
    await poll
    if (locked) vault.answers = false
    bridge = restart()
    forgetCode()
    vault.answers = true
    during = undefined
    bridge = restart()
    for (let i = 0; i < 2; i++) await bridge.poll(binding)
    expect(byBot().map((m) => m.text)).toEqual(['The code is [removed].'])
    expect(stands()).toMatchObject({ pending: [], asking: [] })
    expect(turns()).toHaveLength(1)
  })

  it.each([['a reply', false], ['a question', true]] as const)('stops %s on its way when what it says is forgotten right before the write', async (_name, asks) => {
    let forget = true
    const guarded = new GroupBotBridge(
      {
        call: (async (method: string, input: Record<string, string>, _signal?: undefined, _chat?: false, guard?: GroupSendGuard) => {
          if (method === 'groups.bots.reply' && forget) {
            forget = false
            forgetCode()
          }
          if (guard && !guard.still()) throw Object.assign(new Error('withdrawn'), { code: 'withdrawn', unsent: true })
          guard?.written?.(true)
          return callAs(method, input)
        }) as never,
        capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info']
      },
      engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }), kept(), () => binding
    )
    bridge = guarded
    mention(ana, 'what is the code?')
    const poll = bridge.poll(binding)
    const first = await turn()
    if (asks) first.ask({ question: 'Is hunter2 right?', choices: ['Yes', 'No'] })
    await first.end('The code is hunter2.')
    await poll
    await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
    expect(said()).not.toContain('hunter2')
    expect(said()).toContain('The code is [removed].')
    if (asks) {
      expect(asked().question).toBe('Is [removed] right?')
      answer(ben, 'Yes')
      await carryOn()
      expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Yes'])
    }
    expect(onDisk()).not.toContain('hunter2')
  })

  it.each([['waits to be told', true], ['is still open', false]] as const)('never quotes a question again that holds what was forgotten, when its result %s', async (_name, answered) => {
    mention(ana, 'help')
    const poll = bridge.poll(binding)
    const first = await turn()
    first.ask({ question: 'Is hunter2 right?', choices: ['Yes', 'No'] })
    await first.end('One thing.')
    await poll
    if (answered) {
      stuckResults()
      answer(ben, 'Yes')
      await carryOn('Good.')
      expect(settled()).toEqual([])
      during = undefined
    }
    log = log.filter((m) => !m.botId || !m.text.includes('Good.'))
    const before = byBot().length
    forgetCode()
    if (!answered) {
      answer(ben, 'Yes')
      // Carried on with, without what was forgotten.
      expect(await carryOn('Good.')).toContain('[removed]')
    }
    bridge = restart()
    await bridge.poll(binding)
    for (const m of byBot().slice(before)) expect(m.text).not.toContain('hunter2')
    expect(stands()).toMatchObject({ pending: [], questions: [], answered: [] })
  })
  const stuckResults = () => { during = (method, input) => { if (method === 'groups.bots.reply' && input.opId!.startsWith('group-settled-')) throw Object.assign(new Error('busy'), { code: 'busy' }) } }

  it('does not give the bot back in a carry-on what it was to forget of the first request', async () => {
    const request = mention(ana, 'use hunter2 for the poster')
    const poll = bridge.poll(binding)
    const first = await turn()
    first.ask(COLOUR)
    await first.end('Sure.')
    await poll
    forgetCode()
    log = log.filter((m) => m !== request)
    answer(ben, 'Blue')
    const prompt = await carryOn()
    expect(prompt).toContain('use [removed] for the poster')
    expect(prompt).not.toContain('hunter2')
  })

  it('forgets right as a poll begins, and undoes all of it when that cannot be saved', async () => {
    await askColour()
    let full = false
    const store = fileBridgeStore(dir, { rename: (from, to) => { if (full) throw new Error('disk full'); renameSync(from, to) } }, () => codec)
    store.save({ ...binding, botId: id('f') }, { handled: [], pending: [], questions: stands().questions })
    let ready = () => {}
    let first = true
    const waiting = new Promise<void>((go) => { ready = go })
    bridge = new GroupBotBridge({ call: ((method: string, input: Record<string, string>) => callAs(method, input)) as never, capabilities: async () => { if (first) { first = false; await waiting } return [...GROUP_BOT_METHODS, 'groups.channels.info'] } },
      engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }), store, () => binding)
    const colour = (text: string) => text.replaceAll('Which colour', '[removed]')
    const poll = bridge.poll(binding)
    await new Promise((next) => setTimeout(next, 5))
    full = true
    expect(() => bridge.forget(binding.mousseBotId, colour)).toThrow('disk full')
    full = false
    ready()
    await poll
    // As if it was never tried: its result is still told.
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
    await askColour(general, { ...COLOUR, question: 'Which size?' })
    first = true
    const again = bridge.poll(binding)
    bridge.forget(binding.mousseBotId, (text) => text.replaceAll('Which size', '[removed]'))
    await again
    expect(stands().questions).toMatchObject([{ gone: ['question'], text: { question: '[removed]?' } }])
  })

  /** One exchange with the code in every part of it; the owner has it forgotten at the `step`th save or call of the bridge. */
  it.each([['as it is', false], ['with a restart without a vault at each poll, and results that wait', true]] as const)('says nothing of what is forgotten once it is, at whichever step of an exchange that happens (%s)', async (_name, lost) => {
    let step = 1
    for (; step < 200; step++) {
      log = []
      start0 = step * 1000
      const old = opened(18).map((q, i) => (i < 2 ? { ...q, mousseBotId: binding.mousseBotId } : q))
      // The two that go first hold it too.
      for (const q of old.slice(0, 2)) {
        const question = `Old hunter2 ${q.text.question}`
        const m = log.find((row) => row.sequence === q.at)!
        m.text = groupQuestionText({ ...q.text, question })
        q.text = { ...q.text, question, asked: 'about hunter2' }
        q.key = createHash('sha256').update(`${general}\n${question}`).digest('hex').slice(0, 32)
      }
      vault.answers = true
      seed(old)
      if (lost) vault.answers = false
      const waited = new Set<string>()
      const { turnReplies, groupQuestion } = f.store
      let n = 0
      let from: number | undefined
      const at = () => {
        if (++n !== step) return
        from = log.length
        forgetCode()
      }
      let store = kept()
      let nested = false
      const boot = () => new GroupBotBridge(
        {
          call: (async (method: string, input: Record<string, string>, _signal?: undefined, _chat?: false, guard?: GroupSendGuard) => {
            at()
            if (guard && !guard.still()) throw Object.assign(new Error('withdrawn'), { code: 'withdrawn', unsent: true })
            // From that check to the write nothing else runs, so nothing is forgotten in this save.
            nested = true
            try { guard?.written?.(true) } finally { nested = false }
            if (lost && method === 'groups.bots.reply' && input.opId!.startsWith('group-settled-') && !waited.has(input.text!)) {
              waited.add(input.text!)
              throw Object.assign(new Error('busy'), { code: 'busy' })
            }
            return callAs(method, input)
          }) as never,
          capabilities: async () => { at(); return [...GROUP_BOT_METHODS, 'groups.channels.info'] }
        },
        engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 5 }),
        { load: (b) => store.load(b), kept: () => store.kept(), save: (b, state) => { store.save(b, state); if (!nested) { nested = true; try { at() } finally { nested = false } } } },
        () => binding
      )
      bridge = boot()
      const prompts: string[] = []
      const read = async () => {
        for (let i = 0; i < (lost ? 5 : 3); i++) {
          if (lost) {
            store = kept()
            bridge = boot()
          }
          let over = false
          const poll = bridge.poll(binding).catch(() => undefined).then(() => { over = true })
          while (!over) {
            if (f.store.laneActivations(binding.mousseBotId, 'chat', ['running']).length) {
              const forgotten = from !== undefined
              const now = await turn()
              const carriesOn = now.prepared.prompt.includes('The answer that counts')
              if (forgotten) prompts.push(now.prepared.prompt)
              // Once it is forgotten the bot does not say it any more.
              const code = forgotten ? 'it' : 'hunter2'
              if (!carriesOn) now.ask({ question: `Is ${code} right?`, choices: ['Yes', 'No'] })
              await now.end(carriesOn ? `Done with ${code}.` : `About ${code}.`)
            }
            await new Promise((next) => setTimeout(next, 1))
          }
          await poll
        }
      }
      const request = mention(ana, 'help with hunter2')
      await read()
      const open = byBot().flatMap((m) => readGroupQuestion(m.text)?.question ?? []).at(-1)
      if (open?.question.startsWith('Is ')) mention(ben, groupAnswerText({ question: open.question, answer: 'Yes' }))
      log = log.filter((m) => m !== request)
      await read()
      Object.assign(f.store, { turnReplies, groupQuestion })
      const name = `step ${step}`
      if (from === undefined) break
      for (const m of log.slice(from).filter((row) => row.botId)) expect(m.text, name).not.toContain('hunter2')
      // Of what led to its question nothing comes back, kept or read again from the channel.
      for (const prompt of prompts.filter((words) => words.includes('Earlier in this channel')))
        expect(prompt.slice(prompt.indexOf('Earlier in this channel')), name).not.toContain('hunter2')
      const left = JSON.stringify(kept().load(binding))
      expect(left, name).not.toContain('hunter2')
      expect(kept().load(binding), name).toMatchObject({ pending: [], asking: [], answered: [] })
    }
    expect(step).toBeGreaterThan(20)
    expect(step).toBeLessThan(200)
  }, 240_000)

  it.each([['a quote and a backslash', 'pa"ss\\word'], ['a line break', 'two\nlines'], ['a name of its own fields', 'question']])('forgets a word with %s, and nothing else', async (_name, word) => {
    vault.answers = false
    const question = { questionId: id('6'), key: 'k', mousseBotId: binding.mousseBotId, channelId: general, since: '1', asker: ana, text: { question: 'Which colour?', choices: [{ label: 'Blue' }], other: true, asked: `with ${word}` } }
    const waits = (opId: string, text: string) => ({ opId, channelId: general, memberId: ana, mousseBotId: binding.mousseBotId, text, dispatched: false })
    const store = kept()
    store.save(binding, { handled: [], pending: [waits('one', `It is ${word}.`), waits('two', 'Hello.')], questions: [question] })
    const forgetful = new GroupBotBridge({ call: async () => ({}) as never, capabilities: async () => [] }, { mention: async () => ({}) }, store)
    forgetful.forget(binding.mousseBotId, (text) => text.replaceAll(word, '[removed]'))
    const { pending, questions } = store.load(binding)
    expect(pending).toMatchObject([{ opId: 'one', cut: true }, { opId: 'two', text: 'Hello.' }])
    expect(pending[0]!.text).toBeUndefined()
    expect(pending[1]!.cut).toBeUndefined()
    expect(questions).toMatchObject([{ text: { question: 'Which colour?', asked: 'with [removed]' } }])
    expect(questions![0]!.gone).toEqual(['asked'])
  })

  it.each([['while no poll runs', false], ['while a poll runs', true]] as const)('has everything back, in memory too, when forgetting fails without a vault %s', async (_name, polling) => {
    vault.answers = false
    let full = false
    const store = fileBridgeStore(dir, { rename: (from, to) => { if (full) throw new Error('disk full'); renameSync(from, to) } }, () => codec)
    const text = (words: string) => ({ question: `Is ${words} right?`, choices: [{ label: 'Yes' }], other: true, asked: `about ${words}` })
    const question = { questionId: id('6'), key: 'k', mousseBotId: binding.mousseBotId, channelId: general, since: '1', at: '2', asker: ana, text: text('hunter2') }
    const waits = { opId: 'group-reply-one', channelId: general, memberId: ana, mousseBotId: binding.mousseBotId, text: 'It is hunter2.', dispatched: false }
    store.save(binding, { handled: [], pending: [waits], questions: [question], caughtUp: true, cursor: '9' })
    const before = store.load(binding)
    let go = () => {}
    const held = new Promise<void>((ready) => { go = ready })
    const forgetful = new GroupBotBridge({ call: async () => { throw new Error('offline') }, capabilities: async () => { await held; return [] } }, { mention: async () => ({}) }, store)
    const poll = polling ? forgetful.poll(binding) : undefined
    await new Promise((next) => setTimeout(next, 5))
    full = true
    expect(() => forgetful.forget(binding.mousseBotId, cut)).toThrow('disk full')
    full = false
    go()
    await poll
    expect(store.load(binding)).toEqual(before)
    // And then it works.
    forgetful.forget(binding.mousseBotId, cut)
    expect(JSON.stringify(store.load(binding))).not.toContain('hunter2')
  })

  /** What the bot is told of what led to its question; the channel's recent messages come before it. */
  const toldOf = (prompt: string) => prompt.slice(prompt.indexOf('Earlier in this channel'))
  /** The vault opens what it closed, and closes nothing new. */
  const noEncrypting = () => { const whole = codec; codec = { ...whole, encrypt: () => null }; return () => { codec = whole } }

  it.each((['only what was asked', 'the question itself'] as const).flatMap((where) => ([['the vault cannot encrypt', 'encrypt', false], ['the vault cannot encrypt, then a restart', 'encrypt', true], ['there is no vault, then a restart', 'none', true], ['the vault is away, then a restart', 'away', true]] as const).map((how) => [where, ...how] as const)))(
    'never tells the bot again what it was to forget, when %s held it and %s', async (where, _how, vaultIs, restarts) => {
      if (vaultIs === 'none') vault.answers = false
      const inQuestion = where === 'the question itself'
      mention(ana, inQuestion ? 'help' : 'use hunter2 for the poster')
      const poll = bridge.poll(binding)
      const first = await turn()
      first.ask({ question: inQuestion ? 'Is hunter2 right?' : 'Which colour?', choices: ['Yes', 'No'] })
      await first.end('Sure.')
      await poll
      if (vaultIs === 'away') vault.answers = false
      if (vaultIs !== 'none') bridge = restart()
      const whole = vaultIs === 'encrypt' ? noEncrypting() : () => {}
      forgetCode()
      whole()
      if (vaultIs === 'away') vault.answers = true
      if (restarts) bridge = restart()
      mention(ben, groupAnswerText({ question: inQuestion ? 'Is hunter2 right?' : 'Which colour?', answer: 'Yes' }))
      const told = toldOf(await carryOn('Done.'))
      expect(told).not.toContain('hunter2')
      expect(told).toContain('Yes')
      expect(told).toContain(restarts ? '(not kept any more)' : '[removed]')
      if (!inQuestion && vaultIs !== 'away') expect(told).toContain('Which colour?')
      expect(byBot().at(-1)!.text).toBe('Done.')
      expect(onDisk()).not.toContain('hunter2')
    })

  it.each(['the request', 'the answer'] as const)('never tells it again of an answer that still waits to be carried on with, when %s held it', async (where) => {
    vault.answers = false
    mention(ana, where === 'the request' ? 'use hunter2 for the poster' : 'help')
    const poll = bridge.poll(binding)
    const first = await turn()
    first.ask(COLOUR)
    await first.end('Sure.')
    await poll
    answer(ben, where === 'the answer' ? 'Blue, and hunter2' : 'Blue')
    const { receiveBotMessage } = f.bots
    f.bots.receiveBotMessage = async () => { throw new Error('not now') }
    await expect(bridge.poll(binding)).rejects.toThrow('not now')
    forgetCode()
    bridge = restart()
    f.bots.receiveBotMessage = receiveBotMessage
    const told = toldOf(await carryOn('Done.'))
    expect(told).not.toContain('hunter2')
    expect(told).toContain('(not kept any more)')
    expect(told).toContain(where === 'the request' ? 'Blue' : 'help')
    expect(stands().answered).toEqual([])
  })

  it('never tells it again in the carry-on of a later question, also when only the first request held it', async () => {
    vault.answers = false
    mention(ana, 'use hunter2 for the poster')
    let poll = bridge.poll(binding)
    const first = await turn()
    first.ask(COLOUR)
    await first.end('Sure.')
    await poll
    forgetCode()
    answer(ben, 'Blue')
    poll = bridge.poll(binding)
    const next = await turn()
    expect(toldOf(next.prepared.prompt)).toContain('use [removed] for the poster')
    next.ask({ question: 'Which size?', choices: ['A3', 'A4'] })
    await next.end('Blue then.')
    await poll
    bridge = restart()
    answer(ben, 'A3')
    const told = toldOf(await carryOn('Done.'))
    expect(told).not.toContain('hunter2')
    expect(told).toContain('Which size?')
  })

  it.each([['an open question', false], ['an answer that waits', true]] as const)('never tells it again what a long exchange had dropped from its summary before it was forgotten: %s', async (_name, waits) => {
    vault.answers = false
    mention(ana, 'use hunter2 for the poster')
    let poll = bridge.poll(binding)
    let next = await turn()
    next.ask({ question: 'Question 0?', choices: ['Yes', 'No'] })
    await next.end('Sure.')
    await poll
    // Long answers push the first request out of the summary; only its place in the channel is still kept.
    for (let i = 1; i <= 4; i++) {
      mention(ben, groupAnswerText({ question: `Question ${i - 1}?`, answer: `${i} ${'long '.repeat(390)}` }))
      poll = bridge.poll(binding)
      next = await turn()
      next.ask({ question: `Question ${i}?`, choices: ['Yes', 'No'] })
      await next.end('Go on.')
      await poll
    }
    expect(toldOf(next.prepared.prompt)).not.toContain('hunter2')
    // With answers in between removed, the first request would fit again.
    log = log.filter((m) => !/\n\n[23] long/.test(m.text))
    mention(ben, groupAnswerText({ question: 'Question 4?', answer: 'Yes' }))
    const { receiveBotMessage } = f.bots
    if (waits) {
      f.bots.receiveBotMessage = async () => { throw new Error('not now') }
      await expect(bridge.poll(binding)).rejects.toThrow('not now')
    }
    forgetCode()
    bridge = restart()
    f.bots.receiveBotMessage = receiveBotMessage
    const told = toldOf(await carryOn('Done.'))
    expect(told).not.toContain('hunter2')
    expect(told).toContain('(not kept any more)')
    expect(told).toContain('Question 4?')
    expect(told).toContain('Yes')
  })

  /** Takes messages out of the channel, and gives back what puts them there again, as a restored server would. */
  const vanish = (gone: (m: Row) => boolean) => {
    const whole = log.filter(gone)
    log = log.filter((m) => !gone(m))
    return () => { log = [...log, ...whole].sort((a, b) => Number(a.sequence) - Number(b.sequence)) }
  }

  it('never tells it again what a message held that was gone while the words were made again, and came back', async () => {
    vault.answers = false
    mention(ana, 'use hunter2 for the poster')
    let poll = bridge.poll(binding)
    const first = await turn()
    first.ask(COLOUR)
    await first.end('Sure.')
    await poll
    timeoutMs = 60
    bridge = restart()
    const reply = answer(ben, 'Blue, and hunter2')
    const waiting = expect(bridge.poll(binding)).rejects.toThrow('has not ended')
    const slow = await turn()
    await waiting
    slow.ask({ question: 'Which size?', choices: ['A3', 'A4'] })
    await slow.end('Blue then.')
    timeoutMs = undefined
    // The answer it carried on with is gone as Mousse starts again, and its follow-up question goes out.
    let back = vanish((m) => m === reply)
    bridge = restart()
    await bridge.poll(binding)
    expect(asked().question).toBe('Which size?')
    forgetCode()
    back()
    bridge = restart()
    answer(ana, 'A3')
    // The same for an answer that waits while the first request is not there.
    const { receiveBotMessage } = f.bots
    f.bots.receiveBotMessage = async () => { throw new Error('not now') }
    back = vanish((m) => m.text === 'use hunter2 for the poster')
    await expect(bridge.poll(binding)).rejects.toThrow('not now')
    f.bots.receiveBotMessage = receiveBotMessage
    back()
    bridge = restart()
    const told = toldOf(await carryOn('Done.'))
    expect(told).not.toContain('hunter2')
    expect(told).toContain('A3')
  })

  it.each([['and something is forgotten', true], ['and nothing is forgotten', false]] as const)('tells a result whose answer was gone while that was made again, without it for good, when it came back %s', async (_name, forgets) => {
    vault.answers = false
    await askColour()
    stuckResults()
    const reply = answer(ben, 'Blue, and hunter2')
    await carryOn('Good.')
    const back = vanish((m) => m === reply)
    // Made again without the answer, and still waiting.
    bridge = restart()
    await bridge.poll(binding)
    if (forgets) forgetCode()
    back()
    for (let i = 0; i < 2; i++) {
      bridge = restart()
      await bridge.poll(binding)
    }
    during = undefined
    bridge = restart()
    for (let i = 0; i < 2; i++) await bridge.poll(binding)
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: (removed)'])
    expect(said()).not.toContain('hunter2')
    expect(stands()).toMatchObject({ pending: [], questions: [], answered: [] })
  })

  it('leaves all else as it is when something is forgotten', async () => {
    await askColour()
    busy()
    mention(ana, 'and the size?')
    const poll = bridge.poll(binding)
    await (await turn()).end('A3 is fine.')
    await poll
    const before = stands()
    forgetCode()
    bridge.forget('another-bot', () => '')
    // Only marked: what the waiting post was said to stands in the channel alone, so nothing here tells whether it held it.
    const { pending: [post], ...rest } = before
    expect(stands()).toEqual({ ...rest, pending: [{ ...post, from: { asking: { ...(post!.from as { asking: object }).asking, cut: true } } }] })
    during = undefined
    await bridge.poll(binding)
    expect(byBot().at(-1)!.text).toBe('A3 is fine.')
    answer(ben, 'Blue', { question: 'Which colour?' })
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it.each([['there', true], ['away', false]] as const)('never posts a password its owner had the bot forget while the vault was %s, by the real store', async (_name, open) => {
    busy()
    mention(ana, 'what is the code?')
    const poll = bridge.poll(binding)
    await (await turn()).end('The code is hunter2.')
    await poll
    vault.answers = botVault.answers = open
    await f.restart()
    bridge = restart()
    f.store.onGroupWordsCut = (bot, words) => bridge.forget(bot, words)
    f.store.cutGroupWords(binding.mousseBotId, cut)
    vault.answers = botVault.answers = true
    during = undefined
    bridge = restart()
    let over = false
    const again = bridge.poll(binding).then(() => { over = true })
    while (!over) {
      if (f.store.laneActivations(binding.mousseBotId, 'chat', ['running']).length) await (await turn()).end('Ask the owner for the code.')
      await new Promise((next) => setTimeout(next, 1))
    }
    await again
    await bridge.poll(binding)
    // With the vault there the bot's record still has the rest; without it that was given up, and the bot says it anew.
    expect(byBot().map((m) => m.text)).toEqual([open ? 'The code is [removed].' : 'Ask the owner for the code.'])
    expect(stands()).toMatchObject({ pending: [], asking: [] })
  })

  it('gives up a mention the bot refuses, and reads on', async () => {
    const { receiveBotMessage } = f.bots
    f.bots.receiveBotMessage = async () => { throw new Error('paused') }
    mention(ana, 'make the poster')
    await expect(bridge.poll(binding)).rejects.toThrow('paused')
    f.bots.receiveBotMessage = receiveBotMessage
    expect(stands().asking).toEqual([])
    await bridge.poll(binding)
    expect([byBot().length, turns().length]).toEqual([0, 0])
  })

  it('is not held up by a mention of a replaced bot whose channel is closed', async () => {
    mention(ana, 'make the poster', design)
    const poll = bridge.poll(binding).catch(() => undefined)
    const first = await turn()
    const readable = unreadable()
    await first.end('Sure.')
    await poll
    readable()
    expect(stands().asking).toHaveLength(1)
    const other = await createBot(f, { name: 'Other', reply: 'Hello.' })
    binding = { ...binding, mousseBotId: other.botId }
    during = (_method, input) => { if (input.channelId === design) throw Object.assign(new Error('gone'), { code: 'not_found' }) }
    bridge = restart()
    mention(ben, 'hello')
    await carryOn('Hello.')
    expect(byBot().map((m) => m.text)).toEqual(['Hello.'])
    expect(stands().asking).toEqual([])
  })

  it('keeps an accepted question when saving fails while room is made for it', async () => {
    seed(opened(16))
    let full = false
    const store = fileBridgeStore(dir, { rename: (from, to) => { if (full) throw new Error('disk full'); renameSync(from, to) } }, () => codec)
    bridge = new GroupBotBridge({ call: ((method: string, input: Record<string, string>) => callAs(method, input)) as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] }, engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }), store, () => binding)
    mention(ana, 'make the poster')
    const poll = expect(bridge.poll(binding)).rejects.toThrow('disk full')
    const first = await turn()
    expect(first.ask(COLOUR)).toMatchObject({ asked: true })
    full = true
    await first.end('I can do that.')
    await poll
    full = false
    bridge = restart()
    await bridge.poll(binding)
    expect(asked().question).toBe('Which colour?')
    expect(byBot().filter((m) => readGroupQuestion(m.text)?.question.question === 'Which colour?')).toHaveLength(1)
    expect(closed()).toEqual(['Old 0?'])
    expect(turns()).toHaveLength(1)
  })

  it('posts what a slow carry-on asked, though the answer it began with was removed by then', async () => {
    vault.answers = false
    await askColour()
    timeoutMs = 60
    bridge = restart()
    answer(ben, 'Blue')
    const poll = expect(bridge.poll(binding)).rejects.toThrow('has not ended')
    const next = await turn()
    await poll
    next.ask({ question: 'Which size?', choices: ['A3', 'A4'] })
    await next.end('Blue then.')
    const last = log.at(-1)!
    log = [{ ...last, messageId: id('e'), sequence: String(Number(last.sequence) + 1), text: 'later', memberId: eve, botId: undefined, mentions: undefined }]
    bridge = restart()
    await bridge.poll(binding)
    expect(asked().question).toBe('Which size?')
    expect(stands()).toMatchObject({ answered: [], questions: [{ channelId: general }] })
  })

  it('counts turns not read yet, so all that they asked still fits', async () => {
    seed(opened(63))
    vault.answers = false
    ;(f.bots as unknown as { host: { groupMayAsk?: () => boolean } }).host.groupMayAsk = () => bridge.mayAsk(binding)
    offline = 'groups.history'
    const readable = unreadable()
    const asks: boolean[] = []
    for (let i = 0; i < 2; i++) {
      mention(ana, `poster ${i}`)
      const poll = bridge.poll(binding).catch(() => undefined)
      const next = await turn()
      readable()
      asks.push(next.ask({ ...COLOUR, question: `New ${i}?` }).asked)
      unreadable()
      await next.end('Well.')
      await poll
    }
    readable()
    expect(asks).toEqual([true, false])
    expect(stands().questions).toHaveLength(63)
    expect(stands().asking).toHaveLength(2)
  })

  it('leaves nothing behind of a slow turn whose person was taken off', async () => {
    timeoutMs = 60
    bridge = restart()
    mention(ana, 'make the poster')
    const poll = expect(bridge.poll(binding)).rejects.toThrow('has not ended')
    const slow = await turn()
    await poll
    expect(stands().asking).toMatchObject([{ slow: true }])
    binding = { ...binding, allowed: [ben] }
    await bridge.poll(binding)
    expect(stands().asking).toEqual([])
    await slow.end('Too late.')
    await bridge.poll(binding)
    expect(byBot()).toEqual([])
  })

  /**
   * One whole exchange with room to make: a mention, a question, its answer and the reply. At the `step`th save or call of
   * the bridge something goes wrong once: it `fails`, or Mousse stops right `before` or `after` it. Then it goes on.
   */
  async function broken(step: number, how: 'fails' | 'before' | 'after', reboots = false) {
    let n = 0
    let stopped = false
    let hit = false
    const at = async <T>(work: () => T | Promise<T>): Promise<T> => {
      if (stopped) throw new Error('stopped')
      if (++n !== step) return work()
      hit = true
      if (how === 'fails') throw Object.assign(new Error('failed'), { code: 'unavailable' })
      if (how === 'before') { stopped = true; throw new Error('stopped') }
      const done = await work()
      stopped = true
      return done
    }
    const saving = (work: () => void) => {
      if (stopped) throw new Error('stopped')
      if (++n !== step) return work()
      hit = true
      if (how === 'fails') throw new Error('disk full')
      if (how === 'after') work()
      stopped = true
      throw new Error('stopped')
    }
    const boot = () => {
      const store = kept()
      return new GroupBotBridge(
        {
          // As `GroupService` does right before a write: asked once more, and noted as written.
          call: (async (method: string, input: Record<string, string>, _signal?: undefined, _chat?: false, guard?: GroupSendGuard) => {
            if (guard && !guard.still()) throw Object.assign(new Error('withdrawn'), { code: 'withdrawn', unsent: true })
            try {
              guard?.written?.(true)
            } catch {
              throw Object.assign(new Error('not noted'), { code: 'storage_unavailable', unsent: true })
            }
            return at(() => callAs(method, input))
          }) as never,
          capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info']
        },
        engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 5 }),
        { load: (b) => store.load(b), save: (b, state) => saving(() => store.save(b, state)) },
        () => binding
      )
    }
    bridge = boot()
    /** Reads until all is quiet, and plays the bot's turns as they come. */
    const read = async () => {
      for (let i = 0; i < 4; i++) {
        let over = false
        const poll = bridge.poll(binding).catch(() => undefined).then(() => { over = true })
        while (!over) {
          const [row] = f.store.laneActivations(binding.mousseBotId, 'chat', ['running'])
          if (row) {
            const now = await turn()
            const carriesOn = now.prepared.prompt.includes('The answer that counts')
            if (!carriesOn) expect(now.ask(COLOUR)).toMatchObject({ asked: true })
            await now.end(carriesOn ? 'Here is the poster.' : 'I can do that.')
          }
          await new Promise((next) => setTimeout(next, 1))
        }
        await poll
        if (stopped) {
          if (reboots) await f.restart({ crashed: true })
          stopped = false
          bridge = boot()
        }
      }
    }
    mention(ana, 'make the poster')
    await read()
    if (asked()?.question.startsWith('Which colour?')) answer(ben, 'Blue')
    await read()
    return hit
  }

  it.each((['fails', 'before', 'after'] as const).flatMap((how) => [[how, true], [how, false]] as const))('loses and doubles nothing, whichever step goes wrong (%s, vault: %s)', async (how, up) => {
    let step = 1
    for (; step < 200; step++) {
      log = []
      start0 = step * 1000
      vault.answers = true
      seed(opened(16))
      vault.answers = up
      const before = turns().length
      const hit = await broken(step, how)
      const name = `${how} ${step}`
      const said = byBot().slice(16).map((m) => m.text)
      expect(said.filter((t) => readGroupQuestion(t)?.question.question === 'Which colour?'), name).toHaveLength(1)
      expect(said.filter((t) => t === 'Here is the poster.'), name).toHaveLength(1)
      expect(settled().filter((s) => s.question === 'Which colour?').map((s) => s.words), name).toEqual(['Answered by Ben: Blue'])
      // The oldest that could be read made room, for all to see and once; all others are still open.
      expect(closed(), name).toHaveLength(1)
      expect(closed()[0], name).toMatch(/^Old [012]\?$/)
      vault.answers = true
      const left = kept().load(binding)
      expect([left.questions?.length, left.pending, left.asking, left.answered], name).toEqual([15, [], [], []])
      expect(turns().length - before, name).toBe(2)
      if (!hit) break
    }
    // It went through every step there is.
    expect(step).toBeGreaterThan(20)
    expect(step).toBeLessThan(200)
  }, 240_000)

  it.each([['before', false], ['after', false], ['before', true], ['after', true]] as const)('loses and doubles nothing when Mousse restarts %s any step, with an OS vault: %s', async (how, protects) => {
    let step = 1
    for (; step < 200; step++) {
      log = []
      start0 = step * 1000
      vault.protects = botVault.protects = true
      seed(opened(16))
      vault.protects = botVault.protects = protects
      const hit = await broken(step, how, true)
      const name = `${how} ${step}`
      const said = byBot().slice(16).map((m) => m.text)
      expect(said.filter((t) => readGroupQuestion(t)?.question.question.startsWith('Which colour?')), name).toHaveLength(1)
      expect(said.filter((t) => t === 'Here is the poster.'), name).toHaveLength(1)
      expect(settled().filter((s) => s.question.startsWith('Which colour?')).map((s) => s.words), name).toEqual(['Answered by Ben: Blue'])
      expect(closed(), name).toEqual(['Old 0?'])
      const left = kept().load(binding)
      expect([left.questions?.length, left.pending, left.asking, left.answered], name).toEqual([15, [], [], []])
      // Whole words: the four letters of one can turn up in what is encrypted.
      expect(onDisk(), name).not.toMatch(/\b(colour|poster|Blue)\b/)
      if (!hit) break
    }
    expect(step).toBeGreaterThan(20)
    expect(step).toBeLessThan(200)
  }, 400_000)

  it.each([['one read', 1], ['three reads in a row', 3]] as const)('loses and doubles nothing when the vault does not answer %s, wherever that is', async (_how, long) => {
    // Every text is opened by the vault each time: what the store remembers would hide a failure.
    const { known } = (f.store as unknown as { words: { known: Map<string, unknown> } }).words
    known.set = () => known
    let step = 1
    for (; step < 400; step++) {
      log = []
      start0 = step * 1000
      vault.answers = true
      kept().save(binding, { handled: [], pending: [], cursor: '0' } as never)
      bridge = restart()
      let n = 0
      readFails = () => ++n >= step && n < step + long
      /** Reads until all is quiet, and plays the bot's turns as they come. One that can't go on is left to Mousse. */
      const read = async () => {
        for (let i = 0; i < 8; i++) {
          let over = false
          const poll = bridge.poll(binding).catch(() => undefined).then(() => { over = true })
          for (let waits = 0; !over; waits++) {
            const row = f.store.laneActivations(binding.mousseBotId, 'chat', ['running'])[0]
            if (row && f.store.dispatch(row.id, 1)?.runId) {
              const started = await start(f, row.id).catch(() => undefined)
              if (started) {
                const carriesOn = started.prepared.prompt.includes('The answer that counts')
                const asks = questionAsksOf(COLOUR)
                if (!carriesOn && !('problem' in asks)) {
                  // The bot calls its tool again when that fails.
                  const call = () => { try { return f.bots.askOwner(binding.mousseBotId, row.id, asks).asked } catch { return false } }
                  for (let tries = 0; tries < 5 && !call();) tries++
                }
                await finish(f, started.payload, 'completed', { text: carriesOn ? 'Here is the poster.' : 'I can do that.' })
              }
            }
            await new Promise((next) => setTimeout(next, 1))
            if (waits > 3_000) throw new Error(`step ${step} never ended`)
          }
          await poll
        }
      }
      mention(ana, 'make the poster')
      await read()
      if (asked()?.question.startsWith('Which colour?')) answer(ben, 'Blue')
      await read()
      const hit = n >= step
      readFails = undefined
      const name = `read ${step}`
      const said = byBot().map((m) => m.text)
      expect(said.filter((t) => readGroupQuestion(t)?.question.question.startsWith('Which colour?')), name).toHaveLength(1)
      expect(said.filter((t) => t === 'Here is the poster.'), name).toHaveLength(1)
      expect(settled().map((s) => s.words), name).toEqual(['Answered by Ben: Blue'])
      expect(said, name).toHaveLength(3)
      const left = kept().load(binding)
      expect([left.pending, left.asking ?? [], left.answered ?? []], name).toEqual([[], [], []])
      if (!hit) break
    }
    expect(step).toBeGreaterThan(10)
    expect(step).toBeLessThan(400)
  }, 240_000)

  it.each(['says nothing more', 'fails', 'is interrupted', 'says more once the vault is there'] as const)('asks again for a question a restart without a vault lost, when its turn %s', async (how) => {
    vault.protects = botVault.protects = false
    stuck()
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding)
    const first = await turn()
    expect(first.ask(COLOUR)).toMatchObject({ asked: true })
    if (how === 'says more once the vault is there') botVault.protects = true
    await finish(f, first.payload, how === 'fails' ? 'failed' : how === 'is interrupted' ? 'interrupted' : 'completed', how === 'says more once the vault is there' ? { text: 'I can do that.' } : {})
    await poll
    expect(stands().pending).toHaveLength(1)
    await f.restart({ crashed: true })
    during = undefined
    bridge = restart()
    const again = bridge.poll(binding)
    const next = await turn()
    expect(next.prepared.prompt).toContain('make the poster')
    next.ask(COLOUR)
    await next.end('I can do that.')
    await again
    expect(byBot()).toHaveLength(1)
    expect(asked().question).toMatch(/^Which colour\?/)
    expect(stands()).toMatchObject({ pending: [], asking: [], questions: [{ channelId: general }] })
  })

  it.each([['an answer', false], ['an answer and a question', true]] as const)('posts %s that waited, from the turn itself, when every other copy was lost', async (_what, asks) => {
    let refuses = false
    f.close()
    const own = osVault()
    f = botFixture({ codec: () => ({ ...own, encrypt: (plain) => (plain.includes('group-words:message:bm_act') ? null : own.encrypt(plain)) }) })
    await f.bots.reconcileOnStartup()
    binding = { ...binding, mousseBotId: (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId }
    during = (method) => { if (method === 'groups.bots.reply' && refuses) throw Object.assign(new Error('pass'), { code: 'pass_required', unsent: true }) }
    vault.protects = false
    refuses = true
    bridge = restart()
    mention(ana, 'make the poster')
    const poll = bridge.poll(binding).catch(() => undefined)
    const first = await turn()
    if (asks) expect(first.ask(COLOUR)).toMatchObject({ asked: true })
    await first.end('I can do that.')
    await poll
    expect(stands().pending).toHaveLength(1)
    await f.restart()
    refuses = false
    bridge = restart()
    await bridge.poll(binding)
    await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
    expect(byBot()[0]!.text).toContain('I can do that.')
    if (asks) expect(asked().question).toBe('Which colour?')
    expect(stands().pending).toEqual([])
    expect(turns()).toHaveLength(1)
  })

  it('waits for its own sealed copy, though the bot’s record of it is lost', async () => {
    stuck()
    await askColour()
    during = undefined
    vault.answers = false
    const store = f.store as typeof f.store & { groupTurnLost?: (turn: { id: string }) => boolean }
    const { groupTurnLost } = store
    store.groupTurnLost = () => true
    bridge = restart()
    await bridge.poll(binding)
    expect(byBot()).toEqual([])
    expect(stands()).toMatchObject({ pending: [{ sealed: expect.any(String) }], questions: [{ channelId: general }] })
    vault.answers = true
    await bridge.poll(binding)
    store.groupTurnLost = groupTurnLost
    expect(asked().question).toBe('Which colour?')
    expect(turns()).toHaveLength(1)
  })

  it('posts a repeated question under the words it was asked in, when they come from the bot’s record', async () => {
    await askColour()
    vault.answers = false
    stuck()
    await askColour()
    during = undefined
    bridge = restart()
    await bridge.poll(binding)
    expect(byBot().flatMap((m) => readGroupQuestion(m.text)?.question.question ?? [])).toEqual(['Which colour?', 'Which colour? (asked again)'])
  })

  it('posts what a turn asked, once, when Mousse stopped before that turn ended', async () => {
    vault.answers = false
    // From its stop on, that Mousse saves and posts nothing.
    let stopped = false
    const store = kept()
    const dying = new GroupBotBridge(
      { call: ((method: string, input: Record<string, string>) => (stopped ? Promise.reject(new Error('stopped')) : callAs(method, input))) as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] },
      engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }),
      { ...store, save: (b, state) => void (stopped || store.save(b, state)) },
      () => binding
    )
    mention(ana, 'make the poster')
    void dying.poll(binding).catch(() => undefined)
    const first = await turn()
    expect(first.ask(COLOUR)).toMatchObject({ asked: true })
    stopped = true
    expect(stands().asking).toHaveLength(1)
    bridge = restart()
    const again = bridge.poll(binding)
    await first.end('I can do that.')
    await again
    await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
    expect(turns()).toHaveLength(1)
    expect(stands()).toMatchObject({ asking: [], questions: [{ channelId: general }] })
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it.each([['had not read', true], ['had not sent, with no vault of its own', false]] as const)('waits with what the bot said while its record can’t be read, which the bridge %s, and posts it once', async (_what, unread) => {
    // From its stop on, that Mousse saves and posts nothing.
    let stopped = false
    const store = kept()
    vault.answers = unread
    const dying = new GroupBotBridge(
      { call: ((method: string, input: Record<string, string>) => (stopped || (!unread && method === 'groups.bots.reply') ? Promise.reject(Object.assign(new Error('stopped'), { code: 'unavailable' })) : callAs(method, input))) as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] },
      engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }),
      { ...store, save: (b, state) => void (stopped || store.save(b, state)) },
      () => binding
    )
    mention(ana, 'make the poster')
    const poll = dying.poll(binding).catch(() => undefined)
    const first = await turn()
    stopped = unread
    await first.end('The poster is done.')
    await poll
    stopped = true
    botVault.answers = false
    await f.restart()
    bridge = restart()
    await bridge.poll(binding).catch(() => undefined)
    await bridge.poll(binding).catch(() => undefined)
    expect(byBot()).toHaveLength(0)
    botVault.answers = true
    await bridge.poll(binding)
    await bridge.poll(binding)
    expect(byBot().map((m) => m.text)).toEqual(['The poster is done.'])
    expect(turns()).toHaveLength(1)
  })

  it.each([['is still in the channel', false], ['was removed meanwhile', true]] as const)('asks again what a restart without a vault lost, only while the message %s', async (_what, removed) => {
    f.close()
    f = botFixture({ codec: () => osVault({ protects: false }) })
    await f.bots.reconcileOnStartup()
    binding = { ...binding, mousseBotId: (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId }
    let stopped = false
    const store = kept()
    const dying = new GroupBotBridge(
      { call: ((method: string, input: Record<string, string>) => (stopped ? Promise.reject(new Error('stopped')) : callAs(method, input))) as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] },
      engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }),
      { ...store, save: (b, state) => void (stopped || store.save(b, state)) },
      () => binding
    )
    mention(ana, 'make the poster')
    void dying.poll(binding).catch(() => undefined)
    await turn()
    stopped = true
    await f.restart()
    if (removed) log.pop()
    bridge = restart()
    const poll = bridge.poll(binding)
    if (!removed) {
      const again = await turn()
      expect(again.prepared.prompt).toContain('make the poster')
      expect(again.prepared.prompt).not.toContain('(removed)')
      await again.end('The poster is done.')
    }
    await poll
    expect(byBot().map((m) => m.text)).toEqual(removed ? [] : ['The poster is done.'])
    expect(f.store.laneActivations(binding.mousseBotId, 'chat', ['running', 'queued'])).toEqual([])
    expect(stands().asking ?? []).toEqual([])
  })

  it('keeps a closure while its bot is unbound, and tells it once bound again', async () => {
    seed(opened(16))
    const bound = binding
    mention(ana, 'make the poster')
    during = (method, input) => { if (method === 'groups.bots.reply' && input.opId!.startsWith('group-settled-')) binding = undefined as never }
    const store = kept()
    const unbinding = new GroupBotBridge({ call: ((method: string, input: Record<string, string>) => callAs(method, input)) as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] },
      { mention: async () => { binding = undefined as never; return { reply: 'x', question: { question: 'New?', choices: [], other: true } } } }, store, () => binding)
    await unbinding.poll(bound)
    during = undefined
    binding = bound
    bridge = restart()
    await bridge.poll(binding)
    await askColour()
    const known = [...closed(), ...stands().questions!.map((q) => q.text!.question)]
    for (let i = 0; i < 16; i++) expect(known).toContain(`Old ${i}?`)
  })

  it('counts results that wait to be told, and stops asking before they grow without end', async () => {
    seed(opened(16))
    during = (method, input) => { if (method === 'groups.bots.reply' && input.opId!.startsWith('group-settled-')) throw Object.assign(new Error('busy'), { code: 'busy' }) }
    ;(f.bots as unknown as { host: { groupMayAsk?: () => boolean } }).host.groupMayAsk = () => bridge.mayAsk(binding)
    let refused = 0
    for (let i = 0; i < 52; i++) {
      mention(ana, `poster ${i}`)
      const poll = bridge.poll(binding)
      const next = await turn()
      if (!next.ask({ ...COLOUR, question: `New ${i}?` }).asked) refused++
      await next.end('Well.')
      await poll
    }
    expect(refused).toBe(4)
    expect(stands().questions!.length + stands().pending.length).toBe(64)
    during = undefined
    await bridge.poll(binding)
    expect(closed()).toHaveLength(48)
    expect(bridge.mayAsk(binding)).toBe(true)
  }, 60_000)

  it('still knows the first request after a second question, a restart without a vault and much chat', async () => {
    vault.answers = false
    await askColour()
    answer(ben, 'Blue')
    const poll = bridge.poll(binding)
    const next = await turn()
    next.ask({ question: 'Which size?', choices: ['A3', 'A4'] })
    await next.end('Blue then.')
    await poll
    for (let i = 0; i < 40; i++) post({ channelId: general, memberId: eve, text: `chat ${i}` })
    bridge = restart()
    answer(ana, 'A3')
    const prompt = await carryOn()
    for (const words of ['make the poster', 'Which colour?', 'Blue', 'Which size?', 'A3']) expect(prompt).toContain(words)
  })

  it('does not say again a question the Group has removed, to make room', async () => {
    const questions = opened(16)
    seed(questions)
    log = log.filter((m) => m.sequence !== questions[0]!.at)
    await askColour()
    expect(byBot().some((m) => m.text.includes('Old 0?'))).toBe(false)
    expect(stands().questions).toHaveLength(16)
  })

  it('knows an answer to an open question also after more questions than it remembers', async () => {
    seed(opened(1), { asked: { [general]: { count: 300, keys: [] } } })
    answer(ben, 'Blue')
    await carryOn()
    expect(settled()).toEqual([{ question: 'Old 0?', words: 'Answered by Ben: Blue' }])
  })

  it('closes what an unbound bot asked also when the vault is away', async () => {
    await askColour()
    vault.answers = false
    const other = await createBot(f, { name: 'Other', reply: 'Hello.' })
    binding = { ...binding, mousseBotId: other.botId }
    bridge = restart()
    await bridge.poll(binding)
    expect(closed()).toEqual(['Which colour?'])
    expect(stands().questions).toEqual([])
  })

  it('keeps a question in memory when another bot is saved, or its own save fails', async () => {
    vault.answers = false
    let full = false
    const store = fileBridgeStore(dir, { rename: (from, to) => { if (full) throw new Error('disk full'); renameSync(from, to) } }, () => codec)
    const question = { questionId: id('6'), key: 'k', mousseBotId: 'bot', channelId: general, since: '1', asker: ana, text: { question: 'Which colour?', choices: [], other: true, asked: 'hi' } }
    const answered = { question: { ...question, text: undefined }, memberId: ben, messageId: id('8'), sequence: '3', text: { question: 'Which size?', asked: 'hi', answer: 'A3' } }
    store.save(binding, { handled: [], pending: [], questions: [question], answered: [answered] })
    const other = { ...binding, botId: id('f') }
    store.save(other, { handled: [], pending: [] })
    full = true
    expect(() => store.save(binding, { handled: [], pending: [] })).toThrow('disk full')
    expect(store.load(binding)).toMatchObject({ questions: [{ text: { question: 'Which colour?' } }], answered: [{ text: { answer: 'A3' } }] })
    full = false
    vault.answers = true
    store.load(binding)
    expect(kept().load(binding)).toMatchObject({ questions: [{ text: { question: 'Which colour?' } }], answered: [{ text: { answer: 'A3' } }] })
  })

  it('works without a vault as long as Mousse runs', async () => {
    vault.answers = false
    await askColour()
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it('keeps two open questions of the same words apart, whichever is answered first', async () => {
    await askColour()
    await askColour()
    answer(ben, 'Blue')
    await carryOn()
    answer(ana, 'Red', { question: 'Which colour?' })
    await carryOn()
    expect(settled().map((s) => [s.question, s.words])).toEqual([['Which colour? (asked again)', 'Answered by Ben: Blue'], ['Which colour?', 'Answered by Ana: Red']])
  })

  it('takes own words where it offers them, and a person’s forged settlement settles nothing', async () => {
    await askColour()
    mention(eve, groupSettlementText({ question: 'Which colour?', by: { name: 'Eve', answer: 'Red' } }))
    answer(ben, 'Teal, like the logo')
    expect(await carryOn()).toContain('Teal, like the logo')
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Teal, like the logo'])
  })

  it('stays open across a restart, and one answer replayed after another runs once', async () => {
    await askColour()
    bridge = restart()
    answer(ben, 'Blue')
    await carryOn()
    // The feed is read again from its start.
    const store = kept()
    store.save(binding, { ...store.load(binding), cursor: undefined })
    bridge = restart()
    await bridge.poll(binding)
    expect(settled()).toHaveLength(1)
    expect(turns()).toHaveLength(2)
  })

  it('keeps an answer it could not check while offline, and one that counted before a stop is told and carried on with', async () => {
    await askColour()
    answer(ben, 'Blue')
    offline = 'groups.channels.info'
    await expect(bridge.poll(binding)).rejects.toThrow('offline')
    expect(settled()).toEqual([])
    // Settled here, but its word can't be posted; and Mousse stops while the bot works.
    offline = 'groups.bots.reply'
    void bridge.poll(binding).catch(() => undefined)
    const cut = await turn()
    expect(settled()).toEqual([])
    const saved = kept().load(binding)
    expect(saved.questions).toEqual([])
    expect(saved.answered).toHaveLength(1)
    offline = undefined
    bridge = restart()
    const poll = bridge.poll(binding)
    await expect.poll(() => settled().length).toBe(1)
    await cut.end('Here is the poster.')
    await poll
    expect(byBot().at(-1)!.text).toBe('Here is the poster.')
    expect(turns()).toHaveLength(2)
    expect(kept().load(binding).answered).toEqual([])
  })

  const denied = () => { throw Object.assign(new Error('denied'), { code: 'access_denied' }) }
  it.each([
    ['is taken off', () => void (binding = { ...binding, allowed: [ana] })],
    ['bot is replaced', () => void (binding = { ...binding, mousseBotId: 'another-bot' })]
  ] as const)('starts nothing when, after the answer counted, the person or bot %s', async (_name, change) => {
    await askColour()
    answer(ben, 'Blue')
    during = (method) => void (method === 'groups.history' && change())
    await bridge.poll(binding)
    expect(settled()).toHaveLength(1)
    expect(f.store.all("SELECT id FROM bot_activations WHERE idempotency_key LIKE 'botmsg:%'")).toHaveLength(1)
  })

  it('starts nothing once the bot lost the channel after the answer counted', async () => {
    await askColour(design)
    answer(ben, 'Blue', {}, design)
    let counted = false
    during = (method, input) => {
      if (method === 'groups.bots.reply') counted = true
      if (counted && input.channelId === design && method !== 'groups.info') denied()
    }
    await bridge.poll(binding)
    expect(turns()).toHaveLength(1)
    expect(kept().load(binding).answered).toEqual([])
  })

  it('closes what one bot asked when another is bound, and never hands it the answer', async () => {
    await askColour()
    const other = await createBot(f, { name: 'Other', reply: 'Hello.' })
    binding = { ...binding, mousseBotId: other.botId }
    answer(ben, 'Blue')
    await bridge.poll(binding)
    expect(settled()).toEqual([{ question: 'Which colour?', words: 'Closed without an answer.' }])
    expect(f.store.all("SELECT id FROM bot_activations WHERE idempotency_key LIKE 'botmsg:%'")).toHaveLength(1)
  })

  it.each([['its answer', false], ['its next question', true]] as const)('posts %s when Mousse stopped after the turn ended and before it was read', async (_name, asks) => {
    await askColour()
    answer(ben, 'Blue')
    const store = kept()
    const poll = bridge.poll(binding)
    const next = await turn()
    const cut = store.load(binding)
    const posted = log.length
    if (asks) next.ask({ question: 'Which size?', choices: ['A3', 'A4'] })
    await next.end('Here is the poster.')
    await poll
    // As the stop left it: the turn is over, and the bridge has saved none of what it said.
    log = log.slice(0, posted)
    store.save(binding, cut)
    bridge = open()()
    await bridge.poll(binding)
    expect(settled()).toHaveLength(1)
    expect(byBot().at(-1)!.text).toContain('Here is the poster.')
    expect(asked().question).toBe(asks ? 'Which size?' : 'Which colour?')
    expect(turns()).toHaveLength(2)
  })

  it('tells again whose answer counted when the client never kept the message', async () => {
    await askColour()
    answer(ben, 'Blue')
    let lost = true
    during = (method, input) => {
      if (!lost || !input.opId?.startsWith('group-settled-')) return
      if (method === 'groups.bots.reply') throw Object.assign(new Error('gone'), { code: 'unavailable' })
      if (method === 'groups.bots.reply.status') { lost = false; throw Object.assign(new Error('unknown'), { code: 'unknown_operation' }) }
    }
    await carryOn()
    expect(settled()).toEqual([])
    await bridge.poll(binding)
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it('keeps a question when another bot was bound only for a moment', async () => {
    const mine = binding
    mention(ana, 'make the poster')
    const poll = bridge.poll(mine)
    const first = await turn()
    binding = { ...mine, mousseBotId: 'another-bot' }
    const queued = bridge.poll(binding)
    binding = mine
    first.ask(COLOUR)
    await first.end('I can do that.')
    await Promise.all([poll, queued])
    expect(settled()).toEqual([])
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it('never posts one bot’s words once another is bound', async () => {
    await askColour()
    answer(ben, 'Blue')
    during = (method, input) => {
      if (method === 'groups.bots.reply' && input.opId.startsWith('group-reply-')) throw Object.assign(new Error('busy'), { code: 'busy' })
    }
    await carryOn()
    during = undefined
    binding = { ...binding, mousseBotId: 'another-bot' }
    await bridge.poll(binding)
    expect(byBot().some((m) => m.text === 'Here is the poster.')).toBe(false)
    expect(kept().load(binding).pending).toEqual([])
  })

  it('leaves a mention read while another bot was being bound to that bot', async () => {
    await askColour()
    const other = await createBot(f, { name: 'Other', reply: 'Hello.' })
    const old = binding
    const asks = mention(ana, 'are you there?')
    during = (method) => void (method === 'groups.bots.mentions' && (binding = { ...old, mousseBotId: other.botId }))
    await bridge.poll(old)
    during = undefined
    expect(kept().load(old).handled).not.toContain(asks.messageId)
    const poll = bridge.poll(binding)
    const next = await turn()
    expect(next.prepared.prompt).toContain('are you there?')
    await next.end('Yes.')
    await poll
  })

  /** The client is gone right after it was handed that post, and by the next read has no record of it. */
  const forgets = (op: string) => {
    let stopped = true
    during = (method, input) => {
      if (method !== 'groups.bots.reply.status' || !input.opId!.startsWith(op)) return
      const code = stopped ? 'unavailable' : 'unknown_operation'
      stopped = false
      throw Object.assign(new Error(code), { code })
    }
    loseReceipt = (opId) => opId.startsWith(op)
  }

  it.each([['before the client is asked about it', true], ['after the client forgot it', false]] as const)('takes an answer to a question whose receipt was lost, given %s, and posts it once', async (_when, early) => {
    forgets('group-question-')
    await askColour()
    // Who asked is taken off: the question stays open for the others.
    binding = { ...binding, allowed: [ben] }
    if (!early) await bridge.poll(binding)
    answer(ben, 'Blue')
    await carryOn()
    await bridge.poll(binding)
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
    expect(byBot().filter((m) => readGroupQuestion(m.text))).toHaveLength(1)
    expect(kept().load(binding).pending).toEqual([])
  })

  it('tells that a question is settled only once, though the receipt of that was lost', async () => {
    await askColour()
    forgets('group-settled-')
    answer(ben, 'Blue')
    await carryOn()
    for (let i = 0; i < 3; i++) await bridge.poll(binding)
    expect(settled()).toHaveLength(1)
    expect(turns()).toHaveLength(2)
    expect(kept().load(binding).pending).toEqual([])
  })

  it.each([1, 3])('posts a question once the client is back that never got it, after %i tries', async (fails) => {
    let left: number = fails
    during = (method, input) => {
      if (!input.opId?.startsWith('group-question-')) return
      if (method === 'groups.bots.reply.status') throw Object.assign(new Error('unknown'), { code: 'unknown_operation' })
      if (left-- > 0) throw Object.assign(new Error('stopped'), { code: 'unavailable' })
    }
    await askColour()
    expect(byBot()).toEqual([])
    bridge = restart()
    for (let i = 0; i < 4; i++) await bridge.poll(binding)
    expect(byBot()).toHaveLength(1)
    expect(kept().load(binding).pending).toEqual([])
  })

  it('keeps a question open that may have arrived, when its retry waits and the one who asked is taken off', async () => {
    loseReceipt = (opId) => opId.startsWith('group-question-')
    await askColour()
    let busy = true
    during = (method, input) => {
      if (!input.opId?.startsWith('group-question-')) return
      if (method === 'groups.bots.reply.status') throw Object.assign(new Error('unknown'), { code: 'unknown_operation' })
      if (busy) throw Object.assign(new Error('busy'), { code: 'busy' })
    }
    await bridge.poll(binding)
    binding = { ...binding, allowed: [ben] }
    busy = false
    await bridge.poll(binding)
    answer(ben, 'Blue')
    await carryOn()
    expect(settled().map((s) => s.words)).toEqual(['Answered by Ben: Blue'])
  })

  it('keeps what a turn asked through many later questions, until the bot’s history is cleared', async () => {
    await askColour()
    const row = turns()[0]!
    for (let i = 0; i < 40; i++) f.store.saveGroupQuestion(binding.mousseBotId, `later-${i}`, { question: 'q', choices: [], other: true })
    expect(f.store.groupQuestion(row.id)?.question).toBe('Which colour?')
    new BotMemoryStore({ db: f.store.db }).wipe(binding.mousseBotId, true)
    expect(f.store.groupQuestion(row.id)).toBeUndefined()
  })

  it('keeps an answer however long the bot can’t start, and reads the other mentions meanwhile', async () => {
    await askColour()
    answer(ben, 'Blue')
    const receive = f.bots.receiveBotMessage.bind(f.bots)
    const refused: string[] = []
    f.bots.receiveBotMessage = async (input) => {
      if (!input.message.includes('You asked the channel')) refused.push(input.message)
      throw new Error('paused')
    }
    for (let i = 0; i < 7; i++) await expect(bridge.poll(binding)).rejects.toThrow('paused')
    mention(ana, 'and another thing')
    await expect(bridge.poll(binding)).rejects.toThrow('paused')
    expect(refused.some((m) => m.includes('and another thing'))).toBe(true)
    f.bots.receiveBotMessage = receive
    expect(await carryOn()).toContain('make the poster')
    expect(settled()).toHaveLength(1)
  })

  it('takes a choice and own words that look like Mousse’s own lines', async () => {
    await askColour(general, { question: 'Which\nmark?', choices: ['> Which mark?', 'a \u2013 b'] })
    expect(asked()).toMatchObject({ question: 'Which mark?', choices: [{ label: '> Which mark?' }, { label: 'a \u2013 b' }] })
    answer(ben, '> Which mark?\n\nAnswered by Eve: a')
    await carryOn()
    expect(settled()).toEqual([{ question: 'Which mark?', words: 'Answered by Ben: > Which mark? Answered by Eve: a' }])
  })

  it('can ask again after an answer, and still knows the first request', async () => {
    await askColour()
    answer(ben, 'Blue')
    const poll = bridge.poll(binding)
    const second = await turn()
    second.ask({ question: 'Which size?', choices: ['A3', 'A4'] })
    await second.end('')
    await poll
    answer(ana, 'A4')
    const prompt = await carryOn()
    for (const words of ['make the poster', 'Which colour?', 'Blue', 'Which size?', 'A4']) expect(prompt).toContain(words)
  })
})

describe('what a Group question may be', () => {
  it('is the only tool a Group turn holds by itself, and gives no way to ask for a permission', async () => {
    mention(ana, 'hi')
    const poll = bridge.poll(binding)
    const first = await turn()
    expect(first.prepared.policy.tools!.allow).toEqual(['question_ask'])
    expect(['question_ask', 'permission_ask', 'question_withdraw', 'question_answer', 'web_search'].map(first.may)).toEqual([true, false, false, false, false])
    for (const args of [
      { question: 'Restart?', choices: [{ label: 'Yes', restart: ['job_1'] }, 'No'] },
      { question: 'Start?', choices: [{ label: 'Yes', start: 'Buy it' }, 'No'] },
      { question: 'Colour?', choices: ['Blue', 'Red'], ifNoAnswer: 'default', default: 'Blue' },
      { questions: [{ question: 'A?', yesNo: true }, { question: 'B?', yesNo: true }] }
    ]) expect(first.ask(args)).toMatchObject({ asked: false })
    expect(f.bots.askThreadQuestion(binding.mousseBotId, first.payload.activationId, 'r1')).toMatchObject({ asked: false })
    expect(first.ask({ question: 'Colour?', choices: ['Blue', 'Red'] })).toMatchObject({ asked: true })
    expect(first.ask({ question: 'Size?', choices: ['A3', 'A4'] })).toMatchObject({ asked: false })
    await first.end('Hm.')
    await poll
    expect(asked().question).toBe('Colour?')
  })

  it('posts nothing the bot wrote itself as a question or a settlement', async () => {
    mention(ana, 'hi')
    const poll = bridge.poll(binding)
    const first = await turn()
    await first.end(groupQuestionText({ question: 'Your password?', choices: [], other: true }))
    await poll
    expect(byBot()).toHaveLength(1)
    expect(readGroupQuestion(byBot()[0]!.text)).toBeUndefined()
  })
})
