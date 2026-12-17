/**
 * A bot's models by situation (#673): Talk for the chat, Light, Medium and Hard work for the run lane, each a model the
 * owner picked on one entry, at a reasoning level. Covers the rows as stored (older definitions upgraded on read, a
 * round trip through an older build, rows a later build adds), which row a turn takes, a pick running only on its own
 * entry (never another, never a paid key it was not picked on), a pick that can't run leaving the bot stuck with Pick a
 * model and one line for the owner only, a pick at its usage limit making work wait, `set_depth` and `use_model` on the
 * rows, About saving against a change `use_model` made, and an automation's own pick.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBotModelResolver } from '../../src/mms/bots/model/BotModelResolver'
import type { BotRuntimeHold } from '../../src/mms/bots/seams'
import { MAX_BOT_CUSTOM_SLOTS, type BotActivationTrigger, type BotModelSlots, type BotThreadSpec } from '../../src/shared/bots/personal/definition'
import { customSlotsOf, modelSlotsProblem, ownerNamesModel, slotsAllOn, slotsOf, UNPICKED_SLOTS, withImagePick, withSlots } from '../../src/shared/bots/personal/modelSlots'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import type { InstanceModel, RunPolicy } from '../../src/shared/harness/types'
import type { ModelCatalog } from '../../src/shared/modelCatalog'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

const TALK = { instanceId: 'claude', model: 'opus' }
const LIGHT = { instanceId: 'pi:key', model: 'haiku', effort: 'low' }
const MEDIUM = { instanceId: 'pi:key', model: 'sonnet' }
const HARD = { instanceId: 'claude', model: 'opus', effort: 'high' }
const ROWS: BotModelSlots = { talk: TALK, light: LIGHT, medium: MEDIUM, hard: HARD }

/** A right-to-left override, which a label must never carry. */
const RTL = String.fromCharCode(0x202e)
const thread = (model: BotThreadSpec['model'], slots?: BotModelSlots): Pick<BotThreadSpec, 'model' | 'slots'> => ({ model, ...(slots ? { slots } : {}) })
const work = (level?: 'light' | 'medium' | 'hard') => ({ lane: 'run' as const, trigger: { kind: 'work', input: 'x', title: 'x', from: 'a', ...(level ? { level } : {}) } as BotActivationTrigger })

describe('the rows as stored', () => {
  it('older definitions are read as rows: Mousse choosing on every row, or one model by name on every row', () => {
    expect(slotsOf(thread({ mode: 'auto', depth: 'normal' }))).toEqual(UNPICKED_SLOTS)
    expect(slotsOf(thread({ mode: 'named', model: 'opus', depth: 'deep' }))).toEqual(slotsAllOn({ model: 'opus' }))
  })

  it('a round trip through an older build: its rewrite of the model drops the rows for good, even when it writes the same model again; a change of depth keeps them', () => {
    const written = withSlots(thread({ mode: 'auto', depth: 'normal' }), ROWS)
    // An older build's set_depth always keeps the mirror as it is and changes the depth only.
    expect(slotsOf({ ...written, model: { mode: 'named', model: 'opus ', depth: 'quick' } })).toEqual(ROWS)
    // Its use_model or single picker writes a name, trimmed: the rows are stale.
    expect(slotsOf({ ...written, model: { mode: 'named', model: 'sonnet', depth: 'normal' } })).toEqual(slotsAllOn({ model: 'sonnet' }))
    // Then the same model as Talk's again: still its own choice, by name, never the old rows.
    expect(slotsOf({ ...written, model: { mode: 'named', model: 'opus', depth: 'normal' } })).toEqual(slotsAllOn({ model: 'opus' }))
    expect(slotsOf({ ...written, model: { mode: 'auto', depth: 'normal' } })).toEqual(UNPICKED_SLOTS)
  })

  it('rows a later build adds are ignored and kept; a malformed known row is refused, and incomplete rows are not read', () => {
    const written = withSlots(thread({ mode: 'auto', depth: 'normal' }), ROWS)
    const later = { ...written, slots: { ...ROWS, images: { instanceId: 'pi:x', model: 'img', size: 'big' } } as unknown as BotModelSlots }
    expect(modelSlotsProblem(later.slots)).toBeUndefined()
    expect(slotsOf(later)).toEqual(ROWS)
    // This build writing the rows again keeps the later row.
    expect((withSlots(later, { ...ROWS, talk: MEDIUM }).slots as unknown as Record<string, unknown>).images).toEqual({ instanceId: 'pi:x', model: 'img', size: 'big' })
    // A field a later build adds to a pick is ignored too.
    expect(modelSlotsProblem({ ...ROWS, talk: { ...TALK, speed: 'fast' } })).toBeUndefined()
    expect(modelSlotsProblem({ ...ROWS, talk: { instanceId: 'claude' } })).toMatch(/model/)
    expect(modelSlotsProblem({ ...ROWS, light: 'opus' })).toBeDefined()
    expect(slotsOf({ ...written, slots: { talk: TALK } as unknown as BotModelSlots })).toEqual(slotsAllOn({ model: 'opus' }))
  })
})

