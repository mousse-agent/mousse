import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getDefaultSettings } from '../../src/shared/settings'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { BOT_MEMORY_PROTOCOL, createBotContextProvider } from '../../src/mms/bots/memory/contextPack'
import { botFixture, chatOf, createBot, finish, flush, PI, runDispatch, start, type BotFixture } from './botFixture'

/**
 * A bot's chat turn that was to go on in the runtime's conversation, when the runtime opens a new one instead (its
 * session is gone, or what the owner allows changed the system text): what the turn gives the runtime for it
 * (`PreparedBotTurn.replaced`), on the owner's side and the notices' (background updates), with the real pack provider.
 * What each runtime then sends is in tests/codexProvider.test.ts and tests/claudeOneShotExit.test.ts.
 */

const WISH = 'Never merge anything on a Friday.'

describe('a chat turn whose conversation was replaced', () => {
  let f: BotFixture
  let botId: string
  let memory: BotMemoryStore
  let resumes: boolean
  beforeEach(async () => {
    f = botFixture()
    const defaults = getDefaultSettings()
    f.host.settings = { get: () => defaults, set: () => defaults } as never
    resumes = true
    f.host.chatResumes = (instanceId) => resumes && instanceId === PI.instanceId
    memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
    f.host.context = createBotContextProvider({ store: memory, journal: { syncThread: async () => {} } })
    ;({ botId } = await createBot(f, { reply: 'Hello! I am ready.' }))
    memory.save(botId, { lane: 'chat', kind: 'owner', text: WISH, activationId: 'earlier' })
  })
  afterEach(() => f.close())

  async function ownerTurn(id: string) {
    await f.bots.service.chatSend({ botId, text: `Message ${id}`, clientRequestId: id })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    return { activation, ...(await start(f, activation.id)) }
  }
  /** A background update: another bot's message, which runs on the notices' thread. */
  async function noticeTurn(id: string) {
    const like = f.store.listActivations(botId).find((row) => row.lane === 'chat')!
    f.store.insertActivation({ ...like, id: `notice-${id}`, idempotencyKey: `botmsg:other:${id}`, status: 'queued', endReason: null, threadId: null } as never, {})
    await f.bots.pump(botId)
    const activation = f.store.activation(`notice-${id}`)!
    return { activation, ...(await start(f, activation.id)) }
  }
  const sides = [['the owner chat', ownerTurn], ['a background update', noticeTurn]] as const

  it.each(sides)('%s: the new conversation gets core memory now, and the next turn only what is new', async (_name, turn) => {
    await finish(f, (await turn('u1')).payload, 'completed', { text: 'Hi.' })
    const second = await turn('u2')
    expect(second.prepared.history).toBe('thread')
    expect(second.prepared.preamble).not.toContain(WISH)
    const given = second.prepared.replaced!()
    expect(given.preamble).toContain(WISH)
    expect(given.preamble).toContain(BOT_MEMORY_PROTOCOL)
    // The pack holds the recent chat: the thread's own transcript does not go beside it.
    expect(given.historyFrom).toBeUndefined()
    expect(second.prepared.replaced!().preamble).toBe(given.preamble)
    await finish(f, second.payload, 'completed', { text: 'OK.' })
    const third = await turn('u3')
    expect(third.prepared.history).toBe('thread')
    expect(third.prepared.preamble).not.toContain(WISH)
  })

  it.each(sides)('%s: a new conversation that is then compacted gets the memory once more, and the next turn starts over with it once', async (_name, turn) => {
    const count = (text: string | undefined) => (text ?? '').split(WISH).length - 1
    await finish(f, (await turn('u1')).payload, 'completed', { text: 'Hi.' })
    const second = await turn('u2')
    expect(count(second.prepared.replaced!().preamble)).toBe(1)
    second.prepared.steer!.compacted()
    const given = second.prepared.steer!.take()!
    expect(count(given.text)).toBe(1)
    second.prepared.steer!.accepted(given.token)
    expect(second.prepared.steer!.peek()).toBeUndefined()
    await finish(f, second.payload, 'completed', { text: 'OK.' })
    const third = await turn('u3')
    expect(third.prepared.history).toBe('cleared')
    expect(count(third.prepared.preamble)).toBe(1)
    expect(third.prepared.replaced).toBeUndefined()
  })

  it.each([['failed'], ['interrupted']] as const)('a replacement whose turn %s is not gone on from: the next turn starts over with the whole pack', async (status) => {
    await finish(f, (await ownerTurn('u1')).payload, 'completed', { text: 'Hi.' })
    const second = await ownerTurn('u2')
    second.prepared.replaced!()
    await finish(f, second.payload, status)
    await flush()
    const third = await ownerTurn('u3')
    expect(third.prepared.history).toBe('cleared')
    expect(third.prepared.replaced).toBeUndefined()
    expect(third.prepared.preamble).toContain(WISH)
  })

  it('the owner allows something while the turn waits: its continuation has the whole pack and the turn\'s own messages, not older chat', async () => {
    await finish(f, (await ownerTurn('u1')).payload, 'completed', { text: 'Hi.' })
    f.clock.now += 60_000
    const second = await ownerTurn('u2')
    const began = f.store.dispatch(second.activation.id, 1)!.startedAt!
    second.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked.' })
    await finish(f, second.payload, 'completed', { text: 'I need your threads first.' })
    f.clock.now += 60_000
    await f.bots.service.answer(botId, chatOf(f, botId).findLast((row) => row.ask)!.ask!.askId, 'allow')
    await flush()
    const next = await start(f, second.activation.id, 2)
    expect(next.prepared.history).toBe('thread')
    expect(next.prepared.preamble).not.toContain(WISH)
    const given = next.prepared.replaced!()
    expect(given.preamble).toContain(WISH)
    expect(given.historyFrom).toBe(new Date(began).toISOString())
  })

  // Antigravity (as every ACP agent, and Pi) runs no chat epochs: no turn of it ever holds only what is new.
  it.each(sides)('%s on a runtime that keeps no chat conversation (Antigravity): every turn has the whole pack', async (_name, turn) => {
    resumes = false
    for (const id of ['u1', 'u2']) {
      const { prepared, payload } = await turn(id)
      expect(prepared.history).toBe('cleared')
      expect(prepared.preamble).toContain(WISH)
      expect(prepared.replaced).toBeUndefined()
      await finish(f, payload, 'completed', { text: 'OK.' })
    }
  })

  it('a run has the whole pack on every turn, whatever the runtime keeps', async () => {
    const run = await f.bots.activate({ botId, input: 'Check the build', clientRequestId: 'run-1' })
    expect((await runDispatch(f, run.id, 1, { text: 'Done.' })).preamble).toContain(WISH)
  })

  it('a compacted worker keeps its brief but drops forgotten memory and reads the current one', async () => {
    const run = await f.bots.activate({ botId, input: 'Check the build', clientRequestId: 'compact' })
    const { prepared } = await start(f, run.id)
    expect(prepared.preamble).toContain(WISH)
    memory.forget(botId, { id: 'm1', by: 'owner_ui' })
    memory.save(botId, { lane: 'owner_ui', kind: 'owner', text: 'Write in French.' })
    const steer = prepared.steer!
    steer.compacted()
    const rebuilt = steer.take()!.text
    expect(rebuilt).toContain('Check the build')
    expect(rebuilt).not.toContain(WISH)
    expect(rebuilt).toContain('Write in French.')
  })

  it('keeps the assignment without replaying the first memory when the current one cannot be read', async () => {
    const run = await f.bots.activate({ botId, input: 'Inspect the release', clientRequestId: 'unavailable' })
    const { prepared } = await start(f, run.id)
    expect(prepared.preamble).toContain(WISH)
    f.host.context!.runPackNow = () => { throw new Error('unavailable') }
    prepared.steer!.compacted()
    const given = prepared.steer!.take()!.text
    expect(given).toContain('Inspect the release')
    expect(given).not.toContain(WISH)
  })

  it('a model switch and a lost session each pick up the latest work without losing the activation history', async () => {
    const run = await f.bots.activate({ botId, input: 'Prepare a release summary', clientRequestId: 'switch' })
    const first = await start(f, run.id)
    const began = f.store.dispatch(run.id, 1)!.startedAt!
    const report = (text: string) => memory.append({ botId, kind: 'run_report', who: 'bot', lane: 'run', activationId: 'other', sourceKey: text, text })
    report('Packaging finished.')
    const pick = { instanceId: PI.instanceId, model: 'next-model' }
    f.bots.setModel(botId, run.id, 'now', { pick })
    await finish(f, first.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
    const next = await start(f, run.id, 2)
    expect(next.prepared.selection).toMatchObject(pick)
    expect(next.prepared.preamble).toContain('Packaging finished.')
    report('Checks passed.')
    const replaced = next.prepared.replaced!()
    expect(replaced.preamble).toContain('Checks passed.')
    expect(replaced.historyFrom).toBe(new Date(began).toISOString())
  })
})
