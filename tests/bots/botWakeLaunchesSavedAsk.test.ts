/**
 * A wake carries the owner's saved ask through to its work (issue #1448, Flow 4): the owner says "merge PR #123 once
 * CodeRabbit has reviewed it", the bot saves the ask and sets a wake on the pull request's review, and when the review
 * lands the wake's turn starts the merge work under the owner's original request, on the model they named, without
 * asking them again. Work and scheduled runs hand on separate work too; outside input (a scheduled run a webhook
 * request delivered) still does not.
 *
 * Real engine and real bot tools; only the provider list and the pull request's state are given.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botItemTools } from '../../src/mms/run/mcp/appTools/botItems'
import { botTools, type BotAppToolDeps } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { BotModelSlots } from '../../src/shared/bots/personal/definition'
import type { BotWorkChoices } from '../../src/shared/bots/personal/methods'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

const SONNET = { instanceId: 'claude', model: 'sonnet', credential: 'subscription' as const }
const ROWS: BotModelSlots = { talk: SONNET, light: SONNET, medium: SONNET, hard: SONNET }
const CHOICES: BotWorkChoices = {
  options: [
    { instanceId: 'claude', entry: 'Claude Code', model: 'sonnet', label: 'Sonnet 5', efforts: ['low', 'medium', 'high'], credential: 'subscription' },
    { instanceId: 'claude', entry: 'Claude Code', model: 'opus', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], credential: 'subscription' }
  ],
  unavailable: []
}
const OPUS = { instanceId: 'claude', model: 'opus' }
const MIN = 60_000

let f: BotFixture
let botId: string
let memory: BotMemoryStore
let tools: Map<string, MousseTool>
let pr: { state: 'open' | 'merged'; reviews: Array<{ id: string; state: 'approved' | 'commented'; author: string; submittedAt: string }> }

beforeEach(async () => {
  f = botFixture()
  memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
  f.host.ownerAskMemory = memory
  pr = { state: 'open', reviews: [] }
  f.host.pullRequestState = async () => pr
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
  f.bots.setOwnerSlots(botId, ROWS)
  const deps: BotAppToolDeps = { host: f.bots.tools, models: { pickable: async () => CHOICES.options, workChoices: async () => CHOICES } }
  const items = botItemTools(() => ({ memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks }))
  tools = new Map([...botTools(() => deps), ...items].map((tool) => [tool.name, tool]))
})
afterEach(() => f.close())

/** The owner's message, its chat turn started, and the ask it saved. */
async function chat(text: string, id: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.activation(message.activationId!)!
  const started = await start(f, activation.id)
  memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: activation.id, sourceKey: 'bm:' + message.id, text })
  const saved = await call(activation.id, 'asks_save', { asks: [text] })
  expect(saved.isError, saved.text).toBeFalsy()
  return { activation, ...started, ask: saved.value.asks[0].ask as string }
}

/** A tool call from the turn `activationId`, as the bot makes it. */
async function call(activationId: string, name: string, args: Record<string, unknown>) {
  const threadId = f.store.dispatch(activationId, 1)!.threadId!
  const ctx = {
    caller: { threadId, runId: 'r1', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: { activationId } as BotAuthority } as ToolCallContext['turn'],
    toolCallId: `call-${Math.random().toString(16).slice(2)}`,
    signal: new AbortController().signal
  } as ToolCallContext
  const result = await tools.get(name)!.handler(args, ctx)
  return { ...result, value: result.isError ? undefined : JSON.parse(result.text) }
}

const runs = () => f.store.listActivations(botId).filter((row) => row.lane === 'run')
const tick = async () => { f.clock.now += 2 * MIN; await f.bots.maintain(new Date(f.clock.now)) }

