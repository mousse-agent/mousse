/**
 * One piece of a bot's work on a model the owner named (#1067): `model_list` lists the owner's entries a bot's work
 * can run on, with their models and reasoning levels, and the entries it can't, with why; `work_start` with a model runs
 * that work on it and keeps it across a restart, while the chat and later work stay on the bot's rows; a pick that is not
 * offered is refused and nothing starts; the bot's greeting names none, while work carrying on the owner's request does
 * (#1448; a wake's pick is in botWakeLaunchesSavedAsk.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotEngine } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { createBotModelResolver } from '../../src/mms/bots/model/BotModelResolver'
import type { BotRuntimeHold } from '../../src/mms/bots/seams'
import { botItemTools } from '../../src/mms/run/mcp/appTools/botItems'
import { botTools, workModelChoice, type BotAppToolDeps } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { BotModelSlots } from '../../src/shared/bots/personal/definition'
import type { BotWorkChoices } from '../../src/shared/bots/personal/methods'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { InstanceModel } from '../../src/shared/harness/types'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

const SONNET = { instanceId: 'claude', model: 'sonnet', credential: 'subscription' as const }
const ROWS: BotModelSlots = { talk: SONNET, light: SONNET, medium: SONNET, hard: SONNET }

/** What the owner has: Claude Code with two models, an OpenRouter key, and two entries a bot's work can't run on. */
const CHOICES: BotWorkChoices = {
  options: [
    { instanceId: 'claude', entry: 'Claude Code', model: 'sonnet', label: 'Sonnet 5', efforts: ['low', 'medium', 'high'], credential: 'subscription' },
    { instanceId: 'claude', entry: 'Claude Code', model: 'opus', label: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], credential: 'subscription', names: ['claude-opus-5-5', 'opus'] },
    { instanceId: 'pi:openrouter', entry: 'OpenRouter', model: 'cheap/model', label: 'Cheap Model', efforts: [], credential: 'api_key' }
  ],
  unavailable: [
    { instanceId: 'cursor', entry: 'Cursor', reason: 'cant_hold' },
    { instanceId: 'codex', entry: 'Codex', reason: 'signed_out' }
  ]
}

