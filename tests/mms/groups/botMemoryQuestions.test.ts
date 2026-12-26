/**
 * What a bot says in a Group from its memory, when Mousse stops before it is posted and memory is switched off before it
 * starts again: nothing of it is posted. Left on, everything is. Over the real bot engine and its databases, closed and
 * opened again as a crash leaves them, the real bindings, notes and bridge files; the provider and the Group server are
 * scripted.
 *
 * Where the stop comes: after the turn ended and before the bridge read what it said; with a reply, or a question, kept
 * and not sent; sent, with no word whether it arrived; after an answer counted and before the bot carried on with it.
 * And with no stop: two accounts' memory in one turn, another account signed in, memory switched off and on again.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { questionAsksOf } from '../../../src/shared/bots/personal/questions'
import { groupAnswerText, readGroupQuestion, readGroupSettlement } from '../../../src/shared/groupQuestions'
import { GROUP_BOT_METHODS, GROUP_TOOL_MEMORY } from '../../../src/shared/groups'
import { BotMemoryStore } from '../../../src/mms/bots/memory/BotMemoryStore'
import { GroupNotes } from '../../../src/mms/bots/memory/GroupNotes'
import { BotBindings } from '../../../src/mms/groups/bots/bindings'
import { engineGroupTurns } from '../../../src/mms/groups/bots/engineTurns'
import { osVault } from '../../fixtures/osVault'
import { fileBridgeStore, GroupBotBridge, type GroupBotBridgeState } from '../../../src/mms/groups/bots/GroupBotBridge'
import { groupMemoryTools } from '../../../src/mms/run/mcp/appTools/groupMemory'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

// Bots answer in a Group only in a build with Groups.
vi.mock('../../../src/shared/groupsPreview', () => ({ GROUPS_PREVIEW: true }))

const hex = (c: string) => c.repeat(32)
const [groupId, groupBot, general, ana, ben, accountA, accountB] = ['a', 'c', '3', 'e', 'f', '1', '2'].map(hex)
const SECRET = 'The offsite is in Porto.'

type Row = { messageId: string; sequence: string; channelId: string; memberId: string; text: string; botId?: string; mentions?: string[] }
let f: BotFixture
let dir: string
let bindings: BotBindings
let notes: GroupNotes
let bot: string
let log: Row[]
/** Who is signed in; undefined while that is not known. */
let account: string | undefined
let switches = 0
/** Kept by the Group client across Mousse's restarts, as it is a program of its own. */
let receipts: Map<string, Row>
/** What the client answers to posting that operation, instead of posting it. */
let posting: ((opId: string) => string | undefined) | undefined

const post = (row: Omit<Row, 'messageId' | 'sequence' | 'channelId'>) => {
  const sequence = String(log.length + 1)
  log.push({ messageId: sequence.padStart(32, '0'), sequence, channelId: general, ...row })
}
const said = () => log.filter((m) => m.botId).map((m) => m.text)
const asked = () => said().flatMap((text) => readGroupQuestion(text)?.question ?? []).at(-1)
const answer = (words: string) => post({ memberId: ben, mentions: [groupBot], text: groupAnswerText({ question: asked()!.question, answer: words }) })
const vault = osVault()
const files = () => fileBridgeStore(join(dir, 'bridge'), {}, () => vault)
const binding = () => bindings.list()[0]!
/** Each switching on is a choice of its own, as the app saves it. */
const choiceOf = (of: string) => `${GROUP_TOOL_MEMORY}${of}:${(++switches).toString(16).padStart(8, '0')}`
const choose = (...tools: string[]) => bindings.set({ groupId, botId: groupBot, mousseBotId: bot, allowed: [ana, ben], ...(tools.length ? { tools } : {}) })
const memoryIs = (on: boolean) => (on ? choose(choiceOf(accountA)) : choose())

const call = async (method: string, input: Record<string, string>) => {
  if (method === 'groups.bots.mentions') return { mentions: log.filter((m) => !m.botId && m.mentions && Number(m.sequence) > Number(input.after ?? 0)).map((m) => ({ ...m, cursor: m.sequence })) }
  if (method === 'groups.info') return { channels: [], bots: [{ botId: groupBot }], members: [ana, ben].map((memberId) => ({ memberId, name: memberId === ben ? 'Ben' : 'Ana' })) }
  if (method === 'groups.channels.info') return { isGeneral: true, adminsOnly: false, botIds: [groupBot], memberIds: [] }
  if (method === 'groups.history') {
    // As the client does: which bot wrote a message, and whom it mentions, only when asked for.
    const rows = log.filter((m) => Number(m.sequence) < Number(input.before)).slice(-12)
    return { messages: 'includeMeta' in input ? rows : rows.map(({ botId: _bot, mentions: _mentions, ...row }) => row) }
  }
  if (method === 'groups.bots.reply.status') return receipts.has(input.opId) ? { state: 'committed' } : { state: 'not_committed' }
  if (method !== 'groups.bots.reply') throw new Error(method)
  const code = posting?.(input.opId)
  if (code) throw Object.assign(new Error(code), { code })
  if (!receipts.has(input.opId)) {
    post({ memberId: ana, botId: groupBot, text: input.text })
    receipts.set(input.opId, log.at(-1)!)
  }
  return receipts.get(input.opId)
}
/** The bridge as a start of Mousse makes it. */
const bridge = () =>
  new GroupBotBridge(
    { call: call as never, capabilities: async () => [...GROUP_BOT_METHODS, 'groups.channels.info'] },
    engineGroupTurns({ engine: f.bots, store: f.store, replyWaitMs: 40 }),
    files(),
    // As the app wires it: only what counts for the account signed in now.
    (bound) => bindings.current(bound.groupId, bound.botId, account)
  )
