/**
 * A bot that stays free while it works (docs/plans/bot-always-free.md): the chat is the front desk, work runs beside
 * it and reports as a reply, notes reach running work before it reports, reminders are said at their time, and every
 * reply says which message it answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_JOURNAL_ERROR, BotEngine, roomText } from '../../src/mms/bots/activation/BotEngine'
import { BotMemoryStore } from '../../src/mms/bots/memory/BotMemoryStore'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { botFixture, chatOf, createBot, finish, flush, runDispatch, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Pip', description: 'Keep my day in order.', reply: 'Hello.' })).botId
})

afterEach(() => f.close())

/** The owner writes; the chat turn that answers it starts. */
async function chat(text: string, id: string, replyTo?: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(replyTo ? { replyTo } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { message, activation, ...(await start(f, activation.id)) }
}

const summary = () => f.bots.service.list().bots.find((bot) => bot.id === botId)!

describe('the chat is the front desk', () => {
  it('a message sent while the chat waits at an ask is not shown as typing: the bot waits on the owner until the tap', async () => {
    const walled = await chat('Start a thread for my notes', 'm1')
    walled.prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked.' })
    await finish(f, walled.payload, 'completed', { text: 'I need your threads first.' })
    await f.bots.service.chatSend({ botId, text: 'yes, go ahead', clientRequestId: 'm2' })
    await flush()
    const queued = f.store.activationByKey('chat:m2')!
    expect(queued.status).toBe('queued')
    expect(summary().chat).toBeUndefined()
    expect(summary().state).toBe('needs_you')
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow')
    await flush()
    // The walled turn goes on first, then the message's turn: each shows as the chat's turn while it runs.
    expect(summary().chat).toEqual({ activationId: walled.activation.id })
    await runDispatch(f, walled.activation.id, 2, { text: 'Made it.' })
    await vi.waitFor(() => expect(f.store.activation(queued.id)?.status).toBe('running'))
    expect(summary().chat).toEqual({ activationId: queued.id })
  })
})

describe('notes to work', () => {
  it('a note continuation that is stopped keeps what the work had already found', async () => {
    const first = await chat('Compare vacuums', 'm1')
    const { workId } = await f.bots.tools.work.start(botId, first.activation.id, { title: 'Vacuums', brief: 'Compare vacuums.', key: 'k' })
    await finish(f, first.payload, 'completed', { text: 'On it.' })
    const work = await start(f, workId)
    f.bots.tools.work.note(botId, workId, 'Cordless only.')
    await finish(f, work.payload, 'completed', { text: 'Three picks, one corded.' })
    await f.bots.service.workStop(botId, workId)
    expect(chatOf(f, botId).some((message) => message.text === 'Three picks, one corded.')).toBe(true)
  })

  it('notes for work that is paused or blocked are refused: it may never continue', async () => {
    const first = await chat('A job', 'm1')
    const { workId } = await f.bots.tools.work.start(botId, first.activation.id, { title: 'Job', brief: 'Do it.', key: 'k' })
    f.store.moveActivation(workId, ['running'], 'paused', { endReason: 'unknown_calls' })
    expect(f.bots.tools.work.note(botId, workId, 'Also this.')).toBe('held')
  })
})

describe('reminders', () => {
  const fireDue = async () => {
    for (const timer of f.timers.splice(0)) timer.fn()
    await flush()
  }

  it('a reminder missed while Mousse was off is said at the next start with its time; a work reminder starts work', async () => {
    const turn = await chat('Two reminders', 'm1')
    f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Call mum.' })
    f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Checking the weather.', work: { title: 'Weather', brief: 'Check tomorrow\'s weather in London.' } })
    await finish(f, turn.payload, 'completed', { text: 'Both set.' })
    f.clock.now += 60 * 60_000
    await f.bots.maintain(new Date(f.clock.now))
    expect(chatOf(f, botId).some((message) => message.text.startsWith('(For ') && message.text.endsWith('Call mum.'))).toBe(true)
    const work = f.store.laneActivations(botId, 'run', ['running', 'queued'])
    expect(work).toHaveLength(1)
    expect(work[0]!.trigger).toMatchObject({ kind: 'work', title: 'Weather', replyTo: turn.message.id })
  })

  it('forgetting the message that asked cancels its reminder and removes its words', async () => {
    const turn = await chat('Remind me at 9 to call Dr Ames about the biopsy', 'm1')
    const added = f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 60 * 60_000).toISOString(), text: 'Call Dr Ames about the biopsy.' })
    await finish(f, turn.payload, 'completed', { text: 'Set for 9.' })
    // The owner's message in a real journal (the fixture's journal is a stand-in), then forgotten by its row.
    const memory = new BotMemoryStore({ db: f.store.db, clock: () => f.clock.now, timeZone: () => 'UTC' })
    f.store.db.transaction(() => memory.appendInTx(f.store.db, { botId, kind: 'owner_msg', lane: 'chat', sourceKey: `bm:${turn.message.id}`, who: 'owner', text: turn.message.text }))
    const row = f.store.get('SELECT seq FROM bot_journal WHERE source_key = ?', `bm:${turn.message.id}`)!
    expect(memory.forget(botId, { refs: [`j${row.seq as number}`], by: 'owner_ui' })).not.toHaveProperty('error')
    expect(f.store.reminder(added.reminderId)).toMatchObject({ status: 'cancelled' })
    expect(f.store.reminder(added.reminderId)!.text).not.toContain('Ames')
  })

  it('About lists waiting reminders; one the owner cancels there is never said', async () => {
    const turn = await chat('Remind me twice', 'm1')
    const one = f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'One.' })
    const two = f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 120_000).toISOString(), text: 'Two.', work: { title: 'Two', brief: 'Do two.' } })
    await finish(f, turn.payload, 'completed', { text: 'Set.' })
    expect(f.bots.service.get(botId).reminders).toEqual([
      { id: one.reminderId, dueAt: one.dueAt, text: 'One.', ownerSet: true },
      { id: two.reminderId, dueAt: two.dueAt, text: 'Two.', work: true, ownerSet: true }
    ])
    const detail = f.bots.service.reminderCancel(botId, one.reminderId)
    expect(detail.reminders!.map((reminder) => reminder.id)).toEqual([two.reminderId])
    // A second cancel, or one said meanwhile, leaves things as they are; another bot's or an unknown id is refused.
    expect(f.bots.service.reminderCancel(botId, one.reminderId).reminders).toHaveLength(1)
    expect(() => f.bots.service.reminderCancel(botId, 'rem_00000000-0000-0000-0000-000000000000')).toThrow(/no such reminder/)
    f.clock.now += 60_000
    await fireDue()
    await f.bots.deliverDueReminders()
    expect(f.store.all('SELECT text FROM bot_messages WHERE text = ?', 'One.')).toEqual([])
    expect(f.store.reminder(one.reminderId)).toMatchObject({ status: 'cancelled' })
  })
})