describe('work on a model the owner named', () => {
  let f: BotFixture
  let botId: string
  let choices: BotWorkChoices
  let tools: Map<string, MousseTool>
  let memory: BotMemoryStore

  beforeEach(async () => {
    f = botFixture()
    memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
    f.host.ownerAskMemory = memory
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', description: 'Research things for me.', reply: 'Hello.' })).botId
    f.bots.setOwnerSlots(botId, ROWS)
    f.resolved.length = 0
    choices = structuredClone(CHOICES)
    // The real tools on the real engine; only the provider list is given.
    const deps: BotAppToolDeps = { host: f.bots.tools, models: { pickable: async () => choices.options, workChoices: async () => choices } }
    const items = botItemTools(() => ({ memory, activationOf: f.bots.tools.activationOf, ownerAsks: f.bots.tools.ownerAsks }))
    tools = new Map([...botTools(() => deps), ...items].map((tool) => [tool.name, tool]))
  })

  afterEach(() => f.close())

  /** The owner's message, and its chat turn started. */
  async function chat(text: string, id: string) {
    const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    // The turn the owner's message started: a notice turn (such as earlier work's reply) may run beside it.
    const activation = f.store.activation(message.activationId!)!
    const started = await start(f, activation.id)
    memory.append({ botId, kind: 'owner_msg', lane: 'chat', who: 'owner', activationId: activation.id, sourceKey: 'bm:' + message.id, text })
    const saved = await call(activation.id, 'asks_save', { asks: [text] })
    expect(saved.isError, saved.text).toBeFalsy()
    return { activation, ...started, ask: saved.value.asks[0].ask as string }
  }

  /** A tool call from the turn on `activationId`'s thread, as the bot makes it. */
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

  it('runs that work on the named model, keeps it across a restart, and leaves the chat and the next work on the rows', async () => {
    const turn = await chat('Compare three vacuums, and do this one with Opus on high', 'm1')
    expect(turn.prepared.selection).toEqual({ instanceId: 'claude', model: 'sonnet' })
    const started = await call(turn.activation.id, 'work_start', { ask: turn.ask, title: 'Vacuum comparison', brief: 'Compare three vacuums.', model: { instanceId: 'claude', model: 'opus', effort: 'high' } })
    expect(started.value).toMatchObject({ status: 'started', model: { name: 'Opus 5.5', entry: 'Claude Code', effort: 'high' } })
    const workId = started.value.runId as string
    // The work line names it, with the details on hover.
    expect(f.bots.service.get(botId).summary.work).toEqual([expect.objectContaining({ id: workId, model: { name: 'Opus 5.5', detail: 'Opus 5.5 on Claude Code, high reasoning, for this work only' } })])
    const first = await start(f, workId)
    expect(first.prepared.selection).toEqual({ instanceId: 'claude', model: 'opus', effort: 'high' })
    expect(f.bots.ownerSlots(botId)).toEqual(ROWS)
    // Mousse stops mid-work and starts again: the work goes on, on the same model.
    f.runs.markTerminal(first.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush()
    const n = f.store.dispatches(workId).length
    expect(n).toBeGreaterThan(1)
    const again = await start(f, workId, n)
    expect(again.prepared.selection).toEqual({ instanceId: 'claude', model: 'opus', effort: 'high' })
    expect(f.resolved.filter((entry) => entry.pick?.model === 'opus').every((entry) => entry.pick?.instanceId === 'claude')).toBe(true)
    await finish(f, again.payload, 'completed', { text: 'Done.' })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    // The next work without a model runs on the row, and its line names none.
    const next = await chat('Now look up train times', 'm2')
    const plain = await call(next.activation.id, 'work_start', { ask: next.ask, title: 'Train times', brief: 'Look up train times.' })
    expect(plain.value.model).toBeUndefined()
    expect(f.bots.service.get(botId).summary.work?.find((item) => item.id === plain.value.runId)?.model).toBeUndefined()
    expect((await start(f, plain.value.runId)).prepared.selection).toEqual({ instanceId: 'claude', model: 'sonnet' })
  })
})

describe('what work may run on, from the provider entries', () => {
  const snapshot = (instanceId: string, displayName: string, patch: { driver?: string; enabled?: boolean; auth?: Record<string, unknown> } = {}) => ({
    instanceId, driver: patch.driver ?? 'pi', displayName, builtIn: false, scope: { kind: 'device' },
    enabled: { device: patch.enabled ?? true, effective: patch.enabled ?? true, setBy: 'device' },
    runs: { state: 'yes' }, auth: { state: 'signed_in', ...patch.auth }
  }) as unknown as InstanceSnapshot
  const model = (id: string, label: string, hidden = false): InstanceModel => ({ id, label, source: 'catalog', capabilities: { efforts: ['low', 'high'], defaultEffort: 'low', images: false }, hidden, favorite: false })

  it('lists the Runs on choices, and each other entry with why work can\'t run there', async () => {
    const snapshots = [
      snapshot('claude', 'Claude Code', { driver: 'claude', auth: { credential: 'subscription' } }),
      snapshot('pi:or', 'OpenRouter', { auth: { credential: 'api_key' } }),
      snapshot('cursor', 'Cursor', { driver: 'cursor' }),
      snapshot('codex', 'Codex', { driver: 'codex', auth: { state: 'signed_out' } }),
      snapshot('pi:off', 'Old key', { enabled: false })
    ]
    const models: Record<string, InstanceModel[]> = { claude: [model('opus', 'Opus 5.5'), model('old', 'Old', true)], 'pi:or': [model('cheap/model', 'Cheap')], cursor: [model('gpt', 'GPT')], codex: [model('gpt', 'GPT')], 'pi:off': [model('x', 'X')] }
    const hold: BotRuntimeHold = { canHoldBot: (instanceId) => (instanceId === 'cursor' ? { ok: false, error: { code: 'policy_unenforceable', message: 'no', missing: ['toolControl'] } } : { ok: true }) }
    const chooser = createBotModelResolver({ snapshots: async () => snapshots, models: (id) => models[id] ?? [], hold })
    const listed = await chooser.workChoices()
    expect(listed.options).toEqual(await chooser.pickable())
    expect(listed.options.map((option) => `${option.instanceId}/${option.model}`)).toEqual(['claude/opus', 'pi:or/cheap/model'])
    expect(listed.unavailable).toEqual([
      { instanceId: 'cursor', entry: 'Cursor', reason: 'cant_hold' },
      { instanceId: 'codex', entry: 'Codex', reason: 'signed_out' },
      { instanceId: 'pi:off', entry: 'Old key', reason: 'off' }
    ])
    // A hidden model is not offered: asking for it is refused, never run.
    expect(workModelChoice(listed, { instanceId: 'claude', model: 'old' })).toMatchObject({ refused: expect.stringMatching(/doesn't offer that model/) })
  })
})
