import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RpcContext } from '../../src/mms/net/contracts'
import type { PermissionMode } from '../../src/shared/permissionMode'
import type { JobThreadView } from '../../src/mms/bots/jobs'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { MousseConfigStore, jobToDefinition } from '../../src/mms/config/MousseConfigStore'
import { ScheduledJobStore } from '../../src/mms/scheduled/ScheduledJobStore'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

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

/** A chat turn the owner's message started: from the phone at `limit`, or (none) from this computer's window. */
async function chatTurn(text: string, id: string, limit?: PermissionMode) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(limit ? { from: { limit, node: PHONE } } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, turn: await start(f, activation.id) }
}

describe('what a turn held to another device sets up for later is held to that device too', () => {
  it('work it hands off', async () => {
    const { activation, turn } = await chatTurn('From my phone: sort my threads.', 'p1', 'ask')
    const { workId } = await f.bots.tools.work.start(botId, activation.id, { title: 'Sort', brief: 'Sort the threads.', key: 'k1' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    expect(f.bots.ownerTurn(workId)).toEqual({ limit: 'ask' })
    now.set(PHONE, null)
    expect(f.bots.ownerTurn(workId)).toBeUndefined()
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

  it('waiting notices held to different devices never run in one turn; those held to the same one still do, and none is dropped', async () => {
    await handOff('tP', 'p1', 'ask')
    await handOff('tL', 'd1')
    const busy = await chatTurn('Meanwhile, sort my threads.', 'd2')
    const say = (threadId: string, requestKey: string) => f.bots.threadMessage(botId, threadId, { message: `Which branch? (${requestKey})`, title: 'Fix the login page', requestKey })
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
    await f.bots.threadMessage(botId, 't1', { message: 'Which base branch?', title: 'Fix the login page', requestKey: 'k1' })
    expect(f.bots.ownerTurn(keyed('threadmsg:')[0]!.id)).toEqual({ limit: 'ask' })
    await finish(f, (await start(f, keyed('threadmsg:')[0]!.id)).payload, 'completed', { text: 'Main.' })
    threads.set('t1', { status: 'done', title: 'Fix the login page', result: 'Opened PR #12.' })
    f.bots.threadRunEnded('t1')
    await flush()
    const notice = keyed('job:').find((row) => row.idempotencyKey.startsWith(`job:${followUp!.id}:`))!
    expect(f.bots.ownerTurn(notice.id)).toEqual({ limit: 'ask' })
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
})

describe('an older build that saves the jobs', () => {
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
