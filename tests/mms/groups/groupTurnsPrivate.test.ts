/**
 * What a bot is asked and says in a chat Group stays in that Group: nothing of it reaches the owner's private chat with
 * the bot, its search, its summaries or a later private turn. Over the real bot engine, a real `bots.db` and the
 * profile's own memory (`createProfileBotMemory`); the provider and the thread transcripts are scripted.
 *
 * The ways it could get out: the chat rows and their live events, the journal's chat rows, the transcript copy (in time,
 * late, and at startup, when another turn is the thread's latest), and the notices' conversation, which runs on the same
 * thread.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { BotMemoryStore } from '../../../src/mms/bots/memory/BotMemoryStore'
import { botThreadsForCatchUp } from '../../../src/mms/bots/memory/capture'
import { createProfileBotMemory } from '../../../src/mms/bots/memory/profileMemory'
import type { ChatMessage } from '../../../src/shared/types'
import { botFixture, createBot, finish, flush, start, type BotFixture } from '../../bots/botFixture'

const hex = (c: string) => c.repeat(32)
const SEL = { instanceId: 'claude', model: 'claude-opus' }
let f: BotFixture
let bot: string
let memory: BotMemoryStore
let made: ReturnType<typeof createProfileBotMemory>
let shown: string[]
const threads = new Map<string, ChatMessage[]>()
let n = 0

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
  await f.bots.receiveBotMessage({ botId: bot, from: { node, botId: hex('e'), name: 'x', chain: 0 }, message: asked, messageId: node.startsWith('group-') ? `${hex('b')}-${id}` : id, device: { limit: 'ask' }, origin: 'webhook' })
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
const inGroup = () => turn(`group-${hex('a')}`, 'where is GROUPWORD', 'GROUPWORD is in Lisbon')
const fromBot = () => turn('node-1', 'PRIVATEWORD please', 'PRIVATEWORD done')
const sync = (at: { id: string; threadId: string }) => made.journal.syncThread({ botId: bot, threadId: at.threadId, lane: 'chat', activationId: at.id })
const found = (word: string) => memory.search(bot, { query: word }).length

it('shows and finds nothing of a Group turn in the private chat', async () => {
  const group = await inGroup()
  await sync(group)
  const other = await fromBot()
  await sync(other)
  expect(other.threadId).toBe(group.threadId)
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
