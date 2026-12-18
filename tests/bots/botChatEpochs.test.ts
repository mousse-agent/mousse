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
})
