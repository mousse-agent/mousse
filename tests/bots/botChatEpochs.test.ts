import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getDefaultSettings, settingCompactionPoint } from '../../src/shared/settings'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { createBotMemoryAdmin } from '../../src/mms/bots/memory/admin'
import { BOT_MEMORY_PROTOCOL, createBotContextProvider } from '../../src/mms/bots/memory/contextPack'
import { botFixture, chatOf, createBot, finish, PI, start, type BotFixture } from './botFixture'
import { BOT_FOLD_LINE_PREFIX, BOT_FOLD_LINE_TEXT, BOT_FOLD_LINE_TITLE } from '../../src/shared/bots/personal/memory'

/**
 * Chat epochs (docs/plans/bot-context.md §14), at the engine, with the real pack provider: on a runtime that resumes a
 * thread's conversation, a bot's chat turn after the first of its epoch is not cleared and runs
 * on the thread's history, with the same system text and tool list, so what the runtime already sent stays byte for
 * byte the start of its next request. A failed turn, /clear, a forget, a model change, a conversation that reached the
 * point where a thread compacts under the owner's setting, and a resume the runtime lost each start the next turn from a
 * cleared context. The pack's side is in
 * tests/bots/memory/botChatEpochPack.test.ts.
 */

/** Where a thread compacts under the default Compact context setting on a 400k-token model: the bot's fold point. */
const FOLD_AT = settingCompactionPoint(getDefaultSettings().context, 400_000)!

