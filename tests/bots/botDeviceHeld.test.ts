import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { remoteBotMethods, type RemoteBotMethod } from '../../src/mms/bridge/remote/RemoteBots'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { JobThreadView } from '../../src/mms/bots/jobs'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { MousseConfigStore, jobToDefinition } from '../../src/mms/config/MousseConfigStore'
import { ScheduledJobStore } from '../../src/mms/scheduled/ScheduledJobStore'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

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

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
async function tool(name: string, prepared: PreparedBotTurn, threadId: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const ctx = {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: prepared.authority },
    toolCallId: `call-${Math.random()}`,
    signal: new AbortController().signal,
    transport: 'mcp'
  } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

describe('what comes back from a turn held to another device is held to that device too', () => {
  const threads = new Map<string, JobThreadView>()
  beforeEach(() => {
    threads.clear()
    f.host.jobThread = (threadId) => threads.get(threadId)
  })

  /** A turn from the phone at Ask (or, with none, this computer's window) has the bot start thread `threadId`. */
  async function handOff(threadId: string, id: string, limit?: PermissionMode) {
    const { activation, turn } = await chatTurn('Fix the login page in Web.', id, limit)
    f.bots.openJob(botId, activation.id, { threadId, title: 'Fix the login page', project: 'Web', sent: 'Fix the login redirect in Web.' })
    threads.set(threadId, { status: 'running', title: 'Fix the login page' })
    await finish(f, turn.payload, 'completed', { text: 'Started a thread for it.' })
  }
  const keyed = (prefix: string) => f.store.listActivations(botId).filter((row) => row.idempotencyKey.startsWith(prefix))

  it('the thread messaging the bot, and its end, each start a turn held to the device', async () => {
    await handOff('t1', 'p1', 'ask')
    await f.bots.threadMessage(botId, 't1', { message: 'Which branch?', title: 'Fix the login page', requestKey: 'k1', maxWaiting: 3 })
    const [message] = keyed('threadmsg:')
    expect(f.bots.ownerTurn(message!.id)).toEqual({ limit: 'ask' })
    await finish(f, (await start(f, message!.id)).payload, 'completed', { text: 'Main.' })

    threads.set('t1', { status: 'done', title: 'Fix the login page', result: 'Fixed.' })
    f.bots.threadRunEnded('t1')
    await flush()
    const [notice] = keyed('job:')
    expect(f.bots.ownerTurn(notice!.id)).toEqual({ limit: 'ask' })
    // Once the device no longer reaches the bot, the notice turn only reads the owner's threads.
    now.set(PHONE, null)
    expect(f.bots.ownerTurn(notice!.id)).toBeUndefined()
  })

  it('from this computer\'s window, the same are held to no device', async () => {
    await handOff('t2', 'd1')
    await f.bots.threadMessage(botId, 't2', { message: 'Which branch?', title: 'Fix the login page', requestKey: 'k1', maxWaiting: 3 })
    expect(f.bots.ownerTurn(keyed('threadmsg:')[0]!.id)).toEqual({})
    await finish(f, (await start(f, keyed('threadmsg:')[0]!.id)).payload, 'completed', { text: 'Main.' })
    threads.set('t2', { status: 'done', title: 'Fix the login page', result: 'Fixed.' })
    f.bots.threadRunEnded('t2')
    await flush()
    expect(f.bots.ownerTurn(keyed('job:')[0]!.id)).toEqual({})
  })

  it('waiting notices held to different devices never run in one turn; those held to the same one still do, and none is dropped', async () => {
    await handOff('tP', 'p1', 'ask')
    await handOff('tL', 'd1')
    const busy = await chatTurn('Meanwhile, sort my threads.', 'd2')
    const say = (threadId: string, requestKey: string) => f.bots.threadMessage(botId, threadId, { message: `Which branch? (${requestKey})`, title: 'Fix the login page', requestKey, maxWaiting: 3 })
    await say('tL', 'k1')
    await say('tP', 'k2')
    await say('tP', 'k3')
    const fromL = f.store.activationByKey('threadmsg:tL:k1')!
    const [fromP, alsoP] = [f.store.activationByKey('threadmsg:tP:k2')!, f.store.activationByKey('threadmsg:tP:k3')!]
    await finish(f, busy.turn.payload, 'completed', { text: 'Sorted.' })
    await flush()
    // This computer's thread's message starts first, on its own: the phone's wait for a turn held to the phone.
    const local = await start(f, fromL.id)
    expect(f.store.dispatch(fromL.id, 1)!.prompt.merged ?? []).toEqual([])
    expect(f.store.dispatch(fromL.id, 1)!.prompt.text).not.toContain('(k2)')
    expect(f.bots.ownerTurn(fromL.id)).toEqual({})
    await finish(f, local.payload, 'completed', { text: 'Main.' })
    await flush()
    expect(f.store.activation(fromP.id)!.status).not.toBe('merged')
    const phone = await start(f, fromP.id)
    expect(f.store.dispatch(fromP.id, 1)!.prompt.merged).toEqual([alsoP.id])
    expect(f.store.dispatch(fromP.id, 1)!.prompt.text).toContain('(k3)')
    expect(f.bots.ownerTurn(fromP.id)).toEqual({ limit: 'ask' })
    await finish(f, phone.payload, 'completed', { text: 'Main, both.' })
  })

  it('the owner\'s own message on this computer takes in only waiting notices held to no device', async () => {
    await handOff('tP', 'p1', 'ask')
    await handOff('tL', 'd1')
    // The phone's turn holds the lane, so this computer's message below starts a turn of its own.
    const busy = await chatTurn('Meanwhile, sort my threads.', 'p2', 'ask')
    await f.bots.threadMessage(botId, 'tP', { message: 'Which branch? (phone)', title: 'Fix the login page', requestKey: 'k1', maxWaiting: 3 })
    await f.bots.threadMessage(botId, 'tL', { message: 'Which branch? (here)', title: 'Fix the login page', requestKey: 'k2', maxWaiting: 3 })
    await f.bots.service.chatSend({ botId, text: 'And then the mail.', clientRequestId: 'd3' })
    const owners = f.store.activationByKey('chat:d3')!
    await finish(f, busy.turn.payload, 'completed', { text: 'Sorted.' })
    await flush()
    await start(f, owners.id)
    expect(f.store.dispatch(owners.id, 1)!.prompt.merged).toEqual([f.store.activationByKey('threadmsg:tL:k2')!.id])
    // The phone's notice runs as a turn of its own on the notices' side, and took nothing held to no device in.
    const phoneNotice = f.store.activationByKey('threadmsg:tP:k1')!.id
    expect(f.store.activation(phoneNotice)!.status).toBe('running')
    expect(f.store.dispatch(phoneNotice, 1)!.prompt.merged ?? []).toEqual([])
  })

  it('a job held to the narrowest device that took part: a phone\'s turn joining a job this computer opened holds its notices to the phone', async () => {
    await handOff('t1', 'd1')
    const { activation, turn } = await chatTurn('From my phone: also fix the logout page there.', 'p1', 'ask')
    f.bots.openJob(botId, activation.id, { threadId: 't1', title: 'Fix the login page', project: 'Web', sent: 'Also fix the logout page.' })
    await finish(f, turn.payload, 'completed', { text: 'Told the thread.' })
    expect(f.store.openJobsOn('t1')).toHaveLength(1)
    // This computer's turn joining again never widens it.
    await handOff('t1', 'd2')
    threads.set('t1', { status: 'done', title: 'Fix the login page', result: 'Fixed both.' })
    f.bots.threadRunEnded('t1')
    await flush()
    expect(f.bots.ownerTurn(keyed('job:')[0]!.id)).toEqual({ limit: 'ask' })
  })

  it('a follow-up job is held to the device of the job it follows', async () => {
    await handOff('t1', 'p1', 'ask')
    threads.set('t1', { status: 'done', title: 'Fix the login page', result: 'Ready to open the PR. Say go.' })
    f.bots.threadRunEnded('t1')
    await flush()
    const [first] = keyed('job:')
    await finish(f, (await start(f, first!.id)).payload, 'completed', { text: 'It is ready.' })
    // The owner says go in the thread: it works again, with no job of the bot's open there.
    const home = f.store.registry(botId)!.homeThreadId!
    threads.set('t1', { status: 'running', title: 'Fix the login page' })
    f.bots.launchedThreadChanged(home, 't1')
    const [followUp] = f.store.openJobsOn('t1')
    expect(followUp).toMatchObject({ activationId: '' })
    await f.bots.threadMessage(botId, 't1', { message: 'Which base branch?', title: 'Fix the login page', requestKey: 'k1', maxWaiting: 3 })
    expect(f.bots.ownerTurn(keyed('threadmsg:')[0]!.id)).toEqual({ limit: 'ask' })
    await finish(f, (await start(f, keyed('threadmsg:')[0]!.id)).payload, 'completed', { text: 'Main.' })
    threads.set('t1', { status: 'done', title: 'Fix the login page', result: 'Opened PR #12.' })
    f.bots.threadRunEnded('t1')
    await flush()
    const notice = keyed('job:').find((row) => row.idempotencyKey.startsWith(`job:${followUp!.id}:`))!
    expect(f.bots.ownerTurn(notice.id)).toEqual({ limit: 'ask' })
  })

  it('a device losing the bot withdraws its waiting message, but not the thread\'s message held to it', async () => {
    await handOff('t1', 'p1', 'ask')
    await chatTurn('Meanwhile, sort my threads.', 'p2', 'ask')
    // At another limit, so it starts a turn of its own rather than joining the running one.
    await f.bots.service.chatSend({ botId, text: 'And then the mail.', clientRequestId: 'p3', from: { limit: 'accept_edits', node: PHONE } })
    const owners = f.store.activationByKey('chat:p3')!
    // The thread's message waits its settle on the notices' side.
    f.host.noticeSettleMs = 60_000
    await f.bots.threadMessage(botId, 't1', { message: 'Which branch?', title: 'Fix the login page', requestKey: 'k1', maxWaiting: 3 })
    const [message] = keyed('threadmsg:')
    expect(f.store.laneActivations(botId, 'chat', ['queued']).map((row) => row.id).sort()).toEqual([owners.id, message!.id].sort())
    expect(message!.trigger).toMatchObject({ owner: { node: PHONE } })
    expect(await f.bots.service.withdrawQueued((_botId, node) => node === PHONE)).toBe(1)
    expect(f.store.activation(owners.id)!.status).toBe('cancelled')
    expect(f.store.activation(message!.id)!.status).toBe('queued')
  })

  it('a question from the device\'s turn going with its default when nobody answers', async () => {
    const { activation, turn } = await chatTurn('From my phone: find me a flat.', 'p1', 'ask')
    const asked = JSON.parse((await tool('question_ask', turn.prepared, turn.payload.threadId, { question: 'Which flat?', choices: ['Flat A', 'Flat B'], ifNoAnswer: 'default', default: 'Flat A', after: 30 })).text)
    expect(asked).toMatchObject({ asked: true })
    await finish(f, turn.payload, 'completed', { text: 'I found two.' })
    const bubble = chatOf(f, botId).find((message) => message.question && message.activationId === activation.id)!
    f.clock.now = Date.parse(bubble.at) + 31 * MIN
    await f.bots.deliverDueReminders()
    await flush()
    const defaulted = f.store.activationByKey(`question:${bubble.question!.questionId}:default`)!
    expect(f.bots.ownerTurn(defaulted.id)).toEqual({ limit: 'ask' })
  })
})

