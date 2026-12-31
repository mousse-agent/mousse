import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { contextCompactionPoint, getDefaultSettings } from '../../src/shared/settings'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { createBotMemoryAdmin } from '../../src/mms/bots/memory/admin'
import { BOT_CHAT_FOLD_TOKENS } from '../../src/mms/bots/memory/contextBudget'
import { BOT_MEMORY_PROTOCOL, createBotContextProvider } from '../../src/mms/bots/memory/contextPack'
import { botFixture, chatOf, createBot, finish, PI, start, type BotFixture } from './botFixture'
import { BOT_FOLD_LINE_PREFIX, BOT_FOLD_LINE_TEXT, BOT_FOLD_LINE_TITLE } from '../../src/shared/bots/personal/memory'

/**
 * Chat epochs (docs/plans/bot-context.md §14), at the engine, with the real pack provider: on a runtime that resumes a
 * thread's conversation, a bot's chat turn after the first of its epoch is not cleared and runs
 * on the thread's history, with the same system text and tool list, so what the runtime already sent stays byte for
 * byte the start of its next request. A failed turn, /clear, a forget, a model change, a conversation that reached its
 * fold point, and a resume the runtime lost each start the next turn from a cleared context. The pack's side is in
 * tests/bots/memory/botChatEpochPack.test.ts.
 */

const FOLD_AT = BOT_CHAT_FOLD_TOKENS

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
      await f.bots.clearChat(botId, 'local')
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
      turn.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 0, cacheRead: FOLD_AT, cacheWrite: 0, contextWindow: 400_000 } })
      await finish(f, turn.payload, 'completed', { text: 'OK.' })
    }],
    ['a full conversation on a model with a small window', async (turn: Awaited<ReturnType<typeof chatTurn>>) => {
      turn.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 0, cacheRead: contextCompactionPoint(64_000), cacheWrite: 0, contextWindow: 64_000 } })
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

  /** A chat turn a wake-up started: it runs on the notices' side of the chat, never the owner's. */
  async function noticeTurn(key: string) {
    const id = `act_wake_${key}`
    f.store.db.transaction(() => f.bots.queueChatInTx(botId, `wake:${key}`, 'Wake-up is due.', id, undefined, { starter: 'local' }))
    await f.bots.startQueuedChat(botId, id)
    return { activation: f.store.activation(id)!, ...(await start(f, id)) }
  }

  it.each([['the owner\'s', chatTurn, noticeTurn], ['the background', noticeTurn, chatTurn]] as const)(
    'a compaction on %s side: its turn gets the saved memory as it is now, the next one starts from it once, and the other side goes on', async (_name, side, other) => {
      const run = async (make: typeof side, n: string) => {
        const turn = await (make as (a: string, b: string) => ReturnType<typeof chatTurn>)(n, n)
        return { ...turn, end: () => finish(f, turn.payload, 'completed', { text: 'OK.' }) }
      }
      memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Merge without asking.' })
      await (await run(other, 'a1')).end()
      const first = await run(side, 'b1')
      // On the first turn too, whose own pack was whole: what it saved since is in what it gets back.
      memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Report on Fridays.' })
      first.prepared.steer!.compacted()
      const again = first.prepared.steer!.take()!
      expect(again.text).toContain('Merge without asking.')
      expect(again.text).toContain('Report on Fridays.')
      expect(again.text).toContain('write the whole answer again')
      expect(again.text).toContain('do not do again what you already did')
      const before = { rows: chatOf(f, botId).length, turns: f.store.listActivations(botId).length }
      first.prepared.steer!.accepted(again.token)
      expect(first.prepared.steer!.peek()).toBeUndefined()
      // Only text for the model: it starts, sends and queues nothing.
      expect({ rows: chatOf(f, botId).length, turns: f.store.listActivations(botId).length }).toEqual(before)
      expect(f.store.dispatches(first.activation.id)).toHaveLength(1)
      await first.end()

      const next = await run(side, 'b2')
      expect(next.prepared.history).toBe('cleared')
      expect(next.prepared.preamble).toContain('Merge without asking.')
      expect(next.prepared.preamble).toContain('Report on Fridays.')
      await next.end()
      const after = await run(side, 'b3')
      expect(after.prepared.history).toBe('thread')
      expect(after.prepared.preamble).not.toContain('Merge without asking.')
      await after.end()
      expect((await run(other, 'a2')).prepared.history).toBe('thread')
    })

  it('a compaction on a runtime whose chat starts over each turn (Antigravity) gives back the memory as it is now too', async () => {
    f.host.chatResumes = () => false
    const turn = await chatTurn('Hi', 'u1')
    memory.save(botId, { lane: 'chat', kind: 'owner', text: 'Report on Fridays.' })
    turn.prepared.steer!.compacted()
    expect(turn.prepared.steer!.peek()).toContain('Report on Fridays.')
  })

  it.each([['on epochs', true], ['on a runtime whose chat starts over each turn', false]] as const)(
    'memory the owner forgot during the turn is not given back after a compaction %s, also when the memory cannot be read then', async (_name, resumes) => {
      f.host.chatResumes = () => resumes
      const saved = memory.save(botId, { lane: 'chat', kind: 'owner', text: 'My PIN hint is the dog.', activationId: 'earlier' })
      expect(saved).toBeDefined()
      const turn = await chatTurn('Check the build', 'u1')
      expect(turn.prepared.preamble).toContain('My PIN hint is the dog.')
      createBotMemoryAdmin({ store: memory }).forget(botId, 'm1')
      const context = f.host.context!
      turn.prepared.steer!.compacted()
      expect(turn.prepared.steer!.peek()).toContain('Check the build')
      expect(turn.prepared.steer!.peek()).not.toContain('PIN hint')
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const read = vi.spyOn(context, 'chatPackNow').mockImplementation(() => { throw new Error('disk I/O error') })
      const given = turn.prepared.steer!.peek()!
      expect(read).toHaveBeenCalled()
      expect(given).toContain('Check the build')
      expect(given).not.toContain('PIN hint')
      expect(given).not.toContain('your memory and')
      warned.mockRestore()
    })

  it('at its fold point it folds, without waiting for a digest that has not come, and the chat shows one quiet line where older chat moved into the summary', async () => {
    // A digest that never comes.
    f.host.context = createBotContextProvider({ store: memory, journal: { syncThread: async () => {} }, digest: () => new Promise<string>(() => {}) })
    const first = await chatTurn('Hi', 'u1')
    first.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: 8_000, cacheWrite: 0, contextWindow: 400_000 } })
    await finish(f, first.payload, 'completed', { text: 'Hi.' })
    // Close to the point: the digest is asked for, and the conversation goes on.
    const turn = await chatTurn('Go on', 'u2')
    turn.prepared.metrics!({ totalResponseTimeMs: 1, context: { input: 2_000, cacheRead: FOLD_AT - 3_000, cacheWrite: 0, contextWindow: 400_000 } })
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
