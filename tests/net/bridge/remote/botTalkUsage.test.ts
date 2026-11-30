/**
 * What a bot's computer tells a device that shows the bot's chat of the provider the bot talks on (`BotTalkUsages`), and
 * what the device's computer passes on to its windows (`RemoteBotChats`, `AttachedBots`): a few numbers to draw, never
 * the reading. Readings are kept by hand here; no provider is read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderUsage } from '../../../../src/shared/providerAuth'
import type { BotModelSlots } from '../../../../src/shared/bots/personal/definition'
import type { LlmProviderOption } from '../../../../src/shared/settings'
import { BotTalkUsages, TALK_WATCH_ASK_MS, type BotTalkUsageDeps } from '../../../../src/mms/bridge/remote/botTalkUsage'
import { readBotTalkUsage, type BotTalkUsage } from '../../../../src/shared/bots/personal/talkUsage'
import { AttachedBots } from '../../../../src/mms/bridge/routed/attachedBots'
import { RemoteBotChats } from '../../../../src/mms/bridge/routed/RemoteBotChats'
import type { NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'

afterEach(() => {
  vi.useRealTimers()
})

const NOW = Date.parse('2026-11-30T12:00:00.000Z')
const LISTING = [
  { id: 'claude', instanceId: 'claude', label: 'Claude', models: [{ id: 'claude-fable-5-2', label: 'Fable 5.2' }, { id: 'claude-opus-5-5', label: 'Opus 5.5' }] },
  { id: 'openai', instanceId: 'openai-work', label: 'OpenAI (work)', models: [{ id: 'gpt-6', label: 'GPT 6' }] }
] as unknown as LlmProviderOption[]
const USAGE_SLOTS = [{ id: 'claude-subscription', instanceId: 'claude' }, { id: 'openai-work', instanceId: 'openai-work' }]
const rows = (talk: BotModelSlots['talk'], medium: BotModelSlots['medium'] = null): BotModelSlots => ({ talk, light: null, medium, hard: null })
const window = (id: string, label: string, left: number, resetsAt?: string) => ({ id, label, remainingPercent: left, ...(resetsAt ? { resetsAt } : {}) })

/** A computer's bot usage with its rows, entries and kept readings set by the test. */
function fixture(options: { slots?: BotModelSlots; listing?: LlmProviderOption[] | Error } = {}) {
  let slots: BotModelSlots | Error = options.slots ?? rows({ instanceId: 'claude', model: 'claude-fable-5-2' })
  let offered: LlmProviderOption[] | Error = options.listing ?? LISTING
  let image: unknown = null
  const kept = new Map<string, ProviderUsage>()
  const keptListeners = new Set<(id: string) => void>()
  const changedListeners = new Set<(botId: string) => void>()
  const modelListeners = new Set<() => void>()
  const watched: string[] = []
  const listing = vi.fn(async () => {
    if (offered instanceof Error) throw offered
    return offered
  })
  const deps: BotTalkUsageDeps = {
    slots: () => { if (slots instanceof Error) throw slots; return slots },
    setup: () => { if (slots instanceof Error) throw slots; return { slots, image } },
    listing,
    usageSlots: () => USAGE_SLOTS,
    cached: (id) => kept.get(id),
    watch: (id) => { watched.push(id); return true },
    onKept: (listener) => { keptListeners.add(listener); return () => keptListeners.delete(listener) },
    onBotChanged: (listener) => { changedListeners.add(listener); return () => changedListeners.delete(listener) },
    onModelsChanged: (listener) => { modelListeners.add(listener); return () => modelListeners.delete(listener) },
    clock: () => NOW
  }
  const usages = new BotTalkUsages(deps)
  return {
    usages,
    watched,
    listing,
    keep(usage: ProviderUsage) { kept.set(usage.id, usage); for (const listener of keptListeners) listener(usage.id) },
    setSlots(next: BotModelSlots | Error) { slots = next },
    setImage(next: unknown) { image = next },
    setListing(next: LlmProviderOption[] | Error) { offered = next },
    changed(botId: string) { for (const listener of changedListeners) listener(botId) },
    modelsChanged() { for (const listener of modelListeners) listener() },
    listeners: () => keptListeners.size + changedListeners.size + modelListeners.size
  }
}

