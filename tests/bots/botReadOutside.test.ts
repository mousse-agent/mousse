import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { createProfileBotMemory } from '../../src/mms/bots/memory/profileMemory'
import { createBotMemoryAdmin } from '../../src/mms/bots/memory/admin'
import type { BotSituation } from '../../src/mms/bots/memory/contextPack'
import { MmsProfileServices } from '../../src/mms/MmsProfileServices'
import { createBotJournal } from '../../src/mms/bots/memory/capture'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { botMemoryTools } from '../../src/mms/run/mcp/appTools/botMemory'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botSetting } from '../../src/shared/bots/personal/mousseSettings'
import { BOT_ASK_NOT_YET_TEXT } from '../../src/mms/bots/activation/BotEngine'
import { getDefaultSettings } from '../../src/shared/settings'
import { appTurn } from '../run/appToolsFixture'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

/**
 * Mousse keeps track of whether something from outside has reached a turn (`bot_activations.read_outside`). While
 * nothing has, a saved password is looked up at once, and a change of Mousse's settings is made at once. After it, each
 * waits for one tap and the turn goes on. A send waits for Send either way.
 *
 * Inputs:
 * - What a turn reads: a web page, a file, a command's output, a connected tool's answer, a remembered web result, a
 *   command Codex runs without asking first, a consult, a picture given with the message, another bot's message its
 *   memory pack hands it, in a running conversation or a full pack each turn; and what brings nothing: its own memory, a file it writes.
 * - Where a pack can carry another bot's or a thread's words: the recent chat, the summary's lines, a digest, the lines that
 *   stand in for one after a Forget, open items, a reaction, a run's reports; in a chat turn's update, a new conversation's
 *   pack, work's and a scheduled run's.
 * - What starts it: the owner's message, a schedule, work, another bot's message, a webhook request
 *   (botMemoryTurnRights.test.ts, botOwnerBotMessages.test.ts and botJobs.test.ts have each start).
 * - What it leaves to run later: a wake, work, a schedule, set before and after it read something.
 * - The owner's answer: Allow, Not now; a second lookup of the same entry and of another one; an entry replaced or
 *   forgotten while the card waits, and after Allow. For settings: the same changes in another order, fewer, more, others,
 *   ones no bot makes, ones too long for the card, and the same once more after they were made. A model by its name
 *   alone. The first message of a new bot, for both.
 */

let f: BotFixture
afterEach(() => f?.close())

type Turn = Awaited<ReturnType<typeof start>>
/** What another bot, a thread and a thread's title say, and what tells that a line is about one of them. */
const WORDS = /quartz|marble|basalt|gneiss/i
const OTHERS = /quartz|marble|basalt|gneiss|from bot|from a thread|something outside/i
/** The situation as the service gives it to the packs. */
const BOT_SITUATION = (MmsProfileServices.prototype as unknown as { botSituation(this: unknown, botId: string, activationId?: string): BotSituation }).botSituation
const app = (tool: string, args: Record<string, unknown> = {}): NormalisedCall => ({ kind: 'app', tool, args })
const WEB = app('web_fetch', { url: 'https://example.com/reviews' })
const PASSWORD = 'ABCD1234', PIN = '9 1 7 3'

async function setup() {
  f = botFixture()
  const settings = getDefaultSettings()
  settings.experimental.botAsksFirstOff = false
  f.host.settings = { get: () => settings, set: () => undefined } as never
  const sent: unknown[] = []
  const tool = (name: string, readOnlyHint: boolean) => ({ configRevision: 'r1', toolName: name, readOnlyHint, providerName: `mail_${name}`, inputSchema: { type: 'object', properties: {} }, installationId: 'mail', serverId: 'mail', serverName: 'Mail' })
  const server = { installationId: 'mail', serverName: 'Mail', configDigest: 'c1', failing: false, tools: [tool('send', false), tool('read', true)] }
  const mcp = new BotMcp({
    enabled: () => true,
    catalog: { ensure: async () => undefined, listing: () => server.tools.map((d) => ({ ...d, name: `Mail__${d.toolName}` })), servers: () => [server] },
    // As `McpManager` does: the pin's last check runs right before the call is sent.
    manager: { callTool: vi.fn(async (name: string, args: unknown, _project?: unknown, _signal?: unknown, _actor?: unknown, pin?: { assertDispatchActive?: () => void }) => {
      pin?.assertDispatchActive?.()
      if (name.includes('send')) sent.push(args)
      return { content: [{ type: 'text' as const, text: 'delivered' }] }
    }) }
  } as never)
  f.host.mcp = mcp
  const store = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now })
  f.host.memory = createBotMemoryAdmin({ store })
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const grant = f.store.activeGrant(botId)!
  const manifest = { ...grant.manifest, mcp: [{ serverId: 'mail', tool: 'send', level: 'asks_first' as const }, { serverId: 'mail', tool: 'read' }] }
  f.store.approve(botId, botManifestDigest(manifest), manifest)
  store.save(botId, { lane: 'chat', kind: 'owner', text: 'Statement PDFs', secret: PASSWORD })
  store.save(botId, { lane: 'chat', kind: 'owner', text: 'Garage door', secret: PIN })

  let n = 0
  /** The owner writes, and the turn that answers starts. */
  const says = async (text = 'Do it.') => {
    await f.bots.service.chatSend({ botId, text, clientRequestId: `m${++n}` })
    await flush()
    return start(f, f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('chat:'))!.id)
  }
  const call = (turn: Turn, name: string, args: Record<string, unknown> = { to: `${++n}@example.test` }) =>
    callForBot({ bot: turn.prepared.authority, mcp, name: `Mail__${name}`, args, toolCallId: `c${++n}`, signal: new AbortController().signal })
  const memoryRead = botMemoryTools({ activationOf: (id) => f.bots.tools.activationOf(id), memory: store }).find((t) => t.name === 'memory_read')!
  /** `memory_read` as a runtime makes it: checked, then run. What came back, or `asks` when it waits for the owner. */
  const looksUp = async (turn: Turn, ref: string) => {
    const decided = turn.prepared.authority.check(app('memory_read', { ref }))
    return decided.ok ? reads(turn, ref) : decided.wall ? 'asks' : decided.refused!.text
  }
  const reads = async (turn: Turn, ref: string) => {
    const { threadId, runId } = turn.payload
    return (await memoryRead.handler({ ref, before: 0, after: 0 }, {
      caller: { threadId, runId, provider: 'pi', accessLevel: 'lineage' }, turn: { turnToken: 't', ...appTurn({ threadId, runId, bot: turn.prepared.authority }) },
      toolCallId: 'c', signal: new AbortController().signal, transport: 'mcp'
    })).text
  }
  /** The owner taps an answer on the one open card (`shown` looks at it first), and the turn goes on. */
  const taps = async (turn: Turn, answer: 'allow' | 'not_now', shown?: () => void) => {
    await finish(f, turn.payload, 'interrupted', { text: 'One moment.', outcome: { interruptedBy: 'bot_wall' } })
    const [ask, ...more] = f.store.openAsks(botId)
    expect(more).toEqual([])
    shown?.()
    await f.bots.service.answer(botId, ask!.id, answer)
    await flush()
    const id = turn.payload.activationId
    return start(f, id, f.store.lastMainDispatch(id)!.n)
  }
  /** A run the owner's own words began: one a schedule of theirs starts, or work their message hands out. */
  const run = async (kind: 'schedule' | 'work') => {
    if (kind === 'work') {
      const talk = await says()
      const { workId } = await f.bots.tools.work.start(botId, talk.payload.activationId, { title: 'Statement', brief: 'Open it', key: 'k' })
      await finish(f, talk.payload)
      return start(f, workId)
    }
    f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Open the statement.' }, 'owner')
    f.clock.now += 61 * 60_000
    return start(f, (await f.tickSchedules()).inserted[0]!)
  }
  return { botId, store, sent, says, call, looksUp, reads, taps, run }
}
const mark = (turn: Turn) => f.store.activation(turn.payload.activationId)!.readOutside
const held = 'This call is held for your owner. End your turn now.'