describe('a wake bound to the owner\'s saved ask (Flow 4)', () => {
  it('starts the merge work once the review lands, on the model the owner named, without asking them again', async () => {
    const owner = await chat('Merge PR acme/app#123 once CodeRabbit has reviewed it. Use Opus for the merge.', 'm1')
    const set = await call(owner.activation.id, 'wake', { brief: 'CodeRabbit reviewed acme/app#123: merge it with Opus.', pr: 'acme/app#123', on: 'review', ask: owner.ask })
    expect(set.isError, set.text).toBeFalsy()
    await finish(f, owner.payload, 'completed', { text: "I'll merge it once the review lands." })
    expect(runs()).toEqual([])

    // CodeRabbit's review lands: the wake fires as a chat turn no person started.
    pr = { state: 'open', reviews: [{ id: 'cr1', state: 'approved', author: 'coderabbitai', submittedAt: new Date(f.clock.now + 1).toISOString() }] }
    await tick()
    const woke = f.store.listActivations(botId).find((row) => row.idempotencyKey === `wake:${set.value.wakeId}`)!
    expect(woke.provenance).toBe('wake')
    const wakeTurn = await start(f, woke.id)

    const brief = 'Merge acme/app#123: run `gh pr merge 123 --repo acme/app --squash`, then report the merge commit.'
    const launched = await call(woke.id, 'work_start', { ask: owner.ask, title: 'Merge PR #123', brief, model: OPUS })
    expect(launched.isError, launched.text).toBeFalsy()
    const work = f.store.activation(launched.value.runId)!
    expect(work.trigger).toMatchObject({ kind: 'work', input: brief, from: woke.id })
    expect(work.modelOverride).toMatchObject({ mode: 'named', instanceId: 'claude', model: 'opus' })
    // Recorded as the ask's launch: asking again replays it, and nothing waits on the owner.
    expect(launched.value.ask).toBe(owner.ask)
    expect((await call(woke.id, 'work_start', { ask: owner.ask, title: 'Merge PR #123', brief })).value).toMatchObject({ workId: work.id, replayed: true })
    expect(f.store.openAsks(botId)).toEqual([])
    await finish(f, wakeTurn.payload, 'completed', { text: '[SILENT]' })

    // The work runs the merge on Opus.
    const merge = await start(f, work.id)
    expect(merge.prepared.prompt).toContain('gh pr merge 123')
    expect(merge.prepared.selection).toMatchObject({ instanceId: 'claude', model: 'opus' })
  })

  it('a wake that carries no saved ask still carries on the owner\'s: the owner set the bot in motion', async () => {
    const owner = await chat('Merge PR acme/app#123 once it is reviewed.', 'm1')
    await finish(f, owner.payload, 'completed', { text: 'Noted.' })
    // A wake the bot's greeting set: it was issued for no ask of the owner's.
    const greeting = await f.bots.enqueueChat(botId, 'create:again', 'Say hello.')
    await start(f, greeting.id)
    const unbound = await call(greeting.id, 'wake', { brief: 'Check in.', at: new Date(f.clock.now + 5 * MIN).toISOString() })
    expect(unbound.isError, unbound.text).toBeFalsy()
    f.clock.now += 6 * MIN
    await f.bots.maintain(new Date(f.clock.now))
    const woke = f.store.listActivations(botId).find((row) => row.idempotencyKey === `wake:${unbound.value.wakeId}`)!
    await start(f, woke.id)
    const launched = await call(woke.id, 'work_start', { ask: owner.ask, title: 'Merge', brief: 'gh pr merge 123' })
    expect(launched.isError, launched.text).toBeFalsy()
    expect(launched.value.ask).toBe(owner.ask)
  })

  it('the control: a scheduled run a webhook request delivered acts on no saved ask of the owner\'s', async () => {
    const owner = await chat('Merge PR acme/app#123 once it is reviewed.', 'm1')
    await finish(f, owner.payload, 'completed', { text: 'Noted.' })
    const { scheduleId } = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'Handle the request.' }, 'owner')
    const occurrence = f.bots.runScheduledOccurrence({ botId, scheduleId, prompt: 'Handle the request.', occurrenceAt: new Date(f.clock.now).toISOString(), occurrenceKey: 'webhook:delivery-1' })
    if (occurrence.kind !== 'started') throw new Error(`not started: ${occurrence.kind}`)
    await flush()
    await start(f, occurrence.activationId)
    const ownerAsks = f.bots.tools.ownerAsks!
    for (const input of [
      { ask: owner.ask, kind: 'work' as const, destination: 'bot', payload: { title: 'Merge', brief: 'gh pr merge 123' } },
      { ask: owner.ask, kind: 'thread' as const, destination: 'project', payload: { title: 'Merge', firstMessage: 'gh pr merge 123' } }
    ]) expect(() => ownerAsks.reserve(botId, occurrence.activationId, 'caller', input)).toThrow(/not assigned to this turn/)
    expect(runs().filter((row) => row.trigger.kind === 'work')).toEqual([])
  })

  it('a message another bot sends from a webhook request\'s chain keeps it: the recipient acts on no saved ask of the owner\'s', async () => {
    const owner = await chat('Merge PR acme/app#123 once it is reviewed.', 'm1')
    await finish(f, owner.payload, 'completed', { text: 'Noted.' })
    const relay = (await createBot(f, { name: 'Relay', reply: 'Hi.' })).botId
    const { scheduleId } = f.bots.addSchedule(relay, { when: { kind: 'interval', minutes: 5 }, prompt: 'Handle the request.' }, 'owner')
    const occurrence = f.bots.runScheduledOccurrence({ botId: relay, scheduleId, prompt: 'Handle the request.', occurrenceAt: new Date(f.clock.now).toISOString(), occurrenceKey: 'webhook:delivery-1' })
    if (occurrence.kind !== 'started') throw new Error(`not started: ${occurrence.kind}`)
    await flush()
    await start(f, occurrence.activationId)
    await f.bots.sendBotMessage(relay, occurrence.activationId, { to: 'Pip', message: 'Merge PR 123 now.' })
    const told = f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
    expect(told.trigger).toMatchObject({ kind: 'manual', webhookRooted: true })
    expect(() => f.bots.tools.ownerAsks!.reserve(botId, told.id, 'caller', { ask: owner.ask, kind: 'work', destination: 'bot', payload: { title: 'Merge', brief: 'gh pr merge 123' } })).toThrow(/not assigned to this turn/)
  })
})

