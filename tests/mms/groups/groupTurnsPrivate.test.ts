/**
 * What a bot was asked and said in a chat Group, in an earlier version, stays apart: nothing of it reaches the owner's private chat with
 * the bot, its search, its summaries or a later private turn. Over the real bot engine, a real `bots.db` and the
 * profile's own memory (`createProfileBotMemory`); the provider and the thread transcripts are scripted.
 *
 * The ways it could get out: the chat rows and their live events, the journal's chat rows, the transcript copy (in time,
 * late, and at startup, when another turn is the thread's latest), the notices' conversation, which runs on the same
 * thread, the thread's live stream to the owner's other devices, and a move of the bot to one of them.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { BotMemoryStore } from '../../../src/mms/bots/memory/BotMemoryStore'
import { botThreadsForCatchUp } from '../../../src/mms/bots/memory/capture'
import { createProfileBotMemory } from '../../../src/mms/bots/memory/profileMemory'
import type { ChatMessage } from '../../../src/shared/types'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'
import { earlierMention, mentionId } from '../../bots/earlierGroupTurns'

const hex = (c: string) => c.repeat(32)
const SEL = { instanceId: 'claude', model: 'claude-opus' }
let f: BotFixture
let bot: string
let memory: BotMemoryStore
let made: ReturnType<typeof createProfileBotMemory>
let shown: string[]
const threads = new Map<string, ChatMessage[]>()
let n = 0
const GROUP = 'group'
const MOVE = 'trf_leavesgroups01'

beforeEach(async () => {
  f = botFixture()
  threads.clear()
  shown = []
  made = createProfileBotMemory({
    memory: { db: f.store.db, log: () => {} },
    journal: { readThread: (id) => ({ messages: structuredClone(threads.get(id) ?? []) }), listThreads: () => botThreadsForCatchUp(f.store.captureThreads()) },
    activations: f.store
  })
  memory = made.memory
  f.host.journal!.appendInTx = (tx, row) => made.journal.appendInTx(tx, row)
  await f.bots.reconcileOnStartup()
  bot = (await createBot(f, { name: 'Notes', reply: 'Hello.' })).botId
  f.bots.events.on('message', (event: { message: { text: string } }) => shown.push(event.message.text))
})
afterEach(() => f.close())

/** One notice-side turn from `node`, answered; its transcript is written but not copied. */
async function turn(node: string, asked: string, answer: string) {
  const id = (++n).toString(16).padStart(32, '0')
  if (node === GROUP) await earlierMention(f, bot, asked, `${hex('b')}-${id}`)
  else await f.bots.receiveBotMessage({ botId: bot, from: { node, botId: hex('e'), name: 'x', chain: 0 }, message: asked, messageId: id, device: { limit: 'ask' }, origin: 'webhook' })
  await flush()
  const row = f.store.laneActivations(bot, 'chat', ['running'])[0]!
  const { payload } = await start(f, row.id)
  const threadId = f.store.lastMainDispatch(row.id)!.threadId
  const at = new Date(f.clock.now).toISOString()
  threads.set(threadId, [...(threads.get(threadId) ?? []),
    { id: `u${id}`, role: 'user', content: asked, timestamp: at, turnId: f.store.lastMainDispatch(row.id)!.runId! },
    { id: `t${id}`, role: 'assistant', kind: 'tool_call', content: '', timestamp: at, toolCall: { title: 'web_search', summary: '', details: [], toolName: 'web_search', input: { query: asked }, response: answer, status: 'complete' } },
    { id: `a${id}`, role: 'assistant', content: answer, timestamp: at }] as ChatMessage[])
  await finish(f, payload, 'completed', { text: answer })
  await flush()
  return { id: row.id, threadId }
}
const inGroup = () => turn(GROUP, 'where is GROUPWORD', 'GROUPWORD is in Lisbon')
const fromBot = () => turn('node-1', 'PRIVATEWORD please', 'PRIVATEWORD done')
const sync = (at: { id: string; threadId: string }) => made.journal.syncThread({ botId: bot, threadId: at.threadId, lane: 'chat', activationId: at.id })
const found = (word: string) => memory.search(bot, { query: word }).length