describe('a password lookup', () => {
  it('needs no tap in a turn that read nothing from outside', async () => {
    const t = await setup()
    const turn = await t.says()
    expect(turn.prepared.authority.check(app('memory_search', { query: 'statement' }))).toEqual({ ok: true })
    expect(await t.looksUp(turn, 'm1')).toContain(PASSWORD)
    expect(f.store.openAsks(t.botId)).toEqual([])
  })

  it('waits for one tap after the turn read a web page, and Allow gives that password for the rest of the turn', async () => {
    const t = await setup()
    const turn = await t.says()
    expect(turn.prepared.authority.check(WEB)).toEqual({ ok: true })
    expect(await t.looksUp(turn, 'm1')).toBe('asks')
    const on = await t.taps(turn, 'allow')
    // The card says which one, never the password.
    const chat = JSON.stringify(f.bots.service.chatList(t.botId))
    expect(chat).toContain('Statement PDFs')
    expect(chat).not.toContain(PASSWORD)
    expect(on.payload.activationId).toBe(turn.payload.activationId)
    expect(f.store.lastMainDispatch(on.payload.activationId)!.prompt.text).toContain('memory_read m1')
    expect(await t.looksUp(on, 'm1')).toContain(PASSWORD)
    expect(await t.looksUp(on, 'm1')).toContain(PASSWORD)
    // Only the one on the card.
    expect(await t.looksUp(on, 'm2')).toBe('asks')
    expect(await t.reads(on, 'm2')).not.toContain(PIN)
  })

  it('stays hidden after Not now, and the next turn is asked about afresh', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    expect(await t.looksUp(turn, 'm1')).toBe('asks')
    const on = await t.taps(turn, 'not_now')
    const again = await t.looksUp(on, 'm1')
    expect(again).not.toBe('asks')
    expect(again).not.toContain(PASSWORD)
    await finish(f, on.payload)
    const next = await t.says('Try again.')
    expect(await t.looksUp(next, 'm1')).toContain(PASSWORD)
  })

  it('that was allowed in one turn waits for a tap again in the next one that read something', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    await t.looksUp(turn, 'm1')
    await finish(f, (await t.taps(turn, 'allow')).payload)
    const next = await t.says('Once more.')
    next.prepared.authority.check(WEB)
    expect(await t.looksUp(next, 'm1')).toBe('asks')
  })

  it.each(['while its card waits', 'after Allow'])('gives the password an allowed entry keeps now, never the one it kept before, when it is replaced %s', async (when) => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    expect(await t.looksUp(turn, 'm1')).toBe('asks')
    const replaces = () => t.store.save(t.botId, { lane: 'chat', kind: 'owner', text: 'Statement PDFs, new', secret: 'EFGH5678', replaces: 'm1' })
    if (when === 'while its card waits') replaces()
    const on = await t.taps(turn, 'allow')
    if (when === 'after Allow') replaces()
    // By any ref of it, with no second card.
    for (const ref of ['m1', 'm1v2']) {
      const text = await t.looksUp(on, ref)
      expect(text).toContain('EFGH5678')
      expect(text).not.toContain(PASSWORD)
    }
    expect(f.store.openAsks(t.botId)).toEqual([])
    expect(JSON.stringify(f.bots.service.chatList(t.botId))).not.toContain('EFGH5678')
  })

  it('gives an older version\'s password to no turn that read something, with no card once the entry keeps none', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    expect(await t.looksUp(turn, 'm1')).toBe('asks')
    const on = await t.taps(turn, 'allow')
    // Its words go on in another entry.
    const kept = t.store.save(t.botId, { lane: 'chat', kind: 'owner', text: 'Statement and tax PDFs', secret: 'EFGH5678', merges: ['m1'] })
    expect(kept).not.toHaveProperty('error')
    expect(await t.looksUp(on, 'm1')).not.toMatch(/ABCD1234|EFGH5678|^asks$/)
  })

  it('goes on without it when the entry was forgotten while its card waits', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    expect(await t.looksUp(turn, 'm1')).toBe('asks')
    f.host.memory!.forget(t.botId, 'm1')
    expect(JSON.stringify(f.bots.service.chatList(t.botId))).not.toContain('Statement PDFs')
    const text = await t.looksUp(await t.taps(turn, 'allow'), 'm1')
    expect(text).toContain('[removed at your request]')
    expect(text).not.toContain(PASSWORD)
  })

  it('asks about nothing but an entry that keeps one', async () => {
    const t = await setup()
    t.store.save(t.botId, { lane: 'chat', kind: 'owner', text: 'Vegetarian.' })
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    expect(await t.looksUp(turn, 'm3')).toContain('Vegetarian.')
    expect(f.store.openAsks(t.botId)).toEqual([])
  })

  it.each(['schedule', 'work'] as const)('waits and goes on in a %s run too', async (kind) => {
    const t = await setup()
    const run = await t.run(kind)
    expect(await t.looksUp(run, 'm2')).toContain(PIN)
    run.prepared.authority.check(WEB)
    expect(await t.looksUp(run, 'm1')).toBe('asks')
    expect(await t.looksUp(await t.taps(run, 'allow'), 'm1')).toContain(PASSWORD)
  })

  it('gives a turn a webhook request started nothing, with no card, and neither the wake it sets nor that of a command it left running', async () => {
    const t = await setup()
    const { scheduleId } = f.bots.addSchedule(t.botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Read the request.' }, 'owner')
    const begun = f.bots.runScheduledOccurrence({ botId: t.botId, scheduleId, prompt: 'Read the request.', ownerBegan: true, occurrenceAt: f.store.now(), occurrenceKey: 'webhook:delivery-1' })
    if (begun.kind !== 'started') throw new Error(begun.kind)
    await flush()
    const run = await start(f, begun.activationId)
    const denied = async (turn: Turn) => {
      const text = await t.looksUp(turn, 'm1')
      expect(text).toContain('Statement PDFs')
      expect(text).not.toContain(PASSWORD)
      expect(f.store.openAsks(t.botId)).toEqual([])
    }
    await denied(run)
    await finish(f, run.payload)
    // What its run told another bot, whose turn sets the wake: only a chat sets one.
    const told = 'act_told'
    f.store.db.transaction(() => { f.bots.queueChatInTx(t.botId, 'botmsg:b1:m1', 'Look at the request.', told, undefined, { starter: 'local', webhookRooted: true }) })
    await f.bots.startQueuedChat(t.botId, told)
    await flush()
    const chat = await start(f, told)
    await denied(chat)
    const dueAt = new Date(f.clock.now + 20 * 60_000).toISOString()
    const { wakeId } = await f.bots.tools.wakes!.add(t.botId, told, { brief: 'Look again.', dueAt })
    // As `watch_start` keeps it: which turn started the command, and no mark of its own.
    f.store.insertReminder({ starter: 'local', id: 'rem_command', botId: t.botId, dueAt, text: 'Say how it went.', work: null, replyTo: null, createdAt: f.store.now(), wake: true, event: { kind: 'watcher', title: 'Build', command: 'make', startedBy: told, minutes: 10 } })
    await finish(f, chat.payload)
    f.clock.now += 20 * 60_000
    await f.bots.deliverDueReminders()
    await flush()
    // Both are due at once: one runs after the other, in either order.
    const ran: string[] = []
    while (ran.length < 2) {
      const row = f.store.laneActivations(t.botId, 'chat', ['running'])[0]!
      ran.push(row.idempotencyKey)
      const woken = await start(f, row.id)
      await denied(woken)
      await expect(f.bots.tools.work.start(t.botId, row.id, { title: 'Look', brief: 'Look', key: row.id })).rejects.toThrow("can't hand out work")
      await finish(f, woken.payload)
      await flush()
    }
    expect(ran.sort()).toEqual([`wake:${wakeId}`, 'wake:rem_command'].sort())
  })

  it('runs a webhook request\'s chain apart from other notices, its held call\'s result and its question\'s default too, which get no password and hand out no work', async () => {
    const t = await setup()
    const told = async (id: string, rooted: boolean) => {
      f.store.db.transaction(() => { f.bots.queueChatInTx(t.botId, `botmsg:b1:${id}`, `Look at ${id}.`, id, undefined, rooted ? { starter: 'local', webhookRooted: true } : { starter: 'local' }) })
      await f.bots.startQueuedChat(t.botId, id)
      await flush()
    }
    const denied = async (turn: Turn) => {
      expect(f.bots.tools.webhookRun!(turn.payload.runId)).toBe(true)
      await expect(f.bots.tools.work.start(t.botId, turn.payload.activationId, { title: 'Look', brief: 'Look', key: turn.payload.activationId })).rejects.toThrow("can't hand out work")
      expect(await t.looksUp(turn, 'm1')).not.toContain(PASSWORD)
      expect(f.store.openAsks(t.botId)).toEqual([])
    }
    const running = () => f.store.laneActivations(t.botId, 'chat', ['running'])[0]!
    await told('act_a', true)
    const chat = await start(f, 'act_a')
    await told('act_plain', false)
    await told('act_b', true)
    const { questionIds = [] } = f.bots.tools.questions!.ask(t.botId, 'act_a', [{ spec: { question: 'Which?', choices: [{ label: 'A' }, { label: 'B' }], other: true }, follow: { kind: 'default', default: 'A', afterMs: 1_800_000 } }])
    expect((await t.call(chat, 'send')).text).toBe(held)
    await finish(f, chat.payload, 'completed', { text: 'I asked.' })
    await flush()
    // The ordinary one runs alone, and so does the other webhook one.
    const plain = await start(f, 'act_plain')
    expect(f.store.dispatch('act_plain', 1)!.prompt.merged ?? []).toEqual([])
    await finish(f, plain.payload)
    await flush()
    await finish(f, (await start(f, 'act_b')).payload)
    await flush()
    const action = f.bots.actions.forWork('act_a')!
    await f.bots.actions.answer({ actionId: action.id, digest: action.args_digest, answer: 'send' })
    await flush()
    expect(running().idempotencyKey).toBe(`action:${action.id}`)
    const result = await start(f, running().id)
    await denied(result)
    await finish(f, result.payload)
    await f.bots.skipQuestion(t.botId, questionIds[0]!, 'local')
    await flush()
    expect(running().idempotencyKey).toBe(`question:${questionIds[0]}:default`)
    await denied(await start(f, running().id))
  })
})

