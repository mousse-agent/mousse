/**
 * Bot Phase 1 §5.5, §5.6, §5.10: the bot's own app tools. They act on the bot the engine says the
 * thread belongs to, never on arguments; schedules are checked and labelled; model
 * changes go through `BotToolHost.setModel`; only the owner's chat changes the bot for good.
 */
import { describe, expect, it } from 'vitest'
import { createBotActivitySink } from '../../src/mms/bots/activity/BotActivitySink'
import { BOT_CHANGELOG } from '../../src/mms/bots/changelog'
import type { BotModelChange, BotToolHost } from '../../src/mms/bots/seams'
import type { BotProfileFacts } from '../../src/mms/bots/profile'
import { watcherMatchProblem } from '../../src/mms/bots/watchers'
import { standingWords } from '../../src/shared/bots/personal/jobs'
import { botTools, USE_MODEL_REFUSED, type BotAppToolDeps } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotAuthority } from '../../src/shared/bots/personal/authority'
import type { BotLane, BotModelSlots, BotSchedule } from '../../src/shared/bots/personal/definition'
import type { BotModelOption } from '../../src/shared/bots/personal/methods'
import { botScheduleLabel } from '../../src/shared/scheduleLabel'

/** The Runs on choices: Opus on a Claude subscription, and on a paid API key; Haiku and GPT models beside them. */
const CHOICES: BotModelOption[] = [
  { instanceId: 'claude', entry: 'Claude Code', model: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: [], credential: 'subscription', account: 'acct-1', names: ['claude-opus-4-6', 'claude opus 4.6', 'opus 4.6', 'opus'] },
  { instanceId: 'claude', entry: 'Claude Code', model: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', efforts: [], credential: 'subscription', account: 'acct-1', names: ['claude-haiku-4-5', 'claude haiku 4.5', 'haiku 4.5', 'haiku'] },
  { instanceId: 'pi:key', entry: 'Anthropic API', model: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: [], credential: 'api_key', names: ['claude-opus-4-6', 'claude opus 4.6', 'opus 4.6', 'opus'] },
  { instanceId: 'pi:openai', entry: 'OpenAI', model: 'gpt-5', label: 'GPT-5', efforts: [], credential: 'api_key', names: ['gpt-5', 'gpt'] },
  { instanceId: 'pi:openai', entry: 'OpenAI', model: 'gpt-5-mini', label: 'GPT-5 mini', efforts: [], credential: 'api_key', names: ['gpt-5-mini', 'gpt', 'mini'] },
  { instanceId: 'pi:openai', entry: 'OpenAI', model: 'default', label: 'Default', efforts: [], credential: 'api_key', names: ['default'] }
]
const ON_SUB = { instanceId: 'claude', model: 'claude-opus-4-6', credential: 'subscription' }
const ON_KEY = { instanceId: 'pi:key', model: 'claude-opus-4-6', credential: 'api_key' }
const ROWS_ON_SUB: BotModelSlots = { talk: ON_SUB, work: ON_SUB } as BotModelSlots

function fakeBots(lane: BotLane = 'chat', options: { owner?: string; changes?: boolean; rows?: BotModelSlots; choices?: BotModelOption[]; work?: Partial<BotToolHost['work']>; cards?: boolean; profile?: BotProfileFacts } = {}) {
  const schedules: Array<{ scheduleId: string; when: BotSchedule['when']; prompt: string; label: string; from?: string }> = []
  const wakes: Array<{ from: string; input: Parameters<NonNullable<BotToolHost['wakes']>['add']>[2] }> = []
  const watched: Array<{ from: string; input: Parameters<NonNullable<BotToolHost['watchers']>['start']>[2] }> = []
  const profiles: Array<{ name?: string; description?: string; look?: Record<string, string> }> = []
  const models: Array<{ scope: 'now' | 'always'; choice: BotModelChange }> = []
  const works: Array<{ title: string; brief: string; key: string }> = []
  const host = {
    // The owner's message the chat turn holds.
    ownerWords: () => options.owner ?? 'Please use Opus 4.6 from now on',
    rows: () => options.rows ?? ROWS_ON_SUB,
    activationOf: (threadId) => (threadId === 'home' ? { botId: 'b1', activationId: 'a1', lane, memoryLane: lane } : undefined),
    schedules: {
      add: (_botId, s, from) => {
        const entry = { scheduleId: `s${schedules.length + 1}`, ...s, label: botScheduleLabel(s.when), ...(options.cards && from ? { from } : {}) }
        schedules.push(entry)
        return { scheduleId: entry.scheduleId, label: entry.label, ...(options.cards && from ? { card: true as const } : {}) }
      },
      remove: (_botId, scheduleId) => {
        const at = schedules.findIndex((entry) => entry.scheduleId === scheduleId)
        if (at < 0) return false
        schedules.splice(at, 1)
        return true
      },
      list: () => schedules.map((entry) => ({ scheduleId: entry.scheduleId, label: entry.label, nextAt: '2026-11-09T09:00:00.000Z' }))
    },
    setProfile: (_botId, p) => {
      profiles.push(p)
    },
    ...(options.profile ? { profile: () => options.profile! } : {}),
    setModel: (_botId, _activationId, scope, choice) => {
      models.push({ scope, choice })
      return { changed: options.changes ?? true }
    },
    watchers: {
      start: (_botId, from, input) => {
        const problem = input.match ? watcherMatchProblem(input.match) : undefined
        if (problem) throw new Error(problem)
        // A retry under the key of a call already made starts nothing (the engine's receipt).
        const first = watched.findIndex((entry) => entry.input.requestKey === input.requestKey)
        if (input.requestKey && first >= 0) return { watcherId: `rem_w${first + 1}`, until: '2026-11-08T10:00:00.000Z', replayed: true }
        watched.push({ from, input })
        return { watcherId: `rem_w${watched.length}`, until: '2026-11-08T10:00:00.000Z' }
      },
      list: () => watched.map((entry, index) => ({ id: `rem_w${index + 1}`, title: entry.input.title ?? 'x', command: entry.input.command, startedAt: '2026-11-08T09:00:00.000Z', until: '2026-11-08T10:00:00.000Z' })),
      stop: (_botId, watcherId) => watcherId === 'rem_w1',
      // An ended command's whole output: 300 lines, of which 1,000 fell out before them.
      output: (_botId, watcherId) => watcherId === 'rem_w1'
        ? { id: 'rem_w1', title: 'Nightly', command: 'gh run watch 123', startedAt: '2026-11-08T09:00:00.000Z', end: { kind: 'exit' as const, code: 1 }, endedAt: '2026-11-08T09:30:00.000Z', output: Array.from({ length: 300 }, (_, i) => `\u001b[32mjob ${1001 + i}\u001b[0m`).join('\n'), droppedLines: 1_000 }
        : undefined
    },
    wakes: {
      wait: async (_botId, from, input) => {
        wakes.push({ from, input })
        return { wakeId: 'wait1', dueAt: input.dueAt ?? '2026-11-08T09:00:00.000Z', label: '' }
      },
      add: async (_botId, from, input) => {
        wakes.push({ from, input })
        return { wakeId: `w${wakes.length}`, dueAt: input.dueAt ?? '2026-11-08T09:00:00.000Z', label: input.event?.kind === 'pr' ? `when ${input.event.repo}#${input.event.number} merges` : input.event ? 'when "Fix login" finishes' : '' }
      }
    },
    work: {
      start: async (_botId, _from, input) => {
        works.push(input)
        return { workId: 'w1', status: 'started' as const, ahead: [] }
      },
      list: () => ({ now: [], recent: [] }),
      stop: async () => 'stopped' as const,
      note: () => 'noted' as const,
      ...options.work
    }
  } as BotToolHost
  const activity = createBotActivitySink({ emit: () => {} })
  const deps: BotAppToolDeps = { host, activity, models: { pickable: async () => options.choices ?? CHOICES } }
  const tools = new Map(botTools(() => deps).map((tool) => [tool.name, tool]))
  const ctx = (threadId = 'home', activationId = 'a1', appTools: readonly string[] = []): ToolCallContext => ({
    caller: { threadId, runId: 'r1', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: { role: 'activation', activationId, appTools: new Set(appTools), tools: new Set(lane === 'run' ? ['shell'] : []), check: () => ({ ok: true }), sandbox: { policy: { kind: 'open', revision: 1 }, computer: 'this computer', runner: async () => ({ kind: 'open', revision: 1 }) } } as unknown as BotAuthority } as ToolCallContext['turn'],
    toolCallId: 'call-1',
    signal: new AbortController().signal,
    transport: 'mcp'
  })
  const call = async (name: string, args: Record<string, unknown>, context = ctx()) => {
    const outcome = await (tools.get(name) as MousseTool).handler(args, context)
    return { ...outcome, value: outcome.isError || !/^[[{]/.test(outcome.text) ? undefined : JSON.parse(outcome.text) }
  }
  return { schedules, profiles, models, works, wakes, watched, activity, call, ctx }
}

describe('schedule tools', () => {
  it('an unattended run can look at its schedules but not change them', async () => {
    const bots = fakeBots('run')
    expect(await bots.call('bot_schedule_add', { when: { kind: 'interval', minutes: 30 }, prompt: 'x' })).toMatchObject({ isError: true, text: expect.stringContaining('owner') })
    expect((await bots.call('bot_schedule_list', {})).value).toEqual({ schedules: [] })
  })

  it('acts only for the bot the engine names: another thread or activation is refused', async () => {
    const bots = fakeBots()
    expect(await bots.call('bot_schedule_list', {}, bots.ctx('other-thread'))).toMatchObject({ isError: true, text: 'Only a bot can use this.' })
    expect(await bots.call('bot_schedule_add', { when: { kind: 'interval', minutes: 30 }, prompt: 'x' }, bots.ctx('home', 'a2'))).toMatchObject({ isError: true })
    expect(bots.schedules).toEqual([])
  })
})

describe('use_model', () => {
  it('a run picks its own model for the rest of the run, among the offered ones; the rows for good stay the owner\'s', async () => {
    const bots = fakeBots('run')
    expect((await bots.call('use_model', { model: 'GPT-5 mini', scope: 'now' })).value).toEqual({ ok: true, scope: 'now' })
    expect(bots.models).toEqual([{ scope: 'now', choice: { pick: { instanceId: 'pi:openai', model: 'gpt-5-mini', credential: 'api_key' } } }])
    // The same model on two entries: its entry decides.
    expect(await bots.call('use_model', { model: 'Opus 4.6', scope: 'now' })).toMatchObject({ isError: true, text: expect.stringContaining('with its entry') })
    expect((await bots.call('use_model', { model: 'Anthropic API Claude Opus 4.6', scope: 'now' })).value).toEqual({ ok: true, scope: 'now' })
    expect(bots.models.at(-1)).toEqual({ scope: 'now', choice: { pick: { instanceId: 'pi:key', model: 'claude-opus-4-6', credential: 'api_key' } } })
    expect(await bots.call('use_model', { model: 'Gemini', scope: 'now' })).toMatchObject({ isError: true, text: expect.stringContaining('No model offered here') })
    expect(await bots.call('use_model', { model: 'GPT-5 mini', scope: 'always' })).toMatchObject({ isError: true, text: expect.stringContaining('Only the owner') })
    expect(bots.models).toHaveLength(2)
  })

  it('use_model with two entries offering the model: a bot on neither of them is refused, never moved to the paid key', async () => {
    const elsewhere = { instanceId: 'pi:openai', model: 'gpt-5' } as BotModelSlots['talk']
    const bots = fakeBots('chat', { rows: { talk: elsewhere, work: ON_KEY } as BotModelSlots })
    expect((await bots.call('use_model', { model: 'Opus 4.6', scope: 'always' })).value).toEqual({ ok: false, reason: USE_MODEL_REFUSED })
    // Work is on the API key already: it stays there.
    expect((await bots.call('use_model', { model: 'Opus 4.6', scope: 'always', for: 'work' })).value).toMatchObject({ ok: true })
    expect(bots.models).toEqual([{ scope: 'always', choice: { pick: ON_KEY, rows: 'work' } }])
    // On one entry only: it goes there.
    const one = fakeBots('chat', { owner: 'Use Haiku 4.5 for everything from now on', rows: { talk: elsewhere, work: elsewhere } as BotModelSlots })
    expect((await one.call('use_model', { model: 'haiku', scope: 'always' })).value).toMatchObject({ ok: true })
    expect(one.models[0]!.choice).toMatchObject({ pick: { instanceId: 'claude' }, rows: 'all' })
  })

  it('use_model always needs the model\'s full name in the owner\'s own message; a family word, a number or a generic word never does (#673)', async () => {
    // The owner asked to think harder; the bot reaches for a model on its own.
    const unasked = fakeBots('chat', { owner: 'Think harder about this from now on' })
    expect((await unasked.call('use_model', { model: 'Opus', scope: 'always' })).value).toEqual({ ok: false, reason: USE_MODEL_REFUSED })
    expect(unasked.models).toEqual([])
    // The owner gave the full name, in other words than the bot passed.
    for (const owner of ['Switch to Claude Opus 4.6 for good', 'use opus-4.6 from now on', 'Use Opus 4.6.', 'run claude-opus-4-6 always']) {
      const named = fakeBots('chat', { owner })
      expect((await named.call('use_model', { model: 'claude-opus-4-6', scope: 'always' })).value).toMatchObject({ ok: true })
    }
    // A family word alone is not enough for good, nor a word that only contains a name.
    for (const owner of ['Use Opus.', 'the opuscule please', 'switch to haiku from now on'])
      expect((await fakeBots('chat', { owner }).call('use_model', { model: 'opus', scope: 'always' })).value).toEqual({ ok: false, reason: USE_MODEL_REFUSED })
    // The bot's own words are never what is accepted: the owner named Haiku 4.5, the bot asks for Opus.
    expect((await fakeBots('chat', { owner: 'Use Haiku 4.5 from now on' }).call('use_model', { model: 'Opus 4.6', scope: 'always' })).value).toEqual({ ok: false, reason: USE_MODEL_REFUSED })
    // A longer name the owner said is that model, not the shorter one inside it.
    const mini = fakeBots('chat', { owner: 'use GPT-5 mini from now on' })
    expect((await mini.call('use_model', { model: 'gpt-5 mini', scope: 'always', for: 'talk' })).value).toMatchObject({ ok: true })
    expect(mini.models).toEqual([{ scope: 'always', choice: { pick: { instanceId: 'pi:openai', model: 'gpt-5-mini', credential: 'api_key' }, rows: 'talk' } }])
  })

  it('use_model now needs the owner to name the model: a family word counts only when it names one model on Talk\'s entry (#673)', async () => {
    // Talk is on the Claude subscription, which offers one Opus: "opus" is enough for this chat.
    const family = fakeBots('chat', { owner: 'try opus for this one' })
    expect((await family.call('use_model', { model: 'opus', scope: 'now' })).value).toEqual({ ok: true, scope: 'now' })
    expect(family.models).toEqual([{ scope: 'now', choice: { pick: { instanceId: 'claude', model: 'claude-opus-4-6', credential: 'subscription', account: 'acct-1' } } }])
    // No words for a model at all: refused, where before it needed none.
    expect((await fakeBots('chat', { owner: 'please think harder on this' }).call('use_model', { model: 'opus', scope: 'now' })).value).toEqual({ ok: false, reason: USE_MODEL_REFUSED })
    // A family word names two models on Talk's entry: refused.
    const two = fakeBots('chat', { owner: 'use gpt for this', rows: { talk: { instanceId: 'pi:openai', model: 'gpt-5' }, work: ON_SUB } as BotModelSlots })
    expect((await two.call('use_model', { model: 'gpt', scope: 'now' })).value).toEqual({ ok: false, reason: USE_MODEL_REFUSED })
  })
})

describe('work_start', () => {
  it('gives a piece of work its id as runId, and as workId for a bot that still calls work_note and work_stop by it', async () => {
    const bots = fakeBots('chat', { work: { list: () => SSD_SEARCH } })
    expect((await bots.call('work_start', { title: 'Research', brief: 'Compare three vacuums.' })).value).toMatchObject({ runId: 'w1', workId: 'w1' })
    expect((await bots.call('work_list', {})).value).toMatchObject({ now: [{ runId: 'w1', workId: 'w1', title: 'SSD search', status: standingWords({ is: 'waits', forOwner: true }, { time: String, day: String }) }] })
  })

  // The system text decides what a handoff says to the owner; the result once ordered [SILENT] against it.
  it('its result never orders silence or says a removed behaviour', async () => {
    const { note } = (await fakeBots('chat', { work: { list: () => SSD_SEARCH } }).call('work_start', { title: 'Research', brief: 'Compare three vacuums.' })).value as { note: string }
    expect(note).toBeTruthy()
    expect(note).not.toContain('[SILENT]')
    for (const gone of BOT_CHANGELOG.flatMap((entry) => entry.gone ?? [])) expect(note).not.toMatch(gone)
  })
})

/** The SSD search, waiting for its owner, as `work_list` lists it. */
const SSD_SEARCH = { now: [{ workId: 'w1', title: 'SSD search', status: 'paused' as const, standing: { is: 'waits' as const, forOwner: true as const }, startedAt: '2026-11-13T10:00:00.000Z', kind: 'work' as const }], recent: [] }

describe('wake', () => {
  it('work never sets one', async () => {
    const bots = fakeBots('run')
    expect(await bots.call('wake', { brief: 'x', inMinutes: 5 })).toMatchObject({ isError: true, text: expect.stringContaining('Only your chat') })
    expect(bots.wakes).toEqual([])
  })
})

describe('background commands', () => {
  // #1360: a run starts one (the engine checks its start, `BOT_TURN_KINDS`); stopping one stays the chat's.
  it('work hands a start to the engine, and never stops one', async () => {
    const bots = fakeBots('run')
    expect(await bots.call('watch_start', { command: 'make', brief: 'x' })).not.toMatchObject({ isError: true })
    expect(bots.watched.map((entry) => entry.input.command)).toEqual(['make'])
    expect(await bots.call('watch_stop', { watcherId: 'rem_w1' })).toMatchObject({ isError: true, text: expect.stringContaining('Only your chat') })
  })

  it("held, it joins the bot's own sandbox network; one that can't start leaves it a network of its own", async () => {
    const bots = fakeBots()
    const held = { kind: 'held' as const, revision: 2, network: { kind: 'blocked' as const } }
    const withNetwork = (localNetwork: () => Promise<{ enter: string[] } | undefined>, toolCallId: string) => {
      const context = bots.ctx()
      const bot = context.turn!.bot!
      return { ...context, toolCallId, turn: { ...context.turn!, bot: { ...bot, sandbox: { ...bot.sandbox, runner: async () => held, localNetwork } } as unknown as BotAuthority } }
    }
    await bots.call('watch_start', { command: 'npm run dev', brief: 'x' }, withNetwork(async () => ({ enter: ['/usr/bin/nsenter', '--'] }), 'call-joined'))
    expect(bots.watched.at(-1)!.input).toMatchObject({ sandbox: held, local: { enter: ['/usr/bin/nsenter', '--'] } })
    await bots.call('watch_start', { command: 'npm run dev', brief: 'x' }, withNetwork(async () => { throw new Error('no relay') }, 'call-own'))
    expect(bots.watched.at(-1)!.input).not.toHaveProperty('local')
  })
})

it('page-check schedules reject say and invalid URLs before saving, and keep the page setting', async () => {
  const bots = fakeBots()
  for (const onlyIfChanged of [{url:'file:///etc/passwd'},{url:'https://u:p@example.com'},{url:'https://example.com',contains:'x'.repeat(201)}]) {
    expect((await bots.call('bot_schedule_add',{when:{kind:'interval',minutes:15},prompt:'Watch tickets',onlyIfChanged})).isError).toBe(true)
  }
  expect((await bots.call('bot_schedule_add',{when:{kind:'interval',minutes:15},say:'Hi',onlyIfChanged:{url:'https://example.com'}})).isError).toBe(true)
  const result=await bots.call('bot_schedule_add',{when:{kind:'interval',minutes:15},prompt:'Watch tickets',onlyIfChanged:{url:'https://example.com',contains:'tickets'}})
  expect(result.isError).toBeFalsy()
  expect(bots.schedules[0]).toMatchObject({onlyIfChanged:{url:'https://example.com',contains:'tickets'}})
})

it('accepts the exact flattened let-alone request Codex sent in the live trial', async () => {
  const tools = botTools()
  const tool = tools.find(t => t.name === 'permission_ask')!
  let permission: unknown
  const ctx = fakeBots().ctx()
  ctx.turn.bot!.escalate = request => { permission = request.permission; return 'Asked' }
  const result = await tool.handler({ ask: 'let_alone', scheduleId: 's-67020d90', serverId: 'trial-drive.9be4eb770a', tool: 'upload_file', reason: 'Let it do that without asking.' }, ctx)
  expect(result.text).toBe('Asked')
  expect(permission).toEqual({ ask: 'let_alone', scheduleId: 's-67020d90', serverId: 'trial-drive.9be4eb770a', tool: 'upload_file' })
})
