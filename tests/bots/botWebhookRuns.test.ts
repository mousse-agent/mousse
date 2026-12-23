/**
 * Work a webhook request started never takes the owner's actions (`WEBHOOK_ROOTED_REFUSED`), a bot's too: each way such a
 * run starts, through the production tool registry over a real engine and a real `bots.db`. Every way is also taken from
 * the same schedule's own run, which takes them.
 *
 * What starts a run on such a chain: the request itself, more of the same turn, a subagent, a thread the turn sets to
 * work, a thread that one messages, its news, its wait for a person and its message (from another computer too), a message
 * to another bot (at once, after the owner's Continue, from another
 * computer), and a wake, a question's default and Resume's retry of those. A held call's result is in
 * botReadOutside.test.ts, how a thread's run remembers the bot's run that sent it in tests/run/botThreadsDaemon.test.ts, a
 * message to a working thread in tests/run/botThreadTools.test.ts, a thread's message to a bot of another computer in
 * botMessagesElsewhere.test.ts, a thread's own webhook in tests/run/webhookRootedTools.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { JobThreadView } from '../../src/mms/bots/jobs'
import type { AppearanceToolHost } from '../../src/mms/run/mcp/appTools'
import { WEBHOOK_ROOTED_REFUSED } from '../../src/mms/run/mcp/appTools/authority'
import { chainIdOf } from '../../src/mms/run/AgentChains'
import type { AgentActor } from '../../src/mms/run/types'
import { qualifyId } from '../../src/shared/threadRef'
import { getDefaultSettings, type MousseSettings } from '../../src/shared/settings'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from '../run/appToolsFixture'
import { atExchangeLimit, botFixture, createBot, finish, flush, start, startSubagent, subagentRuns, type BotFixture } from './botFixture'

const LAPTOP = 'nod_00000000000000000000000009'
const DEFAULT_A = { spec: { question: 'Which?', choices: [{ label: 'A' }, { label: 'B' }], other: true }, follow: { kind: 'default' as const, default: 'A', afterMs: 1_800_000 } }

type Turn = Awaited<ReturnType<typeof start>>
interface Ran { threadId: string; runId: string; bot?: Turn['prepared']['authority'] }

let f: BotFixture
let pip: string
let rex: string
const threads = new Map<string, JobThreadView>()

beforeEach(async () => {
  f = botFixture()
  threads.clear()
  f.host.jobThread = (threadId) => threads.get(threadId)
  await f.bots.reconcileOnStartup()
  pip = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
  rex = (await createBot(f, { name: 'Rex', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const ran = (turn: Turn): Ran => ({ threadId: turn.payload.threadId, runId: turn.payload.runId, bot: turn.prepared.authority })

function registryFor({ threadId, runId, bot }: Ran) {
  let appearance: MousseSettings['appearance'] = getDefaultSettings().appearance
  const look: AppearanceToolHost = {
    get: () => appearance,
    set: (patch) => (appearance = { ...appearance, ...patch } as MousseSettings['appearance']),
    importWallpaper: () => ({ ok: false, error: 'not here' }) as never,
    restorePoint: { get: () => undefined, set: () => undefined }
  }
  const { host } = fakeAppToolHost({ appearance: () => look, permissionModeFor: () => 'full', botRole: (id) => (bot && id === threadId ? 'activation' : undefined) })
  const { registry, turns, request } = appToolRegistry(f.runs, host, { bots: () => ({ host: f.bots.tools }) })
  turns.register(appTurn({ threadId, runId, ...(bot ? { bot } : {}) }))
  return {
    usable: () => registry.usableNow(turns.get(runId)!),
    call: async (name: string, args: Record<string, unknown>) => {
      const outcome = await registry.call(name, args, request({ threadId, runId }))
      return refusalOf(outcome)?.code ?? (outcome.isError ? outcome.text : 'done')
    }
  }
}
const setsTheme = (run: Ran) => registryFor(run).call('theme_set', { theme: 'dark' })

/** A run of Pip's schedule: one its time started, or one a request to its URL did. */
async function scheduled(by: 'a webhook' | 'its time'): Promise<Turn> {
  const { scheduleId } = f.bots.addSchedule(pip, { when: { kind: 'interval', minutes: 60 }, prompt: 'Look into it.' }, 'owner')
  const begun = f.bots.runScheduledOccurrence({ botId: pip, scheduleId, prompt: 'Look into it.', ownerBegan: true, occurrenceAt: f.store.now(), ...(by === 'a webhook' ? { occurrenceKey: 'webhook:delivery-1' } : {}) })
  if (begun.kind !== 'started') throw new Error(begun.kind)
  await flush()
  return start(f, begun.activationId)
}