const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve() }

/** Reads the offered entries once, as a watch does, then answers what a stream's snapshot would. */
async function told(f: ReturnType<typeof fixture>, botId = 'b_pip'): Promise<BotTalkUsage> {
  const stop = f.usages.watch(botId, () => undefined)
  await settle()
  stop()
  return f.usages.usage(botId)
}

describe('what the bot\'s computer tells of the provider its bot talks on', () => {
  const proxied = (accounts: ProviderUsage['accounts']): ProviderUsage => ({
    id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [], readAt: '2026-11-30T11:58:00.000Z',
    plan: 'Max', source: 'via local proxy', message: 'Read through http://127.0.0.1:8317', accounts
  })
  const keyed = (extra: Partial<ProviderUsage>): ProviderUsage => ({ id: 'openai-work', label: 'OpenAI (work)', status: 'available', windows: [], ...extra })
  const onKey = rows({ instanceId: 'openai-work', model: 'gpt-6' })

  // Each row: the bot's rows and the computer's entries and reading, and what a device is told.
  const cases: Array<{ name: string; slots?: BotModelSlots | Error; listing?: LlmProviderOption[]; reading?: ProviderUsage; expected: BotTalkUsage }> = [
    { name: 'a bot that is gone', slots: new Error('gone'), expected: { state: 'no_model' } },
    { name: 'no row picked: Mousse chooses', slots: rows(null), expected: { state: 'no_model' } },
    { name: 'a model by name from an older bot', slots: rows({ model: 'claude-fable-5-2' }), expected: { state: 'no_model' } },
    { name: 'an entry not offered there now', slots: rows({ instanceId: 'removed', model: 'x' }), expected: { state: 'no_model' } },
    { name: 'a model the entry no longer offers', slots: rows({ instanceId: 'claude', model: 'claude-retired-1' }), expected: { state: 'no_model' } },
    { name: 'an entry the usage page does not list', slots: rows({ instanceId: 'other', model: 'm' }), listing: [{ id: 'ollama', instanceId: 'other', label: 'Ollama', models: [{ id: 'm', label: 'M' }] }] as unknown as LlmProviderOption[], expected: { state: 'no_info', provider: 'ollama' } },
    { name: 'no reading kept yet', expected: { state: 'reading', provider: 'claude' } },
    {
      name: 'Claude without the CLI API proxy\'s numbers',
      reading: { id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [window('five_hour', '5-hour', 50)] },
      expected: { state: 'no_info', provider: 'claude' }
    },
    {
      name: 'pooled sign-ins: each limit pooled, its model\'s weekly only, how many count, and no account named',
      reading: proxied([
        { id: 'acct-1', label: 'owner@example.com', windows: [window('five_hour', '5-hour', 40, '2026-11-30T14:00:00.000Z'), window('seven_day', 'Weekly', 70), window('seven_day_fable', 'Weekly · Fable', 20), window('seven_day_opus', 'Weekly · Opus', 90)] },
        { id: 'acct-2', label: 'second@example.com', windows: [window('five_hour', '5-hour', 60, '2026-11-30T13:00:00.000Z'), window('seven_day', 'Weekly', 50), window('seven_day_fable', 'Weekly · Fable', 40)] },
        { id: 'acct-3', label: 'expired@example.com', windows: [], problem: 'Sign-in expired' }
      ]),
      expected: {
        state: 'shown', provider: 'claude', readAt: '2026-11-30T11:58:00.000Z', accounts: { active: 2, total: 3 },
        limits: [
          // After each sign-in's own reset: the second account's at 13:00, then the first's at 14:00.
          {
            label: '5-hour', left: 50, resetsAt: '2026-11-30T13:00:00.000Z',
            steps: [{ at: '2026-11-30T13:00:00.000Z', left: 70, resetsAt: '2026-11-30T14:00:00.000Z' }, { at: '2026-11-30T14:00:00.000Z', left: 100 }]
          },
          { label: 'Weekly', left: 60, steps: [] },
          { label: 'Weekly · Fable', left: 30, steps: [] }
        ]
      }
    },
    {
      name: 'pooled sign-ins resetting at different times: each reset counts only for its own account',
      reading: proxied([
        { id: 'acct-1', label: 'owner@example.com', windows: [window('five_hour', '5-hour', 20, '2026-11-30T13:00:00.000Z')] },
        { id: 'acct-2', label: 'second@example.com', windows: [window('five_hour', '5-hour', 40, '2026-11-30T14:00:00.000Z')] }
      ]),
      expected: {
        state: 'shown', provider: 'claude', readAt: '2026-11-30T11:58:00.000Z', accounts: { active: 2, total: 2 },
        limits: [{
          label: '5-hour', left: 30, resetsAt: '2026-11-30T13:00:00.000Z',
          steps: [{ at: '2026-11-30T13:00:00.000Z', left: 70, resetsAt: '2026-11-30T14:00:00.000Z' }, { at: '2026-11-30T14:00:00.000Z', left: 100 }]
        }]
      }
    },
    {
      name: 'a key\'s own windows, a reset passed counting as started over',
      slots: onKey,
      reading: keyed({ windows: [window('five_hour', '5-hour', 10, '2026-11-30T11:00:00.000Z'), window('seven_day', 'Weekly', 35)] }),
      expected: { state: 'shown', provider: 'openai', limits: [{ label: '5-hour', left: 100, resetsAt: '2026-11-30T11:00:00.000Z' }, { label: 'Weekly', left: 35 }] }
    },
    { name: 'a spend budget: the share left, never the amounts', slots: onKey, reading: keyed({ credit: { balanceUsd: 12.4, limitUsd: 50 } as ProviderUsage['credit'] }), expected: { state: 'shown', provider: 'openai', budgetLeft: 25 } },
    { name: 'a key without a budget: what was spent stays there', slots: onKey, reading: keyed({ credit: { balanceUsd: 0, usedUsd: 7.5 } as ProviderUsage['credit'] }), expected: { state: 'no_info', provider: 'openai' } },
    { name: 'a read that failed with nothing before it', slots: onKey, reading: keyed({ status: 'error', message: 'Not reachable' }), expected: { state: 'read_failed', provider: 'openai' } },
    { name: 'signed out there', slots: onKey, reading: keyed({ status: 'unavailable', signedOut: true, problem: 'session_expired' }), expected: { state: 'no_info', provider: 'openai' } },
    {
      name: 'a row borrowing Medium work\'s model',
      slots: rows(null, { instanceId: 'openai-work', model: 'gpt-6' }),
      reading: keyed({ windows: [window('five_hour', '5-hour', 80)] }),
      expected: { state: 'shown', provider: 'openai', limits: [{ label: '5-hour', left: 80 }] }
    }
  ]

  it.each(cases)('$name', async ({ slots, listing, reading, expected }) => {
    const f = fixture({ ...(slots && !(slots instanceof Error) ? { slots } : {}), ...(listing ? { listing } : {}) })
    if (slots instanceof Error) f.setSlots(slots)
    if (reading) f.keep(reading)
    const usage = await told(f)
    expect(usage).toEqual(expected)
    // It is what a device's computer takes from it, unchanged.
    expect(readBotTalkUsage(JSON.parse(JSON.stringify(usage)))).toEqual(expected)
    const wire = JSON.stringify(usage)
    for (const secret of ['@example.com', 'acct-', '127.0.0.1', 'Max', 'proxy', '12.4', '7.5', 'Not reachable']) expect(wire).not.toContain(secret)
  })

  it('keeps the numbers shown when a later read fails, and tells nothing until the entries are read', async () => {
    const f = fixture({ slots: onKey })
    // Before the entries are read it can't say which provider: a stream's first snapshot says it is reading.
    expect(f.usages.usage('b_pip')).toEqual({ state: 'reading' })
    f.keep(keyed({ windows: [window('five_hour', '5-hour', 42)] }))
    expect(await told(f)).toMatchObject({ state: 'shown', limits: [{ label: '5-hour', left: 42 }] })
    f.keep(keyed({ status: 'error', message: 'Not reachable' }))
    expect(f.usages.usage('b_pip')).toMatchObject({ state: 'shown', limits: [{ label: '5-hour', left: 42 }] })
  })

  it('with no entries readable there, says the bot talks on no model offered, and reads them again when asked next', async () => {
    const f = fixture({ listing: new Error('offline') })
    expect(await told(f)).toEqual({ state: 'no_model' })
    expect(f.listing).toHaveBeenCalledTimes(1)
    await told(f)
    expect(f.listing).toHaveBeenCalledTimes(2)
  })
})

