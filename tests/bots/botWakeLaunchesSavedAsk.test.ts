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

describe('a wake bound to the owner\'s saved ask (Flow 4)', () => {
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
})

describe('runs hand on separate work', () => {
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