/** A run of thread `threadId`: `actor`'s message, or the owner's own. */
async function threadRun(threadId: string, id: string, actor?: AgentActor): Promise<Ran> {
  const sent = await f.runs.dispatch({ kind: 'send', threadId, clientRequestId: id, source: actor ? 'mcp' : 'gui', ...(actor ? { actor } : {}) })
  if (sent.status !== 'accepted') throw new Error(sent.reason)
  f.runs.markStarting(sent.runId)
  f.runs.markRunning(sent.runId)
  return { threadId, runId: sent.runId }
}
/** `turn` sets thread `job` to work, as thread_create does (`botSenderHops`: in no chain of the bot's), and the thread's run starts. */
async function setsToWork(turn: Turn): Promise<Ran> {
  const { threadId, runId, activationId } = turn.payload
  const thread = await threadRun('job', 'create-1', { kind: 'agent', threadId, runId, toolCallId: 'mcp:create-1', hops: 1 })
  f.bots.openJob(pip, activationId, { threadId: 'job', title: 'Fix it', sent: 'Fix it.' })
  threads.set('job', { status: 'running', title: 'Fix it' })
  await finish(f, turn.payload, 'completed', { text: 'Started a thread.' })
  return thread
}
/** The chat turn of `botId` that started with a key of this kind. */
async function chatTurn(botId: string, key: string): Promise<Turn> {
  await flush()
  const row = f.store.laneActivations(botId, 'chat', ['running'])[0]
  expect(row?.idempotencyKey).toMatch(new RegExp(`^${key}`))
  return start(f, row!.id)
}
/** Thread `job` moves to `seen`, and the turn its news starts. */
async function news(seen: JobThreadView): Promise<Turn> {
  threads.set('job', { title: 'Fix it', ...seen })
  f.bots.checkJobs('job')
  return chatTurn(pip, 'job:')
}
const ended = (run: Ran): JobThreadView => {
  f.runs.markTerminal(run.runId, 'completed')
  return { status: 'done', result: 'Fixed.', runId: run.runId }
}
const tellsRex = async (turn: Turn): Promise<Turn> => {
  await f.bots.tools.bots!.send(pip, turn.payload.activationId, { to: 'Rex', message: 'Look into it.' })
  return chatTurn(rex, 'botmsg:')
}
const wakes = async (turn: Turn): Promise<Turn> => {
  await f.bots.tools.wakes!.add(rex, turn.payload.activationId, { brief: 'Look again.', dueAt: new Date(f.clock.now + 20 * 60_000).toISOString() })
  await finish(f, turn.payload, 'completed', { text: 'Later.' })
  f.clock.now += 20 * 60_000
  await f.bots.deliverDueReminders()
  return chatTurn(rex, 'wake:')
}

/** Each way, and what `theme_set` answers when the schedule's time started it all (a subagent never holds it). */
const WAYS: Array<[way: string, take: (turn: Turn) => Promise<Ran>, otherwise?: string]> = [
  ['the run itself', async (turn) => ran(turn)],
  ['the same run, going on after its question', async (turn) => {
    const { activationId } = turn.payload
    const { questionIds = [] } = f.bots.tools.questions!.ask(pip, activationId, [DEFAULT_A])
    await finish(f, turn.payload, 'completed', { text: 'I asked.' })
    await f.bots.skipQuestion(pip, questionIds[0]!)
    await flush()
    return ran(await start(f, activationId, 2))
  }],
  ['a subagent of it', async (turn) => {
    await turn.prepared.authority.subagents!.start({ title: 'Notes', brief: 'Summarise.' })
    return ran(await startSubagent(f, subagentRuns(f, turn.payload.activationId)[0]!))
  }, 'unavailable'],
  ['a thread it set to work', setsToWork],
  ['a thread that thread\'s agent messaged', async (turn) => {
    const { threadId, runId } = await setsToWork(turn)
    return threadRun('other', 'send-1', { kind: 'agent', threadId, runId, toolCallId: 'mcp:send-1', hops: 2, chain: chainIdOf(f.runs.store, runId) })
  }],
  ['that thread\'s news', async (turn) => ran(await news(ended(await setsToWork(turn))))],
  ['that thread\'s wait for a person', async (turn) => { await setsToWork(turn); return ran(await news({ status: 'needs_input' })) }],
  ['that thread\'s message', async (turn) => {
    await setsToWork(turn)
    await f.bots.tools.jobs!.message!(pip, 'job', { message: 'Which branch?', title: 'Fix it', requestKey: 'r1' })
    return ran(await chatTurn(pip, 'threadmsg:'))
  }],
  ['the message of a thread it set to work on another computer', async (turn) => {
    const threadId = qualifyId(LAPTOP, 'job')
    f.bots.openJob(pip, turn.payload.activationId, { threadId, title: 'Fix it', sent: 'Fix it.' })
    // That computer knows only what the bot's message told it (`RoutedAgentMark.webhookRooted`).
    const said = f.bots.tools.webhookRun!(turn.payload.runId) ? { webhookRooted: true as const } : {}
    await finish(f, turn.payload, 'completed', { text: 'Started a thread.' })
    await f.bots.threadMessage(pip, threadId, { message: 'Which branch?', title: 'Fix it', requestKey: 'r1', ...said, device: { limit: 'full', node: LAPTOP } })
    return ran(await chatTurn(pip, 'threadmsg:'))
  }],
  ['another bot it messaged', async (turn) => ran(await tellsRex(turn))],
  ['that bot\'s answer, held until the owner lets it go', async (turn) => {
    const told = await tellsRex(turn)
    await finish(f, turn.payload, 'completed', { text: 'Told Rex.' })
    atExchangeLimit(f, told.payload.activationId)
    const { held } = await f.bots.tools.bots!.send(rex, told.payload.activationId, { to: 'Pip', message: 'It broke at 9.' })
    f.clock.now += 1_000
    expect(await f.bots.service.answerChainHold(rex, held!.holdId, 'continue')).toMatchObject({ sent: 1 })
    return ran(await chatTurn(pip, 'botmsg:'))
  }],
  ['that bot\'s wake', async (turn) => ran(await wakes(await tellsRex(turn)))],
  ['that bot\'s question\'s default, retried after a usage limit', async (turn) => {
    const told = await tellsRex(turn)
    const { questionIds = [] } = f.bots.tools.questions!.ask(rex, told.payload.activationId, [DEFAULT_A])
    await finish(f, told.payload, 'completed', { text: 'I asked.' })
    await f.bots.skipQuestion(rex, questionIds[0]!)
    const limited = await chatTurn(rex, 'question:')
    await finish(f, limited.payload, 'failed', { outcome: { error: 'provider_usage_limit', usageLimitUntil: new Date(f.clock.now + 3_600_000).toISOString() } })
    f.limited.clear()
    await f.bots.service.resume(rex)
    return ran(await chatTurn(rex, 'resume:question:'))
  }]
]