describe('while a device shows the bot\'s chat', () => {
  it('tells each new reading, a switch of the model it talks on, and keeps the provider read; nothing after it stops', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const f = fixture()
    const pushed: BotTalkUsage[] = []
    const stop = f.usages.watch('b_pip', (usage) => pushed.push(usage))
    await settle()
    // No reading yet: it asks for one, and says it is reading.
    expect(pushed).toEqual([{ state: 'reading', provider: 'claude' }])
    expect(f.watched).toEqual(['claude-subscription'])
    f.keep({ id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [], accounts: [{ id: 'a', label: 'a', windows: [window('five_hour', '5-hour', 72)] }] })
    expect(pushed.at(-1)).toMatchObject({ state: 'shown', limits: [{ label: '5-hour', left: 72 }] })
    // Another provider's reading changes nothing; the same reading again is not told again.
    const count = pushed.length
    f.keep({ id: 'openai-work', label: 'OpenAI (work)', status: 'available', windows: [window('five_hour', '5-hour', 5)] })
    f.keep({ id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [], accounts: [{ id: 'a', label: 'a', windows: [window('five_hour', '5-hour', 72)] }] })
    expect(pushed).toHaveLength(count)
    // The lease is asked again before it runs out.
    vi.advanceTimersByTime(TALK_WATCH_ASK_MS)
    expect(f.watched).toEqual(['claude-subscription', 'claude-subscription'])
    // The bot is moved to another entry there: that entry's usage, and that provider is read from now on.
    f.setSlots(rows({ instanceId: 'openai-work', model: 'gpt-6' }))
    f.changed('b_other')
    expect(pushed).toHaveLength(count)
    f.changed('b_pip')
    await settle()
    expect(pushed.at(-1)).toEqual({ state: 'shown', provider: 'openai', limits: [{ label: '5-hour', left: 5 }] })
    expect(f.watched.at(-1)).toBe('openai-work')
    f.keep({ id: 'openai-work', label: 'OpenAI (work)', status: 'available', windows: [window('five_hour', '5-hour', 4)] })
    expect(pushed.at(-1)).toMatchObject({ limits: [{ label: '5-hour', left: 4 }] })
    stop()
    expect(f.listeners()).toBe(0)
    const after = pushed.length
    f.keep({ id: 'openai-work', label: 'OpenAI (work)', status: 'available', windows: [window('five_hour', '5-hour', 3)] })
    vi.advanceTimersByTime(TALK_WATCH_ASK_MS)
    expect(pushed).toHaveLength(after)
    expect(f.watched.at(-1)).toBe('openai-work')
  })

  it('reads the entries again when this computer\'s model list changes, so an entry that comes back is found with the pick unchanged', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const f = fixture({ slots: rows({ instanceId: 'openai-work', model: 'gpt-6' }), listing: LISTING.filter((entry) => entry.instanceId !== 'openai-work') })
    f.keep({ id: 'openai-work', label: 'OpenAI (work)', status: 'available', windows: [window('five_hour', '5-hour', 64)] })
    const pushed: BotTalkUsage[] = []
    const stop = f.usages.watch('b_pip', (usage) => pushed.push(usage))
    await settle()
    // Signed out there: no model it talks on is offered, and nothing is leased.
    expect(f.usages.usage('b_pip')).toEqual({ state: 'no_model' })
    expect(f.watched).toEqual([])
    // Signed in again, the bot's rows untouched: its lease renewals alone never read the entries.
    f.setListing(LISTING)
    vi.advanceTimersByTime(TALK_WATCH_ASK_MS)
    await settle()
    expect(f.usages.usage('b_pip')).toEqual({ state: 'no_model' })
    f.modelsChanged()
    await settle()
    expect(pushed.at(-1)).toEqual({ state: 'shown', provider: 'openai', limits: [{ label: '5-hour', left: 64 }] })
    expect(f.watched).toEqual(['openai-work'])
    stop()
    expect(f.listeners()).toBe(0)
  })

  it('tells an opaque revision of the bot\'s model setup, which moves with any row, Images included', () => {
    const f = fixture()
    const first = f.usages.rows('b_pip')
    expect(first).toMatch(/^[\w-]{16}$/)
    expect(f.usages.rows('b_pip')).toBe(first)
    // Another model on the same entry.
    f.setSlots(rows({ instanceId: 'claude', model: 'claude-opus-5-5' }))
    const sameEntry = f.usages.rows('b_pip')
    expect(sameEntry).not.toBe(first)
    f.setImage({ instanceId: 'images', model: 'paint-1' })
    expect(f.usages.rows('b_pip')).not.toBe(sameEntry)
    // The same setup on another computer (another salt) gives another revision; a bot that is gone has none.
    const other = fixture()
    expect(other.usages.rows('b_pip')).not.toBe(first)
    f.setSlots(new Error('gone'))
    expect(f.usages.rows('b_pip')).toBeUndefined()
  })

  it('asks for no reads of a provider that has nothing to ring', async () => {
    const f = fixture()
    f.keep({ id: 'claude-subscription', label: 'Claude subscription', status: 'available', windows: [window('five_hour', '5-hour', 50)] })
    const stop = f.usages.watch('b_pip', () => undefined)
    await settle()
    stop()
    expect(f.watched).toEqual([])
  })
})