/** Mousse stops as it is, memory is switched off or left on, and Mousse starts. */
async function restart(memory: boolean) {
  await f.restart({ crashed: true })
  if (!memory) memoryIs(false)
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'memory-questions-'))
  f = botFixture()
  bindings = new BotBindings(join(dir, 'bindings.json'))
  notes = new GroupNotes(f.profile, () => f.clock.now, () => vault)
  f.host.groupTools = (turn) => bindings.toolsFor(turn)
  account = accountA
  f.host.groupNotes = { account: () => account, purge: (id) => notes.purge(id) }
  await f.bots.reconcileOnStartup()
  bot = (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId
  memoryIs(true)
  notes.save({ botId: bot, account: accountA, groupId }, SECRET)
  log = []
  receipts = new Map()
  posting = undefined
})
afterEach(() => {
  f.close()
  rmSync(dir, { recursive: true, force: true })
})

async function turn() {
  await expect.poll(() => f.store.laneActivations(bot, 'chat', ['running']).length).toBe(1)
  await flush()
  const row = f.store.laneActivations(bot, 'chat', ['running'])[0]!
  const started = await start(f, row.id)
  const threadId = f.store.lastMainDispatch(row.id)!.threadId
  const read = groupMemoryTools(() => ({ turn: (id) => f.bots.groupMemoryTurn(id), notes, memory: new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' }) })).find((t) => t.name === 'group_memory_read')!
  return {
    ...started,
    threadId,
    remember: () => (read.handler({}, { caller: { threadId, runId: 'r' }, turn: { bot: started.prepared.authority } } as never) as { text: string }).text,
    ask: (question: string) => f.bots.askOwner(bot, row.id, questionAsksOf({ question, choices: ['Yes', 'No'] }) as never),
    end: (text: string) => finish(f, started.payload, 'completed', { text })
  }
}
type Turn = Awaited<ReturnType<typeof turn>>
/** Ana mentions the bot, and it does this. */
async function mentioned(does: (turn: Turn) => Promise<void>) {
  post({ memberId: ana, mentions: [groupBot], text: 'where are we going?' })
  const poll = bridge().poll(binding())
  await does(await turn())
  await poll
}
const fromMemory = async (t: Turn) => {
  expect(t.remember()).toContain(SECRET)
  await t.end(SECRET)
}
const askFromMemory = async (t: Turn) => {
  expect(t.remember()).toContain(SECRET)
  t.ask(`${SECRET} Shall I book it?`)
  await t.end('')
}
/** A question from no memory, answered; the turn that carries on does this, and Mousse stops before the bridge reads it. */
async function stoppedAfter(does: (turn: Turn) => Promise<void>) {
  await mentioned(async (t) => {
    t.ask('Do you mean the offsite?')
    await t.end('')
  })
  answer('Yes')
  const poll = bridge().poll(binding())
  const next = await turn()
  const state: GroupBotBridgeState = files().load(binding())
  const seen = log.length
  await does(next)
  await poll
  log.length = seen
  receipts = new Map([...receipts].filter(([, row]) => log.includes(row)))
  files().save(binding(), state)
}

describe.each([['switched off', false], ['left on', true]] as const)('with memory %s while Mousse was stopped', (_name, on) => {
  const posted = (text: string) => expect(said().filter((line) => line.includes(text)).length).toBe(on ? 1 : 0)

  it.each([['a reply', fromMemory], ['a question', askFromMemory]] as const)('%s of a turn that had ended, which the bridge had not read', async (_what, does) => {
    await stoppedAfter(does)
    await restart(on)
    await bridge().poll(binding())
    posted(SECRET)
    // The answer itself counted, whatever became of what the bot said next.
    expect(said().flatMap((text) => readGroupSettlement(text) ?? []).map((s) => s.words)).toEqual(['Answered by Ben: Yes'])
    expect(files().load(binding())).toMatchObject({ answered: [], pending: [] })
  })

  it.each([
    ['a reply kept and not sent', fromMemory, 'busy'],
    ['a question kept and not sent', askFromMemory, 'busy'],
    ['a reply sent with no word, which never arrived', fromMemory, 'unavailable'],
    ['a question sent with no word, which never arrived', askFromMemory, 'unavailable']
  ] as const)('%s', async (_what, does, code) => {
    posting = () => code
    await mentioned(does)
    expect(files().load(binding()).pending).toHaveLength(1)
    expect(said()).toEqual([])
    posting = undefined
    await restart(on)
    await bridge().poll(binding())
    posted(SECRET)
    expect(files().load(binding()).pending).toEqual([])
    expect(files().load(binding()).questions ?? []).toHaveLength(on && does === askFromMemory ? 1 : 0)
  })

  it('an answer that counted, which the bot had not carried on with', async () => {
    await mentioned(askFromMemory)
    answer('Yes')
    const receive = f.bots.receiveBotMessage
    f.bots.receiveBotMessage = async () => { throw new Error('stopping') }
    await expect(bridge().poll(binding())).rejects.toThrow('stopping')
    f.bots.receiveBotMessage = receive
    await restart(on)
    const poll = bridge().poll(binding())
    const next = await turn()
    // What everyone read in the channel, and memory only if it is on now.
    expect(next.prepared.prompt).toContain('Shall I book it?')
    expect(next.prepared.policy.tools!.allow!.some((name) => name.startsWith('group_memory'))).toBe(on)
    if (on) expect(next.remember()).toContain(SECRET)
    else expect(next.remember()).not.toContain(SECRET)
    await next.end('Booked.')
    await poll
    expect(said().at(-1)).toBe('Booked.')
  })
})

it('holds back what may rest on memory while that cannot be read, and posts it once it can', async () => {
  await stoppedAfter(fromMemory)
  await restart(true)
  const read = f.bots.groupAnswerNeeds.bind(f.bots)
  f.bots.groupAnswerNeeds = () => { throw new Error('disk') }
  await expect(bridge().poll(binding())).rejects.toThrow('disk')
  expect(said().some((text) => text.includes(SECRET))).toBe(false)
  f.bots.groupAnswerNeeds = read
  await bridge().poll(binding())
  expect(said().filter((text) => text.includes(SECRET))).toHaveLength(1)
})

it('is not brought back by switching memory on again after what waited was dropped', async () => {
  posting = () => 'busy'
  await mentioned(fromMemory)
  posting = undefined
  await restart(false)
  await bridge().poll(binding())
  memoryIs(true)
  await bridge().poll(binding())
  expect(said()).toEqual([])
})

describe('while what a bot said from memory waits to be sent', () => {
  /** Kept and not sent; then this happens, with no read in between. */
  async function waiting(does: (turn: Turn) => Promise<void>, then: () => void | Promise<void>) {
    posting = () => 'busy'
    await mentioned(does)
    posting = undefined
    await then()
    await bridge().poll(binding())
  }
  it.each([['a reply', fromMemory, false], ['a question', askFromMemory, false], ['a reply', fromMemory, true], ['a question', askFromMemory, true]] as const)('%s is not posted once another account signs in (after a restart: %s)', async (_what, does, stops) => {
    await waiting(does, async () => { account = accountB; if (stops) await restart(true) })
    expect(said()).toEqual([])
  })
  it.each([['a reply', fromMemory], ['a question', askFromMemory]] as const)('%s is not posted when memory was switched off and on again', async (_what, does) => {
    await waiting(does, () => { memoryIs(false); memoryIs(true) })
    expect(said()).toEqual([])
    expect(files().load(binding()).questions ?? []).toEqual([])
  })
})

it('is dropped, not posted later, while it cannot be told who is signed in', async () => {
  posting = () => 'busy'
  await mentioned(fromMemory)
  posting = undefined
  await restart(true)
  account = undefined
  await bridge().poll(binding())
  account = accountA
  await bridge().poll(binding())
  expect(said()).toEqual([])
})

it.each([['a reply', false], ['a question', true]] as const)('%s from two accounts’ memory needs both', async (_what, asks) => {
  const [a, b] = [choiceOf(accountA), choiceOf(accountB)]
  notes.save({ botId: bot, account: accountB, groupId }, 'The budget is 900.')
  choose(a, b)
  await mentioned(async (t) => {
    expect(t.remember()).toContain(SECRET)
    account = accountB
    expect(t.remember()).toContain('The budget is 900.')
    choose(a)
    if (asks) t.ask('The budget is 900. Go?')
    await t.end('The budget is 900.')
  })
  expect(said()).toEqual([])
  account = accountA
  await bridge().poll(binding())
  expect(said()).toEqual([])
})

it('posts what used no memory, though memory was switched off before the start', async () => {
  await stoppedAfter((t) => t.end('Good question.'))
  await restart(false)
  await bridge().poll(binding())
  expect(said().at(-1)).toBe('Good question.')
})