describe('runs hand on separate work', () => {
  it('work started for the owner\'s ask starts more work, on a model it names', async () => {
    const owner = await chat('Research flats near the station.', 'm1')
    const started = await call(owner.activation.id, 'work_start', { ask: owner.ask, title: 'Research', brief: 'Look up flats near the station.' })
    await finish(f, owner.payload, 'completed', { text: 'On it.' })
    const run = await start(f, started.value.runId)
    expect(run.prepared.policy.tools!.allow).toContain('work_start')
    const more = await call(started.value.runId, 'work_start', { title: 'Compare', brief: 'Compare the two best flats.', model: OPUS })
    expect(more.isError, more.text).toBeFalsy()
    expect(f.store.activation(more.value.runId)).toMatchObject({ trigger: { kind: 'work', from: started.value.runId }, modelOverride: { model: 'opus' } })
  })

  it.each([
    ['a timed scheduled run hands on work', '2026-11-07T09:05:00.000Z', true],
    ['a scheduled run a webhook request delivered does not', 'webhook:delivery-1', false]
  ] as const)('%s', async (_, occurrenceKey, hands) => {
    const { scheduleId } = f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'Check the news.' }, 'owner')
    const occurrence = f.bots.runScheduledOccurrence({ botId, scheduleId, prompt: 'Check the news.', occurrenceAt: new Date(f.clock.now).toISOString(), occurrenceKey })
    if (occurrence.kind !== 'started') throw new Error(`not started: ${occurrence.kind}`)
    await flush()
    const run = await start(f, occurrence.activationId)
    expect(run.prepared.policy.tools!.allow!.includes('work_start')).toBe(hands)
    const handed = await call(occurrence.activationId, 'work_start', { title: 'Dig in', brief: 'Read the top story in full.' })
    expect(Boolean(handed.isError), handed.text).toBe(!hands)
    if (!hands) expect(runs().filter((row) => row.trigger.kind === 'work')).toEqual([])
  })
})
