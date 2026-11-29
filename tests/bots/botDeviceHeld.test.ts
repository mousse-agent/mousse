import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { remoteBotMethods, type RemoteBotMethod } from '../../src/mms/bridge/remote/RemoteBots'
import type { PermissionMode } from '../../src/shared/permissionMode'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

/**
 * What a bot does with the owner's threads in a turn that acts for another device is held to that device's limit here
 * (rules 5 and 11): the turn its message starts, and everything it sets up for later. A schedule added from the device,
 * or by the bot in a turn held to it, keeps the device; so do a reminder, a wake and the work they start. Each run is
 * held to the narrower of the limit saved then and the device's limit now, and only reads the owner's threads once the
 * device no longer reaches the bot. What this computer's own window sets up is held to no device, as before.
 *
 * `ownerTurn` is what the orchestrator asks before a bot starts, messages or schedules work in a thread
 * (`OrchestratorService`): undefined refuses, a limit caps the thread's access, `{}` is Full access.
 *
 * Rows: who sets it up (a device at Full with a lower limit, the bot in that device's chat turn, this computer's window)
 * × what (a schedule, work, a reminder's work, a wake) × the device now (unchanged, lowered, raised, gone, unreadable).
 */

const MIN = 60_000
const PHONE = 'n_phone'
const phone = { caller: { node: PHONE, user: 'u' } } as unknown as RpcContext

let f: BotFixture
let botId: string
/** Each device's limit here now, as Bridge reads it (Settings, Devices); null: it no longer reaches the bot; absent: unreadable. */
const now = new Map<string, PermissionMode | null>()

beforeEach(async () => {
  now.clear()
  f = botFixture({ deviceLimit: (_botId, node) => (now.has(node) ? now.get(node)! : undefined) })
  botId = (await createBot(f, { reply: 'Hello.' })).botId
  await f.bots.reconcileOnStartup()
})
afterEach(() => f.close())

async function call(methods: RpcMethod[], name: RemoteBotMethod, params: unknown, caller: RpcContext): Promise<unknown> {
  const method = methods.find((entry) => entry.method === name)!
  const valid = method.validate ? method.validate(params) : params
  method.authorize?.(valid, caller)
  await method.authorizeNew?.(valid, caller)
  return method.handle(valid, caller)
}

/** The schedule's next run, as the shared scheduler starts it an hour on. */
async function nextRun(): Promise<string> {
  const { inserted } = await f.tickSchedules(new Date(f.clock.now + 60 * MIN))
  expect(inserted).toHaveLength(1)
  return inserted[0]!
}

/** A chat turn the owner's message started: from the phone at `limit`, or (none) from this computer's window. */
async function chatTurn(text: string, id: string, limit?: PermissionMode) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(limit ? { from: { limit, node: PHONE } } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, turn: await start(f, activation.id) }
}