describe('a bot\'s run and the owner\'s actions', () => {
  it.each(WAYS)('%s: refused when a webhook request started it all', async (_way, take) => {
    expect(await setsTheme(await take(await scheduled('a webhook')))).toBe('started_by_webhook')
  })

  it.each(WAYS)('%s: taken when the schedule\'s time started it all', async (_way, take, otherwise = 'done') => {
    expect(await setsTheme(await take(await scheduled('its time')))).toBe(otherwise)
  })

  it('a webhook\'s run lists none of them, and is told why with no card for the owner', async () => {
    const webhook = registryFor(ran(await scheduled('a webhook')))
    expect(webhook.usable().filter((name) => WEBHOOK_ROOTED_REFUSED.has(name))).toEqual([])
    // One of the bot's own, one it asks for first, one it does not hold.
    expect(await webhook.call('bot_schedule_add', { every: { minutes: 60 }, prompt: 'Look again.' })).toBe('started_by_webhook')
    expect(await webhook.call('settings_set', { changes: { 'pill.toastSeconds': 5 } })).toBe('started_by_webhook')
    expect(await webhook.call('browser_open', { url: 'https://example.com' })).toBe('started_by_webhook')
    expect(f.store.openAsks(pip)).toEqual([])
    expect(registryFor(ran(await scheduled('its time'))).usable()).toEqual(expect.arrayContaining(['theme_set', 'bot_schedule_add']))
  })

  it.each([['webhook', 'started_by_webhook'], ['bot', 'done']] as const)('a message of another computer\'s bot, sent on a %s\'s chain: %s', async (origin, outcome) => {
    await f.bots.receiveBotMessage({ botId: rex, from: { node: LAPTOP, botId: 'far', name: 'Far', chain: 1 }, message: 'Look into it.', messageId: 'm1', device: { limit: 'full', node: LAPTOP }, origin })
    expect(await setsTheme(ran(await chatTurn(rex, 'botmsg:')))).toBe(outcome)
  })

  it('the owner\'s own message to a thread a webhook\'s run set to work starts afresh', async () => {
    const first = await setsToWork(await scheduled('a webhook'))
    f.runs.markTerminal(first.runId, 'completed')
    const owners = await threadRun('job', 'gui-1')
    expect(await setsTheme(owners)).toBe('done')
    expect(await setsTheme(ran(await news(ended(owners))))).toBe('done')
  })

  it('an agent\'s message whose start can\'t be read here holds that thread, not the bot it reports to', async () => {
    const first = await setsToWork(await scheduled('its time'))
    f.runs.markTerminal(first.runId, 'completed')
    const theirs = await threadRun('job', 'far-1', { kind: 'agent', threadId: 'far', runId: 'far-run', toolCallId: 'mcp:far-1', hops: 1, remote: { node: LAPTOP } } as unknown as AgentActor)
    expect(await setsTheme(theirs)).toBe('started_by_webhook')
    expect(await setsTheme(ran(await news(ended(theirs))))).toBe('done')
  })

  it('an agent\'s message whose computer says a webhook started it holds that thread and the bot it reports to', async () => {
    const first = await setsToWork(await scheduled('its time'))
    f.runs.markTerminal(first.runId, 'completed')
    const theirs = await threadRun('job', 'far-1', { kind: 'agent', threadId: 'far', runId: 'far-run', toolCallId: 'mcp:far-1', hops: 1, remote: { node: LAPTOP, webhookRooted: true } } as unknown as AgentActor)
    expect(await setsTheme(theirs)).toBe('started_by_webhook')
    expect(await setsTheme(ran(await news(ended(theirs))))).toBe('started_by_webhook')
  })
})