describe('a change of Mousse\'s settings', () => {
  const change = (changes: unknown) => app('settings_set', { changes })
  /** What the call gets: it runs, it waits for the owner, or it is refused with these words. */
  const asked = (turn: Turn, changes: unknown) => {
    const decided = turn.prepared.authority.check(change(changes))
    return decided.ok ? 'runs' : decided.wall ? 'asks' : decided.refused!.text
  }
  const card = (botId: string) => f.bots.service.chatList(botId).messages.flatMap((message) => (message.ask ? [message.ask] : [])).at(-1)!
  const FAST = { 'appearance.animationSpeed': 'fast', 'pill.toastSeconds': 5 }

  it('needs no tap in a turn that read nothing from outside, reading them first or not', async () => {
    const t = await setup()
    const turn = await t.says()
    expect(turn.prepared.authority.check(app('settings_read'))).toEqual({ ok: true })
    expect(asked(turn, FAST)).toBe('runs')
    expect(mark(turn)).toBe(false)
    expect(f.store.openAsks(t.botId)).toEqual([])
  })

  it('waits for one tap after the turn read a web page: the card says what changes, and Allow lets the turn make those changes alone', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    expect(turn.prepared.authority.check(app('settings_read'))).toEqual({ ok: true })
    expect(asked(turn, FAST)).toBe('asks')
    const on = await t.taps(turn, 'allow', () => {
      expect(f.bots.service.askKind(t.botId, f.store.openAsks(t.botId)[0]!.id)).toBe('permission')
      expect(card(t.botId)).toMatchObject({
        title: "change Mousse's settings", kind: 'permission', status: 'open', noteShown: true,
        note: 'Animation speed: fast. Seconds a reply stays above the pill: 5. It has read something from outside in this turn, so it asks first.'
      })
      expect(card(t.botId)).not.toHaveProperty('details')
    })
    expect(card(t.botId)).toMatchObject({ status: 'allowed', allowedOnce: true })
    const { text } = f.store.lastMainDispatch(on.payload.activationId)!.prompt
    expect(text).toContain('Call settings_set with the same changes again: {"appearance.animationSpeed":"fast","pill.toastSeconds":5}.')
    // The same changes in another order are the same.
    expect(asked(on, { 'pill.toastSeconds': 5, 'appearance.animationSpeed': 'fast' })).toBe('runs')
    expect(asked(on, { ...FAST, 'pill.toastSeconds': 6 })).toBe('asks')
  })

  it.each([['one of the two', { 'pill.toastSeconds': 5 }], ['one more', { ...FAST, 'appearance.renderMath': false }]])('asks again for %s', async (_name, changes) => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    asked(turn, FAST)
    expect(asked(await t.taps(turn, 'allow'), changes)).toBe('asks')
  })

  it('is not made after Not now, and what was allowed in one turn waits for a tap again in the next one that read something', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    asked(turn, FAST)
    const on = await t.taps(turn, 'not_now')
    expect(asked(on, FAST)).not.toMatch(/^(runs|asks)$/)
    expect(asked(on, { 'appearance.renderMath': false })).toBe('asks')
    await finish(f, (await t.taps(on, 'allow')).payload)
    const next = await t.says('Once more.')
    next.prepared.authority.check(WEB)
    expect(asked(next, { 'appearance.renderMath': false })).toBe('asks')
  })

  it('is one save for one Allow: made, the same changes wait again', async () => {
    const t = await setup()
    const turn = await t.says()
    const id = turn.payload.activationId
    const line = (turnId = id) => f.bots.tools.settingsChanged!(turnId, [{ setting: { ...botSetting('appearance.renderMath')!, kind: { type: 'switch' } }, from: true, to: false }], { 'appearance.renderMath': { from: true, to: false } })
    // One made before it read anything uses up no Allow.
    line()
    f.clock.now += 1000
    turn.prepared.authority.check(WEB)
    asked(turn, FAST)
    const on = await t.taps(turn, 'allow')
    // Looking twice at a call before it is made, a save that failed, or a change another turn made uses up nothing either.
    line(f.store.listActivations(t.botId).find((row) => row.id !== id)!.id)
    expect([asked(on, FAST), asked(on, FAST)]).toEqual(['runs', 'runs'])
    line()
    expect(asked(on, FAST)).toBe('asks')
    f.clock.now += 1000
    expect(asked(await t.taps(on, 'allow'), FAST)).toBe('runs')
  })

  it('is looked at again as it is saved: what the turn read, or a save of the same Allow, since the call began', async () => {
    const t = await setup()
    const turn = await t.says()
    const held = (on: Turn, changes: unknown = FAST) => f.bots.tools.settingsHeld!(on.payload.activationId, changes)
    expect(asked(turn, FAST)).toBe('runs')
    expect(held(turn)).toBeUndefined()
    turn.prepared.authority.check(WEB)
    const again = "Nothing was changed: this needs your owner's OK now. Call settings_set again to ask for it."
    expect(held(turn)).toBe(again)
    expect(held(turn, { 'title.model': 'opus' })).toBe('Give the model as {instanceId, model}, by their ids from model_list. Nothing was changed.')
    expect(f.store.openAsks(t.botId)).toEqual([])
    asked(turn, FAST)
    const on = await t.taps(turn, 'allow')
    // Two calls begun together on one Allow: the second finds it used.
    expect([asked(on, FAST), asked(on, FAST), held(on)]).toEqual(['runs', 'runs', undefined])
    f.bots.tools.settingsChanged!(on.payload.activationId, [{ setting: { ...botSetting('appearance.renderMath')!, kind: { type: 'switch' } }, from: true, to: false }], { 'appearance.renderMath': { from: true, to: false } })
    expect(held(on)).toBe(again)
  })

  it('takes a model by its entry and id, so the card names the account it runs on', async () => {
    const t = await setup()
    const turn = await t.says()
    expect(asked(turn, { 'provider.model': 'opus' })).toBe('runs')
    turn.prepared.authority.check(WEB)
    for (const id of ['provider.model', 'title.model', 'botModel.model']) expect(asked(turn, { ...FAST, [id]: 'opus' }), id).toBe('Give the model as {instanceId, model}, by their ids from model_list. Nothing was changed.')
    expect(f.store.openAsks(t.botId)).toEqual([])
    expect(asked(turn, { 'title.model': 'first line only', 'botModel.model': 'automatic', 'provider.model': { instanceId: 'claude', model: 'opus' } })).toBe('asks')
  })

  it('and a password lookup are refused, with no card, in a new bot\'s first message, which starts from no message of the owner\'s', async () => {
    const t = await setup()
    const { botId, firstActivation } = await createBot(f)
    await flush()
    const first = await start(f, firstActivation)
    expect(asked(first, FAST)).toBe(BOT_ASK_NOT_YET_TEXT)
    const saved = t.store.save(botId, { lane: 'chat', kind: 'owner', text: 'Wifi', secret: PASSWORD })
    expect(first.prepared.authority.check(app('memory_read', { ref: (saved as { ref: string }).ref })).refused?.text).toBe(BOT_ASK_NOT_YET_TEXT)
    expect(f.store.openAsks(botId)).toEqual([])
  })

  it('shows a long one cut short, with the whole of it a tap away', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    const prefix = `${'team-'.repeat(19)}end/`
    expect(asked(turn, { 'appearance.renderMath': false, 'appearance.replyPacing': false, 'appearance.replyPreviews': false, 'branches.prefix': prefix, 'provider.model': { instanceId: 'claude', model: 'opus', effort: 'high' } })).toBe('asks')
    await finish(f, turn.payload, 'interrupted', { text: 'One moment.', outcome: { interruptedBy: 'bot_wall' } })
    const { note, details } = card(t.botId)
    expect(note).toMatch(/^Render math: off\. Replies by paragraph: off\. Reply previews: off\. Branch prefix: team-.{60,100}It has read something from outside in this turn, so it asks first\.$/)
    expect(note).not.toContain('end/')
    expect(details).toEqual({ summary: '5 settings', items: ['Render math: off', 'Replies by paragraph: off', 'Reply previews: off', `Branch prefix: ${prefix}`, expect.stringMatching(/^Default model: .*opus.*, high/i)] })
  })

  it('makes no card for changes the tool refuses anyway', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    for (const changes of [{ 'permissions.defaultMode': 'full' }, { 'appearance.acrylic': 'off' }, {}, undefined]) expect(asked(turn, changes)).toBe('runs')
    expect(f.store.openAsks(t.botId)).toEqual([])
  })

  it.each(['schedule', 'work'] as const)('waits and goes on in a %s run too', async (kind) => {
    const t = await setup()
    const run = await t.run(kind)
    expect(asked(run, FAST)).toBe('runs')
    run.prepared.authority.check(WEB)
    expect(asked(run, FAST)).toBe('asks')
    expect(asked(await t.taps(run, 'allow'), FAST)).toBe('runs')
  })

  it('has no card in a run a webhook request started, which the tool refuses (botWebhookRuns.test.ts)', async () => {
    const t = await setup()
    const { scheduleId } = f.bots.addSchedule(t.botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Read the request.' }, 'owner')
    const begun = f.bots.runScheduledOccurrence({ botId: t.botId, scheduleId, prompt: 'Read the request.', ownerBegan: true, occurrenceAt: f.store.now(), occurrenceKey: 'webhook:delivery-1' })
    if (begun.kind !== 'started') throw new Error(begun.kind)
    await flush()
    const run = await start(f, begun.activationId)
    expect(asked(run, FAST)).toBe('runs')
    expect(f.store.openAsks(t.botId)).toEqual([])
  })
})