describe('a saved device that can\'t be read only reads the owner\'s threads, never acts as this computer\'s own', () => {
  const unreadable = [['not JSON', '{limit'], ['empty', '{}'], ['an unknown limit', '{"limit":"root","node":"n_phone"}'], ['an empty limit', '{"limit":""}'], ['not an object', '"ask"']] as const

  it.each(unreadable)('a reminder\'s device: %s', async (_name, saved) => {
    const { activation, turn } = await chatTurn('Sort my threads in a minute.', 'd1')
    const { reminderId } = f.bots.tools.reminders.add(botId, activation.id, { dueAt: new Date(f.clock.now + MIN).toISOString(), text: 'Sorting now.', work: { title: 'Sort', brief: 'Sort the threads.' } })
    await finish(f, turn.payload, 'completed', { text: 'In a minute.' })
    f.store.run('UPDATE bot_reminders SET device_json = ? WHERE id = ?', saved, reminderId)
    f.clock.now += 2 * MIN
    await f.bots.deliverDueReminders()
    expect(f.bots.ownerTurn(f.store.activationByKey(`reminder:${reminderId}`)!.id)).toBeUndefined()
  })

  it.each([...unreadable.map(([name, saved]) => [name, JSON.parse(saved.startsWith('{l') ? '"x"' : saved)] as const), ['read-only', { limit: 'full', readOnly: true }]])('a schedule\'s device in the saved jobs: %s', async (_name, device) => {
    now.set(PHONE, 'full')
    const methods = remoteBotMethods({ bots: () => f.bots.service, deviceLimit: () => 'full' })
    await call(methods, 'bots.schedules.add', { botId, when: { kind: 'interval', minutes: 60 }, prompt: 'Tidy my threads.' }, phone)
    const config = (f.scheduler as unknown as { store: { config: MousseConfigStore } }).store.config
    config.updateScheduledSection({ jobs: f.scheduler.listJobs().map((row) => {
      const definition = jobToDefinition(row)
      if (definition.bot) (definition.bot as { device?: unknown }).device = device
      return definition
    }) })
    expect(f.bots.ownerTurn(await nextRun())).toBeUndefined()
  })

  it('a turn\'s saved device', async () => {
    const { activation, turn } = await chatTurn('From my phone: sort my threads.', 'p1', 'ask')
    f.store.run("UPDATE bot_activations SET trigger_json = json_set(trigger_json, '$.owner', json('{}')) WHERE id = ?", activation.id)
    expect(f.bots.ownerTurn(activation.id)).toBeUndefined()
    // What it sets up from then on only reads too, on this build and on an older one.
    const { reminderId } = f.bots.tools.reminders.add(botId, activation.id, { dueAt: new Date(f.clock.now + MIN).toISOString(), text: 'Again.', work: { title: 'Sort', brief: 'Sort again.' } })
    expect(f.store.reminder(reminderId)!.device).toEqual({ limit: 'ask', readOnly: true })
    await finish(f, turn.payload, 'completed', { text: 'In a minute.' })
    f.clock.now += 2 * MIN
    await f.bots.deliverDueReminders()
    expect(f.bots.ownerTurn(f.store.activationByKey(`reminder:${reminderId}`)!.id)).toBeUndefined()
  })
})