describe('custom slots', () => {
  const IOS = { instanceId: 'codex', model: 'gpt-6', effort: 'high', credential: 'subscription' as const, account: 'acct-1' }
  const DOCS = { instanceId: 'pi:key', model: 'haiku' }
  const IMAGE = { instanceId: 'pi:openrouter', model: 'img' }
  const rows = withImagePick(withSlots(thread({ mode: 'auto', depth: 'normal' }), ROWS), IMAGE)
  const routed = (slot: string, level?: 'light' | 'medium' | 'hard') => ({ lane: 'run' as const, trigger: { ...work(level).trigger, slot } as BotActivationTrigger })

  it('a stored slot that is malformed is skipped, and the rest are read', () => {
    const stored = (custom: unknown[]) => ({ ...rows, slots: { ...rows.slots, custom } as unknown as BotModelSlots })
    const good = { name: 'docs', pick: DOCS }
    const table: Array<[string, unknown]> = [
      ['a base slot\'s name', { name: 'talk', pick: DOCS }],
      ['upper case', { name: 'Docs', pick: DOCS }],
      ['a name seen before', { name: 'docs', pick: IOS }],
      ['a pick by name only', { name: 'byname', pick: { model: 'opus' } }],
      ['no pick', { name: 'nopick' }],
      ['a description over two lines', { name: 'twolines', pick: DOCS, description: 'one\ntwo' }],
      ['not an object', 'docs']
    ]
    for (const [why, bad] of table) expect(customSlotsOf(stored([good, bad])), why).toEqual([good])
    expect(customSlotsOf(stored(Array.from({ length: MAX_BOT_CUSTOM_SLOTS + 2 }, (_, n) => ({ name: `s${n}`, pick: DOCS }))))).toHaveLength(MAX_BOT_CUSTOM_SLOTS)
  })
})

describe('words for the owner', () => {
  it('use_model always needs the owner\'s own words to name the model, as whole words', () => {
    expect(ownerNamesModel('Please use Opus 5.5 from now on', ['Opus 5.5'])).toBe(true)
    expect(ownerNamesModel('switch to opus-5-5', ['claude-opus-5-5', 'Opus 5.5'])).toBe(true)
    expect(ownerNamesModel('use opus', ['opus'])).toBe(true)
    expect(ownerNamesModel('think harder please', ['opus', 'Opus 5.5'])).toBe(false)
    expect(ownerNamesModel('the opusculum', ['opus'])).toBe(false)
  })
})

// -- The resolver, with the same model on two entries ------------------------------------------------------------

const policy: RunPolicy = { origin: 'bot', approvals: 'grants', tools: { allow: ['read'] }, authority: { kind: 'bot', digest: 'd1' } }
const catalog: ModelCatalog = {
  format: 1,
  revision: 2,
  models: [
    { id: 'acme-big-2', name: 'Acme Big 2', short: 'Big 2', maker: 'acme', family: 'big', tier: 'frontier', released: '2030-03-01', routes: { claude: { id: 'acme-big-2' } } },
    { id: 'acme-mid-2', name: 'Acme Mid 2', short: 'Mid 2', maker: 'acme', family: 'mid', tier: 'standard', released: '2030-02-01', routes: { claude: { id: 'acme-mid-2' } } }
  ]
}

function snapshot(instanceId: string, displayName: string, patch: { driver?: InstanceSnapshot['driver']; enabled?: boolean; auth?: Partial<InstanceSnapshot['auth']> } = {}): InstanceSnapshot {
  return {
    instanceId,
    driver: patch.driver ?? 'pi',
    displayName,
    builtIn: false,
    scope: { kind: 'device' },
    enabled: { device: patch.enabled ?? true, effective: patch.enabled ?? true, setBy: 'device' },
    runs: { state: 'yes' },
    auth: { state: 'signed_in', ...patch.auth }
  } as unknown as InstanceSnapshot
}