describe('third review (docs/plans/bot-always-free.md)', () => {
  it('a work reminder cancelled while the pass delivers another is not started', async () => {
    const turn = await chat('Two morning jobs', 'm1')
    // A is due a second before B, so the pass delivers A first. (At the same time the pass takes them by id, which is
    // random: B first would start before the cancel below, and the test would say nothing about a cancel mid-pass.)
    const a = f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 60_000).toISOString(), text: 'Job A.', work: { title: 'A', brief: 'Do A.' } })
    const b = f.bots.tools.reminders.add(botId, turn.activation.id, { dueAt: new Date(f.clock.now + 61_000).toISOString(), text: 'Job B.', work: { title: 'B', brief: 'Do B.' } })
    await finish(f, turn.payload, 'completed', { text: 'Both set.' })
    // While A's work is being started, the owner cancels B.
    const engine = f.bots as unknown as { enqueue: (...args: unknown[]) => Promise<unknown> }
    const enqueue = engine.enqueue.bind(engine)
    engine.enqueue = async (...args: unknown[]) => {
      const started = await enqueue(...args)
      f.bots.tools.reminders.cancel(botId, b.reminderId)
      return started
    }
    f.clock.now += 2 * 60_000
    await f.bots.deliverDueReminders()
    const titles = f.store.listActivations(botId).filter((row) => row.trigger.kind === 'work').map((row) => (row.trigger as { title: string }).title)
    expect(titles).toEqual(['A'])
    expect(f.store.reminder(a.reminderId)!.status).toBe('delivered')
    expect(f.store.reminder(b.reminderId)!.status).toBe('cancelled')
  })
})