describe('an older build that saves the jobs', () => {
  it('drops a schedule\'s device; this build puts it back', async () => {
    now.set(PHONE, 'ask')
    const methods = remoteBotMethods({ bots: () => f.bots.service, deviceLimit: () => 'accept_edits' })
    await call(methods, 'bots.schedules.add', { botId, when: { kind: 'interval', minutes: 60 }, prompt: 'Tidy my threads.' }, phone)
    const config = (f.scheduler as unknown as { store: { config: MousseConfigStore } }).store.config
    config.updateScheduledSection({ jobs: f.scheduler.listJobs().map((row) => {
      const definition = jobToDefinition(row)
      if (definition.bot) delete definition.bot.device
      return definition
    }) })
    expect(f.scheduler.listJobs()[0]!.bot!.device).toBeUndefined()
    expect(new ScheduledJobStore(config).restoreDroppedFields()).toHaveLength(1)
    expect(f.scheduler.listJobs()[0]!.bot!.device).toEqual({ limit: 'accept_edits', node: PHONE })
    expect(f.bots.ownerTurn(await nextRun())).toEqual({ limit: 'ask' })
  })

  it('drops the device of a job a bot made for another device; this build puts it back', () => {
    const config = (f.scheduler as unknown as { store: { config: MousseConfigStore } }).store.config
    const jobs = new ScheduledJobStore(config)
    const heldTo = { botId, node: PHONE, limit: 'accept_edits' as PermissionMode }
    const job = jobs.createJob({ name: 'Tidy', prompt: 'Tidy my threads.', schedule: { kind: 'interval', minutes: 60 }, createdBy: { threadId: 'bot-chat' }, permissionCeiling: 'accept_edits', heldTo })
    config.updateScheduledSection({ jobs: jobs.listJobs().map((row) => {
      const definition = jobToDefinition(row)
      delete definition.heldTo
      return definition
    }) })
    expect(jobs.getJob(job.id)!.heldTo).toBeUndefined()
    expect(jobs.restoreDroppedFields()).toEqual([job.id])
    expect(jobs.getJob(job.id)!.heldTo).toEqual(heldTo)
  })

  it('drops only the device of such a job, keeping its other fields; this build puts the device back and keeps what that build wrote', () => {
    const config = (f.scheduler as unknown as { store: { config: MousseConfigStore } }).store.config
    const jobs = new ScheduledJobStore(config)
    const heldTo = { botId, node: PHONE, limit: 'ask' as PermissionMode }
    const job = jobs.createJob({ name: 'Tidy', prompt: 'Tidy my threads.', schedule: { kind: 'interval', minutes: 60 }, createdBy: { threadId: 'bot-chat' }, permissionCeiling: 'full', tellMe: 'every', heldTo })
    config.updateScheduledSection({ jobs: jobs.listJobs().map((row) => {
      const definition = jobToDefinition(row)
      if (row.id === job.id) { delete definition.heldTo; definition.name = 'Renamed there' }
      return definition
    }) })
    expect(jobs.getJob(job.id)).toMatchObject({ tellMe: 'every', name: 'Renamed there' })
    expect(jobs.getJob(job.id)!.heldTo).toBeUndefined()
    expect(jobs.restoreDroppedFields()).toEqual([job.id])
    expect(jobs.getJob(job.id)).toMatchObject({ heldTo, tellMe: 'every', name: 'Renamed there' })
  })
})