const model = (id: string, label: string, hidden = false): InstanceModel => ({
  id, label, source: 'catalog', capabilities: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', images: false }, hidden, favorite: false
})

describe('a pick runs on its own entry or not at all', () => {
  const clock = new Date('2030-06-01T10:00:00.000Z')
  const SUB = snapshot('claude', 'Claude Code', { driver: 'claude', auth: { credential: 'subscription', account: { id: 'acct-1', label: 'me@example.com' } } })
  const KEY = snapshot('pi:key', 'Anthropic API', { auth: { credential: 'api_key' } })
  const MODELS: Record<string, InstanceModel[]> = { claude: [model('acme-big-2', 'Big 2'), model('acme-mid-2', 'Mid 2')], 'pi:key': [model('acme-big-2', 'Big 2')] }
  const anyHold: BotRuntimeHold = { canHoldBot: () => ({ ok: true }) }
  const resolver = (snapshots = [SUB, KEY], models = MODELS, hold = anyHold) =>
    createBotModelResolver({ snapshots: async () => snapshots, models: (id) => models[id] ?? [], hold, catalog: () => catalog, now: () => clock })
  const onSub = { instanceId: 'claude', model: 'acme-big-2', credential: 'subscription' as const, account: 'acct-1' }
  const onKey = { instanceId: 'pi:key', model: 'acme-big-2', credential: 'api_key' as const }

  it('runs a pick on the entry it was picked on, at its own level, else the model\'s default at any depth', async () => {
    const chooser = resolver()
    expect(await chooser.resolve({ botId: 'b', pick: onKey, depth: 'normal', policy })).toEqual({ selection: { instanceId: 'pi:key', model: 'acme-big-2', effort: 'medium' } })
    expect(await chooser.resolve({ botId: 'b', pick: onKey, depth: 'deep', policy })).toEqual({ selection: { instanceId: 'pi:key', model: 'acme-big-2', effort: 'medium' } })
    expect(await chooser.resolve({ botId: 'b', pick: { ...onKey, effort: 'high' }, depth: 'quick', policy })).toEqual({ selection: { instanceId: 'pi:key', model: 'acme-big-2', effort: 'high' } })
    expect(await chooser.resolve({ botId: 'b', pick: onSub, depth: 'normal', policy })).toEqual({ selection: { instanceId: 'claude', model: 'acme-big-2', effort: 'medium' } })
    // A pick saved before it remembered the sign-in has nothing to compare, and runs.
    expect(await chooser.resolve({ botId: 'b', pick: { instanceId: 'claude', model: 'acme-big-2' }, depth: 'normal', policy })).toMatchObject({ selection: { instanceId: 'claude' } })
  })

  it('a pick that can\'t run is a problem with why, never a selection on the other entry', async () => {
    const label = 'Big 2 on Anthropic API'
    expect(await resolver([SUB, snapshot('pi:key', 'Anthropic API', { enabled: false })]).resolve({ botId: 'b', pick: onKey, depth: 'normal', policy })).toEqual({ problem: 'pick_unavailable', missed: { label, reason: 'off' } })
    expect(await resolver([SUB, snapshot('pi:key', 'Anthropic API', { auth: { state: 'signed_out' } })]).resolve({ botId: 'b', pick: onKey, depth: 'normal', policy })).toMatchObject({ problem: 'pick_unavailable', missed: { reason: 'signed_out' } })
    // The entry is gone: no entry name, and the model's id when its models can't be read either.
    expect(await resolver([SUB]).resolve({ botId: 'b', pick: onKey, depth: 'normal', policy })).toEqual({ problem: 'pick_unavailable', missed: { label: 'Big 2', reason: 'removed' } })
    expect(await resolver([SUB], { claude: MODELS.claude! }).resolve({ botId: 'b', pick: onKey, depth: 'normal', policy })).toMatchObject({ missed: { label: 'acme-big-2', reason: 'removed' } })
    expect(await resolver([SUB, KEY], { ...MODELS, 'pi:key': [model('acme-big-2', 'Big 2', true)] }).resolve({ botId: 'b', pick: onKey, depth: 'normal', policy })).toMatchObject({ missed: { reason: 'model_gone' } })
    const refuses: BotRuntimeHold = { canHoldBot: (instanceId) => (instanceId === 'pi:key' ? { ok: false, error: { code: 'policy_unenforceable', message: 'no', missing: ['toolControl'] } } : { ok: true }) }
    expect(await resolver([SUB, KEY], MODELS, refuses).resolve({ botId: 'b', pick: onKey, depth: 'normal', policy })).toMatchObject({ problem: 'pick_unavailable', missed: { reason: 'cant_hold' } })
  })

  it('a subscription pick whose entry switched to an API key, or signed in to another account, can\'t run', async () => {
    const switched = snapshot('claude', 'Claude Code', { driver: 'claude', auth: { credential: 'api_key', account: { id: 'acct-1', label: 'API key' } } })
    expect(await resolver([switched, KEY]).resolve({ botId: 'b', pick: onSub, depth: 'normal', policy })).toEqual({ problem: 'pick_unavailable', missed: { label: 'Big 2 on Claude Code', reason: 'sign_in_changed' } })
    // Removed and added again under the same name: the same id, another account.
    const another = snapshot('claude', 'Claude Code', { driver: 'claude', auth: { credential: 'subscription', account: { id: 'acct-2', label: 'them@example.com' } } })
    expect(await resolver([another, KEY]).resolve({ botId: 'b', pick: onSub, depth: 'normal', policy })).toMatchObject({ problem: 'pick_unavailable', missed: { reason: 'account_changed' } })
    // An account the entry can't tell now is not a change.
    const unknown = snapshot('claude', 'Claude Code', { driver: 'claude', auth: { credential: 'subscription', account: { id: 'unknown', label: 'me' } } })
    expect(await resolver([unknown, KEY]).resolve({ botId: 'b', pick: onSub, depth: 'normal', policy })).toMatchObject({ selection: { instanceId: 'claude' } })
  })

  it('a pick at its usage limit waits for its reset, even when the same model is free through a paid API key', async () => {
    const limited = resolver()
    limited.markLimited('claude', '2030-06-01T12:00:00.000Z')
    expect(await limited.resolve({ botId: 'b', pick: onSub, depth: 'normal', policy })).toEqual({ problem: 'all_limited', until: '2030-06-01T12:00:00.000Z', instanceId: 'claude' })
  })
})