describe('long work', () => {
  const MIN = 60_000
  /** A run's error when its turn reached the runtime's cap on model turns (Claude Code's `maxTurns`). */
  const TURN_CAP = { error: '[provider_turn_cap] Claude Code reached the most steps one turn may take.' }
  /** A call the work makes: progress, so its time is work. */
  const call = { kind: 'app' as const, tool: 'memory_list', args: {} }
  const errors = () => chatOf(f, botId).filter((message) => message.kind === 'error')

  /** Work the owner asked for, handed off by the chat (which has answered). */
  async function asked(text = 'Research vacuums under £250', id = 'm1') {
    const turn = await chat(text, id)
    const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title: 'Vacuums', brief: 'Compare vacuums under £250.', key: `k-${id}` })
    await finish(f, turn.payload, 'completed', { text: 'On it.' })
    return { workId, message: turn.message }
  }

  describe('the cap on model turns in one dispatch', () => {
    it('the capped turn\'s words still reach the next message when they arrive after its work went on', async () => {
      const { workId } = await asked()
      const first = await start(f, workId)
      f.clock.now += MIN
      first.prepared.authority.check(call)
      // The run's end settles the dispatch first; the executor's words come after the continuation was written.
      f.runs.markTerminal(first.payload.runId, 'failed', TURN_CAP)
      f.bots.settle(first.payload, {})
      await flush()
      expect(f.store.dispatch(workId, 2)).toMatchObject({ send: { turnCap: true } })
      f.bots.settle(first.payload, { text: 'Two picks so far.' })
      await runDispatch(f, workId, 2, { text: '' })
      expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'run_report', text: 'Two picks so far.' })
    })
  })

  describe('work that runs out of room', () => {
    // Each activation may make 3 model requests: the 4th is over its limit, a wall.
    beforeEach(() => f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, budget: { ...manifest.budget, maxTurns: 3 } })))
    /** A turn uses up its steps: the request after its third is refused at the limit. */
    const exhaust = (turn: { prepared: { authority: { counters: { charge: (kind: 'request') => unknown } } } }) => {
      for (let i = 0; i < 4; i += 1) turn.prepared.authority.counters.charge('request')
    }

    /** Work that used up its steps: what it had is in the chat with the ask, and the run lane is free. */
    async function outOfRoom(text = 'Two picks so far: Roborock Q7 and Dyson V8.') {
      const work = await asked()
      const first = await start(f, work.workId)
      exhaust(first)
      expect(first.prepared.authority.time.signal.aborted).toBe(true)
      await finish(f, first.payload, 'interrupted', { text, outcome: { interruptedBy: 'bot_wall' } })
      return { ...work, first }
    }

    it('posts what it had with the ask, waits without holding the run lane, and never counts as a failure', async () => {
      const { workId, message } = await outOfRoom()
      expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'budget_exhausted' })
      const notice = chatOf(f, botId).at(-1)!
      expect(notice).toMatchObject({
        kind: 'notice',
        text: roomText('Two picks so far: Roborock Q7 and Dyson V8.'),
        ask: { title: 'take up to 6 steps per run', status: 'open', carriesOn: true },
        replyTo: { id: message.id }
      })
      expect(notice.text).toContain('Two picks so far')
      expect(errors()).toEqual([])
      expect(f.store.openAsks(botId)).toHaveLength(1)
      expect(summary()).toMatchObject({ state: 'needs_you', work: [{ id: workId, status: 'paused' }] })
      expect(f.bots.tools.work.list(botId)).toMatchObject({ now: [{ workId, status: 'paused' }] })
      expect(f.bots.tools.work.list(botId).recent.some((item) => item.workId === workId)).toBe(false)
      expect(f.bots.tools.work.note(botId, workId, 'Cordless only.')).toBe('noted')
      // The run lane is free: other work starts at once.
      const next = await chat('Also check the weather', 'm2')
      const other = await f.bots.tools.work.start(botId, next.activation.id, { title: 'Weather', brief: 'Check the weather.', key: 'k-weather' })
      expect(other.status).toBe('started')
      expect(f.store.registry(botId)).toMatchObject({ failureStreak: 0, pausedReason: null })
    })

    it('an ask for work time an older build left open is withdrawn when the profile opens, and the work goes on', async () => {
      const work = await asked()
      const first = await start(f, work.workId)
      first.prepared.authority.check(call)
      // The end an older build gave work at its work time: it waits on an ask for more of it.
      ;(f.bots as any).budgetEnd(f.store.activation(work.workId), { dispatchN: 1, kind: 'budget', permission: { budget: { key: 'maxActiveMs', amount: 60 * MIN } }, reason: 'This bot used up its work time.' })
      await finish(f, first.payload, 'interrupted', { text: 'Two picks so far.', outcome: { interruptedBy: 'bot_wall' } })
      const ask = f.store.openAsks(botId)[0]!
      expect(ask.permission).toEqual({ budget: { key: 'maxActiveMs', amount: 60 * MIN } })
      expect(f.store.activation(work.workId)).toMatchObject({ status: 'blocked', endReason: 'budget_exhausted' })
      const grant = f.store.activeGrant(botId)!.digest
      f.bots.close()
      f.bots = new BotEngine(f.host)
      f.bots.releaseWorkTimeAsks()
      await f.bots.reconcileOnStartup()
      await flush()
      expect(f.store.escalation(ask.id)).toMatchObject({ status: 'withdrawn' })
      expect(f.store.activeGrant(botId)!.digest).toBe(grant)
      expect(f.store.activation(work.workId)).toMatchObject({ status: 'running' })
      expect(f.store.dispatch(work.workId, 2)).toMatchObject({ kind: 'continue', threadId: first.payload.threadId })
      // Once only: a second open finds nothing to answer.
      f.bots.releaseWorkTimeAsks()
      expect(f.store.dispatches(work.workId)).toHaveLength(2)
    })

    it('takes over an earlier run\'s open ask; Allow on that card before its turn ended carries it on once the turn let go', async () => {
      // A run started by hand ran out first: it ended, and its ask waits in the chat.
      const run = await f.bots.activate({ botId, input: 'Top science news', clientRequestId: 'r1' })
      const earlier = await start(f, run.id)
      exhaust(earlier)
      await finish(f, earlier.payload, 'interrupted', { outcome: { interruptedBy: 'bot_wall' } })
      const askId = chatOf(f, botId).at(-1)!.ask!.askId
      const { workId } = await asked()
      const first = await start(f, workId)
      exhaust(first)
      expect(f.store.escalation(askId)).toMatchObject({ activationId: workId, status: 'open' })
      expect(f.store.openAsks(botId)).toHaveLength(1)
      // Its turn is still ending when the owner allows on the earlier card.
      await f.bots.service.answer(botId, askId, 'allow')
      await flush()
      expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'room_allowed' })
      expect(f.store.dispatch(workId, 2)).toBeUndefined()
      await finish(f, first.payload, 'interrupted', { text: 'Half way through the list.', outcome: { interruptedBy: 'bot_wall' } })
      await flush()
      expect(chatOf(f, botId).some((row) => row.text === 'Half way through the list.')).toBe(true)
      expect(f.store.dispatch(workId, 2)).toMatchObject({ kind: 'continue', threadId: first.payload.threadId })
      expect(f.store.activation(workId)).toMatchObject({ status: 'running' })
    })

    it('Stop wins: stopped work never carries on, even after Allow', async () => {
      const { workId } = await outOfRoom()
      const askId = chatOf(f, botId).at(-1)!.ask!.askId
      expect(await f.bots.service.workStop(botId, workId)).toEqual({ stopped: true })
      expect(f.store.activation(workId)).toMatchObject({ status: 'cancelled' })
      await f.bots.service.answer(botId, askId, 'allow')
      await flush()
      await f.bots.maintain()
      expect(f.store.dispatches(workId)).toHaveLength(1)
      expect(f.store.activation(workId)).toMatchObject({ status: 'cancelled' })
      // The wider grant stays for later runs.
      expect(f.store.activeGrant(botId)!.manifest.budget.maxTurns).toBe(6)
    })

    it('an Allow recorded just before Mousse stopped carries it on once after the restart, with no second notice', async () => {
      const { workId } = await outOfRoom()
      const before = chatOf(f, botId).length
      const askId = chatOf(f, botId).at(-1)!.ask!.askId
      // Allowed, then Mousse stopped before the continuation was written (no run engine to send it).
      const runs = f.host.runs
      f.host.runs = () => null
      await f.bots.service.answer(botId, askId, 'allow')
      expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'room_allowed' })
      f.host.runs = runs
      const restart = async () => {
        f.bots.close()
        f.bots = new BotEngine(f.host)
        await f.bots.reconcileOnStartup()
        await flush()
      }
      await restart()
      expect(f.store.dispatches(workId)).toHaveLength(2)
      expect(f.store.activation(workId)).toMatchObject({ status: 'running' })
      // Another start finds it on its way and sends nothing more.
      await restart()
      expect(f.store.dispatches(workId)).toHaveLength(2)
      expect(chatOf(f, botId)).toHaveLength(before)
    })

    /** A chat turn that runs out of its hour too: it waits at a wall for the same limit, with the bot's one card for it. */
    async function chatOutOfRoom(text: string, id: string) {
      const turn = await chat(text, id)
      exhaust(turn)
      await finish(f, turn.payload, 'interrupted', { text: 'Let me check.', outcome: { interruptedBy: 'bot_wall' } })
      expect(f.store.activation(turn.activation.id)).toMatchObject({ status: 'waiting_grant' })
      return turn
    }

    it('a chat turn at the same limit takes the work\'s card; a message sent instead of answering leaves it open, and its turn runs after the tap', async () => {
      const { workId } = await outOfRoom()
      const askId = chatOf(f, botId).at(-1)!.ask!.askId
      const turn = await chatOutOfRoom('How long will it take?', 'm2')
      expect(f.store.escalation(askId)).toMatchObject({ activationId: turn.activation.id, mode: 'wall', status: 'open' })
      await f.bots.service.chatSend({ botId, text: 'No, skip it.', clientRequestId: 'm3' })
      await flush()
      // Not an answer: the card stays open, the work still waits on it, and the message waits its turn.
      expect(f.store.escalation(askId)?.status).toBe('open')
      expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'budget_exhausted' })
      const queued = f.store.activationByKey('chat:m3')!
      expect(queued.status).toBe('queued')
      await f.bots.service.answer(botId, askId, 'not_now')
      await flush()
      expect(f.store.activation(workId)).toMatchObject({ status: 'failed', endReason: 'budget_denied' })
      // Not now on a limit ends the walled turn; then the message's turn runs.
      expect(f.store.activation(turn.activation.id)).toMatchObject({ endReason: 'budget_denied' })
      await vi.waitFor(() => expect(f.store.activation(queued.id)?.status).toBe('running'))
      expect(f.store.dispatch(queued.id, 1)?.prompt.text).toBe('No, skip it.')
    })

    it('a permission removed while it waits: Allow carries it on under the narrower grant, never the wider one', async () => {
      const { workId } = await outOfRoom()
      const askId = chatOf(f, botId).at(-1)!.ask!.askId
      const narrower = (tools: readonly string[]) => tools.filter((tool) => tool !== 'web_fetch')
      f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, tools: narrower(manifest.tools) as typeof manifest.tools, appTools: narrower(manifest.appTools) }))
      expect(f.store.activation(workId)!.grantDigest).toBe(f.store.activeGrant(botId)!.digest)
      await f.bots.service.answer(botId, askId, 'allow')
      await flush()
      expect(f.store.activation(workId)).toMatchObject({ status: 'running' })
      const second = await start(f, workId, 2)
      expect(second.prepared.policy.tools!.allow).not.toContain('web_fetch')
      expect(second.prepared.policy.tools!.allow).toContain('web_search')
      expect(errors()).toEqual([])
    })

    it('revoking the bot\'s grant ends its waiting work and withdraws its ask; approving again brings nothing back', async () => {
      const { workId, message } = await outOfRoom()
      const askId = chatOf(f, botId).at(-1)!.ask!.askId
      f.bots.revoke(botId)
      await flush()
      expect(f.store.activation(workId)).toMatchObject({ status: 'cancelled', endReason: 'grant_revoked' })
      expect(f.store.openAsks(botId)).toEqual([])
      expect(chatOf(f, botId).find((row) => row.ask?.askId === askId)!.ask).toMatchObject({ status: 'withdrawn' })
      expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'notice', text: 'I stopped "Vacuums": my permissions changed.', replyTo: { id: message.id } })
      expect(summary().work).toBeUndefined()
      f.bots.approve(botId, botManifestDigest(f.bots.get(botId).published!.permissions))
      await expect(f.bots.service.answer(botId, askId, 'allow')).rejects.toMatchObject({ code: 'ask_answered' })
      await f.bots.maintain()
      expect(f.store.dispatches(workId)).toHaveLength(1)
    })

    /** Work asked for with `id` that uses up its steps (as `outOfRoom`), while the run lane was free. */
    async function outOfRoomAs(text: string, id: string) {
      const work = await asked(text, id)
      const turn = await start(f, work.workId)
      exhaust(turn)
      await finish(f, turn.payload, 'interrupted', { text: `What ${id} had.`, outcome: { interruptedBy: 'bot_wall' } })
      expect(f.store.activation(work.workId)).toMatchObject({ status: 'blocked', endReason: 'budget_exhausted' })
      return work.workId
    }

    it('an Allow carries on only work that waits on that same limit: a spend limit waits for its own answer', async () => {
      f.bots.narrowGrant(botId, (manifest) => ({ ...manifest, budget: { ...manifest.budget, maxInputTokens: 1_000 } }))
      const spend = await asked('Spend job', 'm1')
      const turn = await start(f, spend.workId)
      expect(turn.prepared.authority.spend!.reserve({ inputBound: 1_500, wireCap: 500, floor: 256, price: { input: 0, output: 0 } }, {})).toMatchObject({ ok: false })
      await finish(f, turn.payload, 'interrupted', { text: 'Half of it.', outcome: { interruptedBy: 'bot_wall' } })
      const steps = await outOfRoomAs('Steps job', 'm2')
      const stepsAsk = f.store.openAsks(botId).find((ask) => 'budget' in ask.permission && ask.permission.budget.key === 'maxTurns')!
      await f.bots.service.answer(botId, stepsAsk.id, 'allow')
      await flush()
      expect(f.store.activation(steps)).toMatchObject({ status: 'running' })
      expect(f.store.activation(spend.workId)).toMatchObject({ status: 'blocked', endReason: 'budget_exhausted' })
      expect(f.store.dispatches(spend.workId)).toHaveLength(1)
      // Its own answer gives it room: twice the tokens.
      await runDispatch(f, steps, 2, { text: 'Steps done.' })
      const spendAsk = f.store.openAsks(botId).find((ask) => 'budget' in ask.permission && ask.permission.budget.key === 'maxInputTokens')!
      await f.bots.service.answer(botId, spendAsk.id, 'allow')
      await flush()
      expect(f.store.activation(spend.workId)).toMatchObject({ status: 'running' })
    })

    it('waiting work counts toward the queue\'s runaway ceiling but is never dropped: the newest run is refused, with a line', async () => {
      const { workId } = await outOfRoom()
      // Nothing starts while the bot's journal cannot be written, so what is asked for queues. Only a runaway fills the
      // queue; a ceiling of three stands in for it.
      f.store.setError(botId, { code: 'bot_journal_failed', error: BOT_JOURNAL_ERROR })
      f.host.maxQueuedActivations = 3
      for (let i = 0; i < 3; i += 1) {
        f.clock.now += 1_000
        await f.bots.activate({ botId, input: `Run ${i}`, clientRequestId: `q${i}` })
      }
      // Two wait in the queue beside the waiting work; the third run is one over and is refused.
      expect(f.store.laneActivations(botId, 'run', ['queued'])).toHaveLength(2)
      expect(f.store.activation(workId)).toMatchObject({ status: 'blocked' })
      const refused = f.store.activationByKey('manual:q2')!
      expect(refused).toMatchObject({ status: 'cancelled', endReason: 'queue_full' })
      expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'error', activationId: refused.id })
    })
  })
})