describe('a bot chat on epochs', () => {
  let f: BotFixture
  let botId: string
  let memory: BotMemoryStore
  beforeEach(async () => {
    f = botFixture()
    const defaults = getDefaultSettings()
    f.host.settings = { get: () => defaults, set: () => defaults } as never
    f.host.chatResumes = (instanceId) => instanceId === PI.instanceId
    memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
    f.host.context = createBotContextProvider({ store: memory, journal: { syncThread: async () => {} } })
    ;({ botId } = await createBot(f, { reply: 'Hello! I am ready.' }))
  })
  afterEach(() => f.close())

  async function chatTurn(text: string, id: string) {
    await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    return { activation, ...(await start(f, activation.id)) }
  }

  it('a later turn resumes the conversation: nothing cleared or rebuilt, and the same system text and tools, a memory save between them included', async () => {
    const cleared = f.cleared.length
    const first = await chatTurn('What is on today?', 'u1')
    await finish(f, first.payload, 'completed', { text: 'Two meetings.' })
    memory.save(botId, { lane: 'chat', kind: 'owner', text: 'The owner likes short replies.', activationId: first.activation.id })
    const second = await chatTurn('And tomorrow?', 'u2')
    expect(f.cleared.length).toBe(cleared)
    expect(second.prepared.history).toBe('thread')
    // Only what is new: no protocol, memory or recent chat again.
    expect(second.prepared.preamble).not.toContain(BOT_MEMORY_PROTOCOL)
    // The runtime's next request starts with every byte its last one sent: the same system text and tool list, then
    // the first turn's conversation, resumed (not cleared: `thread`).
    expect(second.prepared.instructions).toBe(first.prepared.instructions)
    expect(second.prepared.policy.tools).toEqual(first.prepared.policy.tools)
    // The turn's usage row names the epoch, as the first turn's does.
    expect(f.store.turnUsage(second.activation.id, 1)!.contextGen).toBe(f.store.turnUsage(first.activation.id, 1)!.contextGen)
    expect(f.store.turnUsage(second.activation.id, 1)!.freshContext).toBe(false)
    await finish(f, second.payload, 'completed', { text: 'Free.' })
  })

  it('a later turn is not sent the list of Mousse tools again while it is the same; a changed list is, and a new epoch sends it again', async () => {
    const tools = ['memory_save', 'wake']
    const first = await chatTurn('What is on today?', 'u1')
    expect(first.prepared.usableToolsHeld?.(tools)).toBe(false)
    await finish(f, first.payload, 'completed', { text: 'Two meetings.' })
    const second = await chatTurn('And tomorrow?', 'u2')
    expect(second.prepared.usableToolsHeld?.(tools)).toBe(true)
    // The owner allowed one more tool: the list is sent, and held from then on.
    expect(second.prepared.usableToolsHeld?.([...tools, 'web_search'])).toBe(false)
    await finish(f, second.payload, 'completed', { text: 'Free.' })
    const third = await chatTurn('Thanks', 'u3')
    expect(third.prepared.usableToolsHeld?.([...tools, 'web_search'])).toBe(true)
    // A failed turn ends the epoch: the next turn starts a new conversation, which holds no list.
    await finish(f, third.payload, 'failed')
    const fourth = await chatTurn('Hello again', 'u4')
    expect(fourth.prepared.history).toBe('cleared')
    expect(fourth.prepared.usableToolsHeld?.([...tools, 'web_search'])).toBe(false)
    await finish(f, fourth.payload, 'completed', { text: 'Hi.' })
  })

  it('a runtime that does not resume a thread\'s conversation keeps today\'s cleared context', async () => {
    f.host.chatResumes = () => false
    const cleared = f.cleared.length
    const turn = await chatTurn('Hi', 'u1')
    expect(turn.prepared.history).toBe('cleared')
    expect(f.cleared.length).toBe(cleared + 1)
    expect(turn.prepared.preamble).toContain(BOT_MEMORY_PROTOCOL)
  })

  it.each([
    ['a failed turn', async (turn: Awaited<ReturnType<typeof chatTurn>>) => { await finish(f, turn.payload, 'failed') }],
    ['/clear', async (turn: Awaited<ReturnType<typeof chatTurn>>) => {
      await finish(f, turn.payload, 'completed', { text: 'OK.' })
      await f.bots.clearChat(botId)
    }],
    ['a forget', async (turn: Awaited<ReturnType<typeof chatTurn>>) => {
      memory.save(botId, { lane: 'chat', kind: 'owner', text: 'My PIN hint is the dog.', activationId: turn.activation.id })
      await finish(f, turn.payload, 'completed', { text: 'Saved.' })
      createBotMemoryAdmin({ store: memory }).forget(botId, 'm1')
    }],
    ['a model change', async (turn: Awaited<ReturnType<typeof chatTurn>>) => {
      await finish(f, turn.payload, 'completed', { text: 'OK.' })
      f.candidates = [{ instanceId: PI.instanceId, model: 'some/other-model' }]
    }],
    ['a full conversation', async (turn: Awaited<ReturnType<typeof chatTurn>>) => {
      turn.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: FOLD_AT, cacheWrite: 0, contextWindow: 400_000 } })
      await finish(f, turn.payload, 'completed', { text: 'OK.' })
    }],
    ['a resume the runtime lost (it ran the turn in a new conversation)', async (turn: Awaited<ReturnType<typeof chatTurn>>) => {
      turn.prepared.metrics!({ totalResponseTimeMs: 1, resumeLost: true })
      await finish(f, turn.payload, 'completed', { text: 'OK.' })
    }]
  ] as const)('%s starts the next turn from a cleared context', async (_name, between) => {
    const first = await chatTurn('Hi', 'u1')
    first.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: 18_000, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, first.payload, 'completed', { text: 'Hi.' })
    const turn = await chatTurn('Go on', 'u2')
    expect(turn.prepared.history).toBe('thread')
    await between(turn)
    const cleared = f.cleared.length
    const next = await chatTurn('And now?', 'u3')
    expect(next.prepared.history).toBe('cleared')
    expect(f.cleared.length).toBe(cleared + 1)
    expect(next.prepared.preamble).toContain(BOT_MEMORY_PROTOCOL)
  })

  it('a runtime compaction on a later turn gives the whole memory again, not the turn\'s update, and ends the epoch', async () => {
    const first = await chatTurn('Hi', 'u1')
    memory.save(botId, { lane: 'chat', kind: 'owner', text: 'The owner likes short replies.', activationId: first.activation.id })
    await finish(f, first.payload, 'completed', { text: 'Hi.' })
    const turn = await chatTurn('Go on', 'u2')
    expect(turn.prepared.preamble).not.toContain(BOT_MEMORY_PROTOCOL)
    turn.prepared.steer!.compacted()
    const regive = turn.prepared.steer!.peek()!
    expect(regive).toContain('Your context was just summarised')
    expect(regive).toContain(BOT_MEMORY_PROTOCOL)
    expect(regive).toContain('The owner likes short replies.')
    await finish(f, turn.payload, 'completed', { text: 'OK.' })
    expect((await chatTurn('And now?', 'u3')).prepared.history).toBe('cleared')
  })

  it('a conversation goes on past 100k tokens and an idle hour while it is short of where a thread would compact', async () => {
    const first = await chatTurn('Hi', 'u1')
    first.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: 18_000, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, first.payload, 'completed', { text: 'Hi.' })
    const turn = await chatTurn('Go on', 'u2')
    turn.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: 120_000, cacheWrite: 0, contextWindow: 400_000 }, promptCache: { at: f.clock.now, ttlMs: 3_600_000 } })
    await finish(f, turn.payload, 'completed', { text: 'OK.' })
    f.clock.now += 2 * 3_600_000
    expect((await chatTurn('And now?', 'u3')).prepared.history).toBe('thread')
  })

  it('where a thread would compact it folds, without waiting for a digest that has not come, and the chat shows one quiet line where older chat moved into the summary', async () => {
    // A digest that never comes.
    f.host.context = createBotContextProvider({ store: memory, journal: { syncThread: async () => {} }, digest: () => new Promise<string>(() => {}) })
    const first = await chatTurn('Hi', 'u1')
    first.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: 8_000, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, first.payload, 'completed', { text: 'Hi.' })
    // Close to the point: the digest is asked for, and the conversation goes on.
    const turn = await chatTurn('Go on', 'u2')
    turn.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: FOLD_AT - 10_000, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, turn.payload, 'completed', { text: 'OK.' })
    const near = await chatTurn('More', 'u3')
    expect(near.prepared.history).toBe('thread')
    near.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: FOLD_AT, cacheWrite: 0, contextWindow: 400_000 } })
    // Chat past the tail a fold keeps (this fixture journals nothing by itself), so older chat moves into the summary.
    for (const n of [1, 2, 3, 4]) memory.append({ botId, sourceKey: `bm:long${n}`, kind: 'bot_msg', lane: 'chat', who: 'bot', text: 'word '.repeat(1_000) })
    await finish(f, near.payload, 'completed', { text: 'Sure.' })
    expect(chatOf(f, botId).filter((message) => message.id.startsWith(BOT_FOLD_LINE_PREFIX))).toEqual([])
    const next = await chatTurn('And now?', 'u4')
    expect(next.prepared.history).toBe('cleared')
    expect(chatOf(f, botId).filter((message) => message.id.startsWith(BOT_FOLD_LINE_PREFIX)))
      .toEqual([expect.objectContaining({ text: BOT_FOLD_LINE_TEXT, systemLine: true, systemTitle: BOT_FOLD_LINE_TITLE })])
  })

  it('a fold that moves no chat into the summary cut no history, and the chat shows no line for it', async () => {
    // A digest that never comes.
    f.host.context = createBotContextProvider({ store: memory, journal: { syncThread: async () => {} }, digest: () => new Promise<string>(() => {}) })
    const first = await chatTurn('Hi', 'u1')
    first.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: 8_000, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, first.payload, 'completed', { text: 'Hi.' })
    // Close to the point: the digest is asked for, and the conversation goes on.
    const turn = await chatTurn('Go on', 'u2')
    turn.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: FOLD_AT - 10_000, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, turn.payload, 'completed', { text: 'OK.' })
    const near = await chatTurn('More', 'u3')
    expect(near.prepared.history).toBe('thread')
    near.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: FOLD_AT, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, near.payload, 'completed', { text: 'Sure.' })
    expect(chatOf(f, botId).filter((message) => message.id.startsWith(BOT_FOLD_LINE_PREFIX))).toEqual([])
    const next = await chatTurn('And now?', 'u4')
    expect(next.prepared.history).toBe('cleared')
    expect(chatOf(f, botId).filter((message) => message.id.startsWith(BOT_FOLD_LINE_PREFIX))).toEqual([])
  })
})