describe('a send', () => {
  // botActions.test.ts has the card, its answer and the other kinds of turn, none of which know of the mark.
  it.each([false, true])('waits for Send in a turn the owner\'s message started, whether it read something from outside or not (read: %s)', async (reads) => {
    const t = await setup()
    const turn = await t.says('Mail Sam.')
    if (reads) turn.prepared.authority.check(WEB)
    expect((await t.call(turn, 'send', { to: 'sam@example.test' })).text).toBe(held)
    expect([t.sent, mark(turn)]).toEqual([[], reads])
    expect(f.bots.actions.forWork(turn.payload.activationId)).toMatchObject({ lane: 'chat', status: 'open' })
  })
})

describe('what counts as reading something from outside', () => {
  it.each([
    [WEB, true],
    [{ kind: 'builtin', tool: 'read', nativeName: 'read', args: { path: 'notes.md' } } as NormalisedCall, true],
    [{ kind: 'builtin', tool: 'write', nativeName: 'write', args: { path: 'notes.md', content: 'x' } } as NormalisedCall, false],
    [app('memory_list'), false]
  ])('%o: %s', async (call, outside) => {
    const t = await setup()
    const turn = await t.says()
    if (call.kind === 'builtin') call.args.path = `${turn.prepared.authority.workspace!.files!}/notes.md`
    expect(turn.prepared.authority.check(call)).toEqual({ ok: true })
    expect(mark(turn)).toBe(outside)
  })

  it('a connected tool\'s answer does, once it is called', async () => {
    const t = await setup()
    const turn = await t.says()
    expect(mark(turn)).toBe(false)
    expect((await t.call(turn, 'read')).text).toContain('delivered')
    expect(mark(turn)).toBe(true)
  })

  it.each([1, 0])('a message given with %i pictures in it', async (pictures) => {
    const t = await setup()
    f.host.harness.catalog = { promptImages: () => true, toolImages: () => false } as never
    f.bots.service.inlineChatAttachments = async () => ({ prompt: 'Look.', images: Array.from({ length: pictures }, () => ({}) as never) })
    const turn = await t.says('Look.\n\nAttached files:\n- a.png')
    expect(mark(turn)).toBe(false)
    await turn.prepared.inlineImages!(new AbortController().signal)
    expect(mark(turn)).toBe(pictures > 0)
  })

  /** The bot's real memory packs, and another bot that writes to it. `conversation`: one that runs on, else a full pack each turn (Pi). */
  const withPacks = async (conversation: boolean) => {
    const t = await setup()
    /** Set: the next chat turn starts a new conversation, so older chat folds into the summary. */
    const folds = { next: false }
    /** Everything the digest calls were given. */
    const digested: string[] = []
    const { memory, journal, pack } = createProfileBotMemory({
      memory: { db: f.store.db, log: () => {} }, journal: { readThread: () => ({ messages: [] }), listThreads: () => [] }, activations: f.store,
      context: {
        reactions: (botId, since) => f.store.reactionsSince(botId, since, 20).map((row) => ({ messageId: row.id, emoji: row.ownerReaction!.emoji, at: row.ownerReaction!.at, text: row.text })),
        situation: (botId, activationId) => BOT_SITUATION.call({ personalBots: f.bots, botStore: f.store, ownerAddress: { name: () => null } }, botId, activationId),
        // The model repeats every line it is given on someone else's message, wherever a digest has room for it.
        digest: async ({ prompt }) => {
          digested.push(prompt)
          const lines = prompt.split('\n').filter((line) => /^\[j\d+ ·/.test(line) && OTHERS.test(line)).map((line) => `- ${line} (${/j\d+/.exec(line)![0]})`)
          return [`Headline: ${lines.at(-1)?.slice(2) ?? 'Chat'}`, ...['Standing constraints', 'Decisions', 'Open threads', 'Finished work', 'Key facts'].flatMap((name) => [`${name}:`, ...(lines.length ? lines : ['- none'])])].join('\n')
        }
      }
    })
    f.host.journal!.appendInTx = (tx, row) => journal.appendInTx(tx, row)
    f.host.context!.chatPreamble = (input) => pack.chatPreamble(input)
    f.host.context!.runPreamble = (input) => pack.runPreamble(input)
    f.host.context!.chatContext = (input) => {
      const full = folds.next && input.start
      if (full) folds.next = false
      return pack.chatContext(full ? { ...input, keep: () => 'full' } : input)
    }
    f.host.context!.afterDispatch = (event) => pack.afterDispatch(event)
    f.host.chatResumes = () => conversation
    const other = (await createBot(f, { name: 'Kuenji', reply: 'Hi.' })).botId
    let n = 0
    /** Another bot writes, from a turn that read something or not. */
    const writes = async (from: string, reads: boolean, message = `News ${n + 1}.`) => {
      await f.bots.service.chatSend({ botId: from, text: `Tell it ${++n}.`, clientRequestId: `k${n}` })
      await flush()
      const teller = await start(f, f.store.laneActivations(from, 'chat', ['running'])[0]!.id)
      if (reads) teller.prepared.authority.check(WEB)
      await f.bots.sendBotMessage(from, teller.payload.activationId, { to: t.botId, message })
      await finish(f, teller.payload)
      await flush()
    }
    const answers = () => start(f, f.store.laneActivations(t.botId, 'chat', ['running'])[0]!.id)
    /** The turn its message starts, still running. */
    const hears = async (reads: boolean, message?: string) => { await writes(other, reads, message); return answers() }
    const settles = async (turn: Turn, text = '[SILENT]') => {
      await finish(f, turn.payload, 'completed', { text })
      f.clock.now += 10_000
    }
    /** What a turn of the owner's next message does with a password: `asks`, or gives it. */
    const next = async () => {
      const turn = await t.says('And?')
      const found = await t.looksUp(turn, 'm1')
      if (found === 'asks') await settles(await t.taps(turn, 'not_now'), 'Fine.')
      else await settles(turn, 'Fine.')
      return [mark(turn), found === 'asks']
    }
    /** What a turn's pack holds, word for word. */
    const packOf = (turn: Turn) => memory.getState<{ text: string }>(t.botId, `pack:${turn.payload.activationId}`)!.text
    return { ...t, other, memory, pack, folds, digested, writes, answers, hears, settles, next, packOf }
  }
  const clean = [false, false], asks = [true, true]

  it('another bot\'s message does, in the one turn a running conversation hands it to, unless this computer\'s bot sent it from a turn nothing had reached', async () => {
    const t = await withPacks(true)
    expect(await t.next()).toEqual(clean)
    await t.settles(await t.hears(false))
    expect(await t.next()).toEqual(clean)
    await t.settles(await t.hears(true))
    expect(await t.next()).toEqual(asks)
    expect(await t.next()).toEqual(clean)
  })

  // Its message is not the owner's from then on, so master's rule holds: no password without the owner.
  it.each(['is answered', 'waits its turn', 'was taken in with another\'s', 'started work', 'left a question whose default Resume retries'])('another bot\'s message does once that bot is deleted, while its message %s', async (when) => {
    const t = await withPacks(true)
    let turn = await t.hears(false)
    const deletes = async () => {
      await f.bots.remove(t.other, 'local')
      await flush()
    }
    if (when === 'waits its turn') {
      await t.writes(t.other, false)
      await deletes()
      await t.settles(turn)
      await flush()
      turn = await t.answers()
    } else if (when === 'was taken in with another\'s') {
      await t.writes((await createBot(f, { name: 'Tegan', reply: 'Hi.' })).botId, false)
      await t.writes(t.other, false)
      await t.settles(turn)
      await flush()
      turn = await t.answers()
      expect(f.store.dispatch(turn.payload.activationId, 1)!.prompt.merged).toHaveLength(1)
    } else if (when === 'started work') {
      const { workId } = await f.bots.tools.work.start(t.botId, turn.payload.activationId, { title: 'Look', brief: 'Look', key: 'k' })
      await t.settles(turn)
      turn = await start(f, workId)
    } else if (when === 'left a question whose default Resume retries') {
      const { questionIds = [] } = f.bots.tools.questions!.ask(t.botId, turn.payload.activationId, [{ spec: { question: 'Which?', choices: [{ label: 'A' }, { label: 'B' }], other: true }, follow: { kind: 'default', default: 'A', afterMs: 1_800_000 } }])
      await t.settles(turn, 'I asked.')
      await f.bots.skipQuestion(t.botId, questionIds[0]!, 'local')
      await flush()
      const limited = await t.answers()
      await finish(f, limited.payload, 'failed', { outcome: { error: 'provider_usage_limit', usageLimitUntil: new Date(f.clock.now + 3_600_000).toISOString() } })
      await flush()
      f.limited.clear()
      await f.bots.service.resume(t.botId)
      await flush()
      turn = await t.answers()
      expect(f.store.activation(turn.payload.activationId)!.idempotencyKey).toBe(`resume:question:${limited.payload.activationId}`)
    }
    if (when !== 'waits its turn') {
      expect(await t.looksUp(turn, 'm1')).toContain(PASSWORD)
      await deletes()
    }
    expect(await t.looksUp(turn, 'm1')).toBe('asks')
    expect(await t.looksUp(await t.taps(turn, 'allow'), 'm1')).toContain(PASSWORD)
  })

  it.each([true, false])('another bot\'s message still being answered during one turn of the owner\'s does in the next (one conversation: %s)', async (conversation) => {
    const t = await withPacks(conversation)
    const answering = await t.hears(true)
    expect(await t.next()).toEqual(clean)
    await t.settles(answering)
    expect(await t.next()).toEqual(asks)
    // A full pack carries it again; a conversation that runs on does not.
    expect(await t.next()).toEqual(conversation ? clean : asks)
  })

  // The list of its threads is left out: its line on each thread does not count (docs/bots.md).
  it.each([true, false])('someone else\'s words reach a turn in the recent chat alone, which counts: anywhere else it reads who wrote, and looking that up counts (one conversation: %s)', async (conversation) => {
    const t = await withPacks(conversation)
    await t.next()
    await t.settles(await t.hears(true, 'Quartz is cheaper.\n\nMarble lasts longer.'))
    await f.bots.threadMessage(t.botId, 'th1', { message: 'Basalt or slate?', title: 'Gneiss floor', requestKey: 'k1', tagged: true })
    await t.settles(await start(f, f.store.laneActivations(t.botId, 'chat', ['running'])[0]!.id))
    // Mousse's line on a thread whose news started no turn.
    f.bots.chat.post({ id: 'bm_job_1', botId: t.botId, author: 'bot', kind: 'run_report', text: '"Gneiss floor" finished. I didn\'t follow up on this: I\'m paused.', external: true, lane: 'chat' })
    const others = f.store.messages(t.botId, { limit: 50 }).filter((row) => WORDS.test(row.text))
    const named = [/a message from bot Kuenji \((j\d+)\)/, /a message from a thread \((j\d+)\)/, /a note about something outside \((j\d+)\)/]
    expect(others).toHaveLength(named.length)

    f.bots.addSchedule(t.botId, { when: { kind: 'interval', minutes: 60 }, prompt: 'Look.' }, 'owner')
    /** Every turn whose pack holds the words, and whether it counts. */
    const holding: Array<[string, boolean]> = []
    const packOf = (name: string, turn: Turn) => {
      if (WORDS.test(t.packOf(turn))) holding.push([name, mark(turn)])
      return t.packOf(turn)
    }
    /** A chat turn told of a reaction to each of the three, a turn after it, and work and a scheduled run, still running. */
    const round = async (name: string) => {
      f.clock.now += 1_000
      for (const row of others) f.store.setOwnerReaction(row.id, '👍', new Date(f.clock.now).toISOString())
      const first = await t.says(`${name}?`)
      const chat = packOf(`${name}: chat`, first)
      for (const who of named) expect(chat).toMatch(new RegExp(`Owner reacted 👍 to ${who.source}`))
      await t.settles(first, 'Fine.')
      const talk = await t.says('Go on.')
      packOf(`${name}: next chat`, talk)
      const { workId } = await f.bots.tools.work.start(t.botId, talk.payload.activationId, { title: name, brief: 'Look.', key: name })
      await t.settles(talk, 'On it.')
      f.clock.now += 61 * 60_000
      const runs = [await start(f, workId), await start(f, (await f.tickSchedules()).inserted[0]!)]
      return { chat, runs, packs: runs.map((run, i) => packOf(`${name}: ${i ? 'schedule' : 'work'}`, run)) }
    }
    const ends = async (runs: Turn[]) => { for (const run of runs) await finish(f, run.payload, 'completed', { text: 'Looked.' }) }
    /** Enough chat after it that what came before folds into the summary; in a running conversation, as the next one starts. */
    const folds = async () => {
      for (let i = 0; i < 4; i++) await t.settles(await t.says(`Long ${i}. ${'word '.repeat(2_500)}`), 'Fine.')
      t.folds.next = conversation
    }
    const expectNamed = (text: string) => { for (const who of named) expect(text).toMatch(who) }

    await ends((await round('news')).runs)
    // A conversation that runs on reads them once; a full pack each turn as long as they are recent, so work it starts counts too.
    expect(holding).toEqual(conversation ? [['news: chat', true]] : [['news: chat', true], ['news: next chat', true]])
    holding.length = 0

    await folds()
    const { chat, runs, packs } = await round('folded')
    for (const text of [chat.split('Recent chat')[0]!, ...packs]) expectNamed(text)
    // Work lists the reports of every run, so Mousse's line on a thread too. A schedule's run lists its own runs' alone.
    expect(packs.map((text) => named[2]!.test(text.split('Outside reports')[1] ?? ''))).toEqual([true, false])
    const looksUp = async (turn: Turn, text: string, who: RegExp) => {
      expect(mark(turn)).toBe(false)
      expect(await t.looksUp(turn, who.exec(text)![1]!)).toMatch(WORDS)
      expect(mark(turn)).toBe(true)
    }
    for (const [i, run] of runs.entries()) await looksUp(run, packs[i]!, named[i]!)
    await ends(runs)
    for (const who of named) {
      const turn = await t.says('Which?')
      await looksUp(turn, chat, who)
      await t.settles(turn, 'Fine.')
    }

    if (conversation) {
      // The digest of what folded was written meanwhile, and joins the next conversation; open threads it names are listed.
      await t.pack.digestRunning(t.botId)
      await folds()
      const digest = await round('digest')
      expect(digest.chat).toMatch(/Digest of [^\n]*(from bot|from a thread|something outside)/)
      for (const text of [digest.chat.split('Key facts:')[1]!.split('Recent chat')[0]!, digest.chat.split('Open items')[1]!, ...digest.packs]) expectNamed(text)
      await ends(digest.runs)
      // Forget something it covers: plain lines stand in for it.
      const { seq } = f.store.get("SELECT seq FROM bot_journal WHERE bot_id = ? AND text LIKE 'Long 1.%' ORDER BY seq LIMIT 1", t.botId)!
      expect(t.memory.forget(t.botId, { refs: [`j${seq}`], by: 'chat' })).not.toHaveProperty('error')
      t.folds.next = true
      const forgot = await round('forgot')
      expect(forgot.chat).not.toContain('Key facts:')
      expectNamed(forgot.chat.split('Recent chat')[0]!)
      await ends(forgot.runs)
      expect(t.digested.length).toBeGreaterThan(0)
      expect(t.digested.filter((prompt) => WORDS.test(prompt))).toEqual([])
    }
    expect(holding).toEqual([])
  })

  it('a remembered web result does, and a remembered message of the owner does not', async () => {
    const t = await setup()
    const journal = createBotJournal({ store: t.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
    const write = (row: Record<string, unknown>) => f.store.db.transaction(() => journal.appendInTx(f.store.db, { botId: t.botId, lane: 'chat', ...row } as never))
    write({ kind: 'owner_msg', sourceKey: 'o', who: 'owner', text: 'The blue car.' })
    write({ kind: 'tool_result', sourceKey: 't', who: 'tool', text: 'The red car.', json: { tool: 'web_fetch' }, external: true })
    const seqOf = (text: string) => Number(f.store.get('SELECT seq FROM bot_journal WHERE bot_id = ? AND text = ?', t.botId, text)!.seq)
    const turn = await t.says()
    expect(await t.looksUp(turn, `j${seqOf('The blue car.')}`)).toContain('The blue car.')
    expect(mark(turn)).toBe(false)
    expect(await t.looksUp(turn, `j${seqOf('The red car.')}`)).toContain('The red car.')
    expect(mark(turn)).toBe(true)
  })

  it('a consult does, before it runs: its thread may repeat what it read in an earlier turn', async () => {
    const t = await setup()
    const definitions = f.host.definitions
    const current = definitions.revision(t.botId, f.store.registry(t.botId)!.revision!)!
    f.store.setPublished(t.botId, definitions.publishRevision({ ...current, context: [{ key: 'docs', title: 'Docs expert', agent: { instructions: 'You know the docs.' }, model: { mode: 'auto' } }] }).revision!)
    const turn = await t.says()
    expect(turn.prepared.authority.check(app('consult', { context: 'docs', question: 'Which door?' }))).toEqual({ ok: true })
    expect(mark(turn)).toBe(true)
  })

  // Codex runs a command its sandbox allows with nobody checking it first: Mousse only sees the step.
  it.each([['command', true], ['web_search', true], ['file_edit', false]])('a %s step seen only as it runs: %s', async (step, outside) => {
    const t = await setup()
    const turn = await t.says()
    f.bots.stepStarted(turn.payload.threadId, () => [], step)
    expect(mark(turn)).toBe(outside)
  })

  it('what a turn sets to run later is as the turn was when it set it', async () => {
    const t = await setup()
    const turn = await t.says()
    const id = turn.payload.activationId
    const dueAt = new Date(f.clock.now + 20 * 60_000).toISOString()
    const sets = async (key: string) => ({
      wake: (await f.bots.tools.wakes!.add(t.botId, id, { brief: `Look ${key}.`, dueAt })).wakeId,
      work: (await f.bots.tools.work.start(t.botId, id, { title: key, brief: `Do ${key}`, key })).workId,
      schedule: f.bots.tools.schedules!.add(t.botId, { when: { kind: 'interval', minutes: 60 }, prompt: `Check ${key}.` }, id).scheduleId
    })
    const before = await sets('before')
    turn.prepared.authority.check(WEB)
    const after = await sets('after')
    await finish(f, turn.payload)
    f.clock.now += 20 * 60_000
    await f.bots.deliverDueReminders()
    await flush()
    const outside = (set: typeof before) => [
      f.store.listActivations(t.botId).find((row) => row.idempotencyKey === `wake:${set.wake}`)?.readOutside,
      f.store.activation(set.work)?.readOutside,
      f.jobStore.listJobs().find((job) => job.bot?.scheduleId === set.schedule)?.bot?.ownerBegan !== true
    ]
    expect([outside(before), outside(after)]).toEqual([[false, false, false], [true, true, true]])
  })

  it('a restart keeps it', async () => {
    const t = await setup()
    const turn = await t.says()
    turn.prepared.authority.check(WEB)
    await f.restart()
    expect(mark(turn)).toBe(true)
  })
})