// -- The engine ----------------------------------------------------------------------------------------------------

const SUB_TALK = { instanceId: 'claude:sub', model: 'opus', credential: 'subscription' as const }

describe('the engine on rows', () => {
  let f: BotFixture
  let botId: string

  beforeEach(async () => {
    f = botFixture()
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', description: 'Keep my day in order.', reply: 'Hello.' })).botId
    // From here a paid API key is ready beside the subscription: a pick must never move to it.
    f.candidates = [{ instanceId: 'pi:key', model: 'opus' }]
    f.resolved.length = 0
  })

  afterEach(() => f.close())

  async function chat(text: string, id: string) {
    await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    return { activation, ...(await start(f, activation.id)) }
  }

  it('a continuation checks the pick\'s sign-in again: an entry switched to an API key while the chat waited never runs it', async () => {
    f.bots.setOwnerSlots(botId, slotsAllOn(SUB_TALK))
    const turn = await chat('Hi', 'm1')
    expect(turn.prepared.selection).toEqual({ instanceId: 'claude:sub', model: 'opus' })
    // The turn ends at the turn cap; meanwhile the entry is switched to an API key.
    f.pickMiss = (pick) => (pick.instanceId === 'claude:sub' ? { label: 'Opus on Claude', reason: 'sign_in_changed' } : undefined)
    f.resolved.length = 0
    await finish(f, turn.payload, 'failed', { outcome: { error: '[provider_turn_cap] Reached maximum number of turns (30)' } })
    await flush()
    expect(f.resolved.map((entry) => entry.pick?.instanceId)).toEqual(['claude:sub'])
    expect(f.store.activation(turn.activation.id)).toMatchObject({ status: 'failed', endReason: 'bot_pick_unavailable' })
    // The continuation was never sent.
    expect(f.store.dispatches(turn.activation.id).slice(1).every((dispatch) => dispatch.runId === null && dispatch.startedAt === null)).toBe(true)
    expect(chatOf(f, botId).some((message) => message.error?.text === 'I can\'t use Opus on Claude: it signs in another way now.')).toBe(true)
  })
})