describe('what a device\'s computer passes on to its windows', () => {
  const LAPTOP = 'n_laptop' as NodeId
  const BOT = 'b_pip'
  const Q = qualifyId(LAPTOP, BOT)

  /** A device's computer with the bot's chat stream in a fake hub: its snapshot and display-only notes are sent by hand. */
  function viewer() {
    let update: ((value: { kind: 'snapshot'; value: unknown } | { kind: 'event'; type: string; data: unknown }) => void) | undefined
    let delta: ((type: string, data: unknown) => void) | undefined
    const hub = {
      attach: vi.fn(async (_ref: unknown, onUpdate: typeof update, _error: unknown, _options: unknown, onDelta: typeof delta) => {
        update = onUpdate
        delta = onDelta
        return { descriptor: {}, close: () => undefined }
      }),
      dropCopy: vi.fn(async () => true)
    }
    const store = { replaceChat: () => [], putMessage: () => [], messages: () => [] }
    const chats = new RemoteBotChats({
      hub: hub as never,
      client: { callBot: vi.fn() } as never,
      store: store as never,
      openable: () => true,
      lost: () => undefined,
      online: () => true,
      resetStreamCopies: () => undefined,
      safely: (_what, work) => work()
    })
    const emitted: Array<[string, Record<string, unknown>]> = []
    const attached = new AttachedBots({ chats, openable: () => true, onChange: () => () => undefined, emit: (type, data) => emitted.push([type, data]) })
    const usages = () => emitted.filter(([type]) => type === 'bots.usage').map(([, data]) => data)
    return {
      attached,
      emitted,
      usages,
      snapshot: (talk?: unknown) => update!({ kind: 'snapshot', value: { kind: 'mousse.bot', version: 1, bot: { id: BOT, name: 'Pip', ...(talk ? { talk } : {}) }, page: { messages: [] } } }),
      /** The bot's row again, as a kept record of its stream. */
      row: (talk: unknown, botId = BOT) => update!({ kind: 'event', type: 'bots.changed', data: { botId, bot: { id: botId, name: 'Pip', ...(talk ? { talk } : {}) } } }),
      rows: () => emitted.filter(([type]) => type === 'bots.changed').map(([, data]) => data),
      note: (type: string, data: unknown) => delta!(type, data)
    }
  }

  const shown: BotTalkUsage = { state: 'shown', provider: 'claude', limits: [{ label: '5-hour', left: 31 }] }

  it('tells its windows the usage from the snapshot\'s row and each row after it, under the bot\'s id here, apart from the row', async () => {
    const v = viewer()
    await v.attached.focus('window-1', LAPTOP, BOT)
    v.snapshot({ usage: shown, rows: 'r1' })
    expect(v.usages()).toEqual([{ botId: Q, usage: shown, rows: 'r1' }])
    v.row({ usage: { ...shown, limits: [{ label: '5-hour', left: 6 }] }, rows: 'r1' })
    expect(v.usages().at(-1)).toEqual({ botId: Q, usage: { ...shown, limits: [{ label: '5-hour', left: 6 }] }, rows: 'r1' })
    // The rows changed there, the usage not: told again, for the window to read the bot's models again.
    v.row({ usage: { ...shown, limits: [{ label: '5-hour', left: 6 }] }, rows: 'r2' })
    expect(v.usages().at(-1)).toMatchObject({ rows: 'r2' })
    // The windows' row never carries it.
    const told = v.rows().flatMap((row) => (row.bot ? [row.bot as Record<string, unknown>] : []))
    expect(told).toHaveLength(3)
    expect(told.every((row) => !('talk' in row))).toBe(true)
    // The same again, a row of another bot, a usage that is not one: nothing told. Anything beyond the fields shown is left out.
    const count = v.usages().length
    v.row({ usage: { ...shown, limits: [{ label: '5-hour', left: 6 }] }, rows: 'r2' })
    v.row({ usage: shown }, 'b_other')
    v.row({ usage: { state: 'exploded' } })
    expect(v.usages()).toHaveLength(count)
    v.row({ usage: { ...shown, account: 'owner@example.com', proxy: { url: 'http://127.0.0.1:8317' } }, rows: { setup: 'claude' } })
    expect(v.usages().at(-1)).toEqual({ botId: Q, usage: shown })
  })

  it('tells its windows that a computer from before it can\'t tell, and a second window what the first heard', async () => {
    const v = viewer()
    await v.attached.focus('window-1', LAPTOP, BOT)
    v.snapshot()
    expect(v.usages()).toEqual([{ botId: Q, usage: null }])
    v.row({ usage: shown })
    await v.attached.focus('window-2', LAPTOP, BOT)
    expect(v.usages()).toEqual([{ botId: Q, usage: null }, { botId: Q, usage: shown }, { botId: Q, usage: shown }])
  })

  it('passes the bot\'s other notes on as before', async () => {
    const v = viewer()
    await v.attached.focus('window-1', LAPTOP, BOT)
    v.note('bots.activity', { botId: BOT, activationId: 'act_1', chip: null })
    expect(v.emitted).toEqual([['bots.activity', { botId: Q, activationId: 'act_1', chip: null }]])
  })
})