describe('a schedule added for another device runs held to that device', () => {
  it('added from the device at Full, whose limit here is below Full access: each run acts within that limit, and the device\'s limit then', async () => {
    now.set(PHONE, 'accept_edits')
    const methods = remoteBotMethods({ bots: () => f.bots.service, deviceLimit: (node) => now.get(node) ?? 'ask' })
    await call(methods, 'bots.schedules.add', { botId, when: { kind: 'interval', minutes: 60 }, prompt: 'Tidy my threads.' }, phone)
    const run = await nextRun()
    expect(f.bots.ownerTurn(run)).toEqual({ limit: 'accept_edits' })
    // Lowered since: the run's next thread call is held to the new limit.
    now.set(PHONE, 'ask')
    expect(f.bots.ownerTurn(run)).toEqual({ limit: 'ask' })
    // Raised since: never wider than the limit it was added with.
    now.set(PHONE, 'full')
    expect(f.bots.ownerTurn(run)).toEqual({ limit: 'accept_edits' })
    // Unreadable (Bridge is off): the limit it was added with holds.
    now.delete(PHONE)
    expect(f.bots.ownerTurn(run)).toEqual({ limit: 'accept_edits' })
    // The device no longer reaches the bot (left, blocked, Off, or off its Devices): the run only reads the threads.
    now.set(PHONE, null)
    expect(f.bots.ownerTurn(run)).toBeUndefined()
  })

  it('added by the bot in a turn the device\'s message started: its runs are held to that device too', async () => {
    const { activation, turn } = await chatTurn('From my phone: tidy my threads every hour.', 'p1', 'ask')
    f.bots.tools.schedules.add(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Tidy my threads.' }, activation.id)
    await finish(f, turn.payload, 'completed', { text: 'Every hour.' })
    now.set(PHONE, 'full')
    expect(f.bots.ownerTurn(await nextRun())).toEqual({ limit: 'ask' })
  })

  it('one added on this computer, from its Automations page or by the bot in its own window\'s turn, is held to no device', async () => {
    now.set(PHONE, null)
    await f.bots.service.addSchedule(botId, { kind: 'interval', minutes: 60 }, 'Tidy my threads.')
    const fromPage = await nextRun()
    expect(f.bots.ownerTurn(fromPage)).toEqual({})
    expect(f.store.activation(fromPage)!.trigger).not.toHaveProperty('owner')
    await finish(f, (await start(f, fromPage)).payload, 'completed', { text: 'Tidied.' })
    for (const entry of f.book.list(botId)) f.bots.removeSchedule(botId, entry.scheduleId)

    const { activation, turn } = await chatTurn('Tidy my threads every hour.', 'd1')
    f.bots.tools.schedules.add(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Tidy my threads.' }, activation.id)
    await finish(f, turn.payload, 'completed', { text: 'Every hour.' })
    expect(f.bots.ownerTurn(await nextRun())).toEqual({})
  })
})

describe('what a turn held to another device sets up for later is held to that device too', () => {
  it('work it hands off', async () => {
    const { activation, turn } = await chatTurn('From my phone: sort my threads.', 'p1', 'ask')
    const { workId } = await f.bots.tools.work.start(botId, activation.id, { title: 'Sort', brief: 'Sort the threads.', key: 'k1' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    expect(f.bots.ownerTurn(workId)).toEqual({ limit: 'ask' })
    now.set(PHONE, null)
    expect(f.bots.ownerTurn(workId)).toBeUndefined()
  })

  it('a reminder\'s work, started when it is due', async () => {
    const { activation, turn } = await chatTurn('From my phone: sort my threads in a minute.', 'p1', 'accept_edits')
    const { reminderId } = f.bots.tools.reminders.add(botId, activation.id, { dueAt: new Date(f.clock.now + MIN).toISOString(), text: 'Sorting now.', work: { title: 'Sort', brief: 'Sort the threads.' } })
    await finish(f, turn.payload, 'completed', { text: 'In a minute.' })
    f.clock.now += 2 * MIN
    await f.bots.deliverDueReminders()
    const work = f.store.activationByKey(`reminder:${reminderId}`)!
    expect(f.bots.ownerTurn(work.id)).toEqual({ limit: 'accept_edits' })
  })

  it('a wake, and the chat turn it starts', async () => {
    const { activation, turn } = await chatTurn('From my phone: check my threads in a minute.', 'p1', 'ask')
    const { wakeId } = await f.bots.tools.wakes!.add(botId, activation.id, { dueAt: new Date(f.clock.now + MIN).toISOString(), brief: 'Check the threads.' }) as { wakeId: string }
    await finish(f, turn.payload, 'completed', { text: 'Will do.' })
    f.clock.now += 2 * MIN
    await f.bots.deliverDueReminders()
    const woken = f.store.activationByKey(`wake:${wakeId}`)!
    expect(f.bots.ownerTurn(woken.id)).toEqual({ limit: 'ask' })
  })

  it('from this computer\'s own window, the same are held to no device', async () => {
    const { activation, turn } = await chatTurn('Sort my threads, and check them in a minute.', 'd1')
    const { workId } = await f.bots.tools.work.start(botId, activation.id, { title: 'Sort', brief: 'Sort the threads.', key: 'k1' })
    const { wakeId } = await f.bots.tools.wakes!.add(botId, activation.id, { dueAt: new Date(f.clock.now + MIN).toISOString(), brief: 'Check the threads.' }) as { wakeId: string }
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    expect(f.bots.ownerTurn(workId)).toEqual({})
    f.clock.now += 2 * MIN
    await f.bots.deliverDueReminders()
    expect(f.bots.ownerTurn(f.store.activationByKey(`wake:${wakeId}`)!.id)).toEqual({})
  })
})