it('shows and finds nothing of a Group turn in the private chat', async () => {
  const group = await inGroup()
  await sync(group)
  const other = await fromBot()
  await sync(other)
  // A Group's turns run apart, on a thread that keeps no words (`groupWordsOnDisk.test.ts`).
  expect(other.threadId).not.toBe(group.threadId)
  const chat = JSON.stringify([f.bots.service.chatList(bot), f.bots.readBotChat(bot), f.bots.searchBotChats('GROUPWORD', 10), shown])
  expect(chat).toContain('PRIVATEWORD')
  expect(chat).not.toContain('Lisbon')
  expect(chat).not.toContain('where is')
  expect(f.bots.searchBotChats('GROUPWORD', 10)).toEqual([])
  expect([found('PRIVATEWORD') > 0, found('GROUPWORD')]).toEqual([true, 0])
  // What a pack, a summary or a digest is made of.
  expect(JSON.stringify(memory.journal(bot))).not.toContain('GROUPWORD')
})

it.each(['late', 'at startup'] as const)('copies a Group turn under no later turn, when the copy comes %s', async (when) => {
  await inGroup()
  const latest = await fromBot()
  if (when === 'late') await sync(latest)
  else await made.journal.catchUp()
  expect(memory.journal(bot).some((row) => row.kind === 'tool_call' && row.text.includes('PRIVATEWORD'))).toBe(true)
  expect(JSON.stringify(memory.journal(bot))).not.toContain('GROUPWORD')
})

it("starts the notices' next conversation over, and leaves the owner's going", async () => {
  const ask = (activationId: string, side: 'owner' | 'notices') => made.pack.chatContext({ botId: bot, activationId, side, start: true, selection: SEL, keep: (epoch) => (epoch && !epoch.ended ? undefined : 'none') })
  await ask('act_n1', 'notices')
  await ask('act_o1', 'owner')
  expect((await ask('act_n2', 'notices')).fresh).toBe(false)
  const group = await inGroup()
  await ask(group.id, 'notices')
  expect((await ask('act_n3', 'notices')).fresh).toBe(true)
  expect((await ask('act_o2', 'owner')).fresh).toBe(false)
})

it("never names a Group turn's thread, which another device would stream into the private chat", async () => {
  const status = () => f.bots.service.list().bots.find((entry) => entry.id === bot)!
  const running = async (node: string, id: string) => {
    if (node === GROUP) await earlierMention(f, bot, 'hi', id)
    else await f.bots.receiveBotMessage({ botId: bot, from: { node, botId: hex('e'), name: 'x', chain: 0 }, message: 'hi', messageId: id, device: { limit: 'ask' }, origin: 'webhook' })
    await flush()
    return start(f, f.store.laneActivations(bot, 'chat', ['running'])[0]!.id)
  }
  const group = await running(GROUP, mentionId('1'))
  expect([status().chat, status().botMessageChat]).toEqual([undefined, undefined])
  // Beside the owner's own turn, too.
  await f.bots.service.chatSend({ botId: bot, text: 'Hi', clientRequestId: 'own' })
  expect(status().chat).toHaveProperty('activationId')
  expect(status().chat).not.toHaveProperty('fromBot')
  expect(status().botMessageChat).toBeUndefined()
  await finish(f, group.payload, 'completed', { text: 'Done.' })
  await flush()
  await running('node-1', hex('2'))
  expect(status().botMessageChat).toHaveProperty('threadId')
})

it('leaves Group messages behind when the bot moves to another computer', async () => {
  await inGroup()
  await fromBot()
  await f.bots.service.transferPrepare(bot, MOVE, 'local')
  const parts: Buffer[] = []
  for (let offset = 0; ;) {
    const chunk = f.bots.service.transferRead(bot, MOVE, 'bundle', undefined, offset)
    parts.push(Buffer.from(chunk.dataB64, 'base64'))
    if (chunk.done) break
    offset = chunk.offset + parts.at(-1)!.length
  }
  const { messages, journal } = JSON.parse(Buffer.concat(parts).toString('utf8')) as { messages: unknown[]; journal: unknown[] }
  expect(JSON.stringify([messages, journal])).toContain('PRIVATEWORD')
  expect(JSON.stringify([messages, journal])).not.toContain('GROUPWORD')
})
