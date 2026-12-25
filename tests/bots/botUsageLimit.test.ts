/**
 * Bot Phase 1 §5.6: a bot turn that hits `provider_usage_limit` marks its instance limited until
 * the reset and is tried again on the next candidate. With no candidate left the bot pauses until
 * the reset, with one error row that names the provider family and never the model, and the
 * pause never counts as a failed run. The first tick after the reset ends the pause.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { botFixture, chatOf, createBot, flush, PI, runDispatch, start, type BotFixture } from './botFixture'
import { BotEngine, ownerChatTurn } from '../../src/mms/bots/activation/BotEngine'

let f: BotFixture
let botId: string

const CLAUDE = { instanceId: 'claude:main', model: 'claude-x' }
const HOUR = 60 * 60_000

/** "14:00" in local time, as the chat shows a reset. */
const hhmm = (iso: string): string => {
  const at = new Date(iso)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

const limited = (until: string) => ({ status: 'failed' as const, outcome: { error: 'provider_usage_limit', usageLimitUntil: until } })

beforeEach(async () => {
  f = botFixture()
  f.candidates = [CLAUDE, PI]
  botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
})

afterEach(() => f.close())

describe('usage limits', () => {
  /** The owner's chat message, its turn ended by every candidate's limit. */
  async function chatLimited(until: string, text = 'Anything new?', id = 'm1') {
    await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    for (const n of [1, 2]) await runDispatch(f, turn.id, n, limited(until))
    await flush()
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'failed', endReason: 'usage_limit' })
    return turn
  }

  // Resume's retry of any start but the owner's is keyed `resume:<id>`, which reads as another bot's message: the row keeps
  // what started the original instead.
  it.each([['action:a1', 'action_result']] as const)('a chat turn started by %s keeps its provenance (%s) when Resume retries it', async (key, provenance) => {
    const until = new Date(f.clock.now + 2 * HOUR).toISOString()
    const turn = await f.bots.enqueueChat(botId, key, 'Carry on.')
    await flush()
    expect(f.store.activation(turn.id)!.provenance).toBe(provenance)
    for (const n of [1, 2]) await runDispatch(f, turn.id, n, limited(until))
    await flush()
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'failed', endReason: 'usage_limit' })
    f.limited.clear()
    await f.bots.service.resume(botId)
    const retry = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(retry.idempotencyKey).toBe(`resume:${turn.id}`)
    expect(f.store.get('SELECT provenance FROM bot_activations WHERE id = ?', retry.id)).toEqual({ provenance })
  })

  it('a bot\'s message a limit stopped stays another bot\'s after Resume, and acts on the owner\'s threads as it could', async () => {
    const until = new Date(f.clock.now + 2 * HOUR).toISOString()
    const alpha = (await createBot(f, { name: 'Alpha', reply: 'Hello.' })).botId
    await f.bots.service.chatSend({ botId: alpha, text: 'Tell Penny.', clientRequestId: 'a1' })
    const sender = f.store.laneActivations(alpha, 'chat', ['running'])[0]!
    await start(f, sender.id)
    await f.bots.tools.bots!.send(alpha, sender.id, { to: 'Penny', message: 'The login page returns a 500.' })
    await flush()
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    // From one of the owner's own bots: handled as the owner's own message.
    expect(ownerChatTurn(turn)).toBe(true)
    for (const n of [1, 2]) await runDispatch(f, turn.id, n, limited(until))
    await flush()
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'failed', endReason: 'usage_limit' })
    f.limited.clear()
    await f.bots.service.resume(botId)
    const retry = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(retry.id).not.toBe(turn.id)
    expect(retry.trigger).toMatchObject({ kind: 'manual', fromBot: { botId: alpha } })
    // The retry keeps the stored start of another bot's message: the owner's trust is only read, so it still ends when
    // the sender does.
    expect(f.store.get('SELECT provenance FROM bot_activations WHERE id = ?', retry.id)).toEqual({ provenance: 'botmsg' })
    expect(ownerChatTurn(retry)).toBe(true)
    // Another of the owner's bots' message acts on their threads as a wake does (docs/plans/bot-turn-capabilities.md, rule 3).
    expect(f.bots.ownerTurn(retry.id)).toEqual({})
    expect((await runDispatch(f, retry.id, 1, { text: 'Logged.' })).authority.threadsReadOnly).toBeUndefined()
  })

  it('Resume starts nothing when the newest chat turn was not stopped by a limit', async () => {
    const until = new Date(f.clock.now + 2 * HOUR).toISOString()
    await chatLimited(until)
    f.limited.clear()
    // The owner wrote again after the reset and was answered: the older message is not answered twice.
    f.store.setPaused(botId, null)
    await f.bots.service.chatSend({ botId, text: 'hi', clientRequestId: 'm2' })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    await runDispatch(f, turn.id, 1, { text: 'Hello.' })
    await f.bots.service.resume(botId)
    expect(f.store.laneActivations(botId, 'chat', ['queued', 'running'])).toEqual([])
  })
})

describe('work a usage limit stopped', () => {
  /** Work the owner asked for in the chat, handed off and running on its first dispatch's model. */
  async function work(text = 'Compare three vacuums', id = 'm1') {
    const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id })
    const turn = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { workId } = await f.bots.tools.work.start(botId, turn.id, { title: 'Vacuums', brief: 'Compare three vacuums.', key: `k-${id}` })
    await runDispatch(f, turn.id, 1, { text: 'On it.' })
    return { workId, message }
  }

  /**
   * Every model at its limit until `until`: the dispatch fails on the first, its retry on the second, and the next
   * retry finds none free (it is written, never sent).
   */
  async function limitedOut(workId: string, until: string) {
    for (const n of [1, 2]) await runDispatch(f, workId, n, limited(until))
    await flush()
  }

  const errors = () => chatOf(f, botId).filter((message) => message.kind === 'error')

  it('waits with one line, never as a failure, and carries on in the same thread when the pause ends', async () => {
    await f.bots.reconcileOnStartup()
    const until = new Date(f.clock.now + 2 * HOUR).toISOString()
    const { workId, message } = await work()
    await limitedOut(workId, until)
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'usage_limit' })
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: 'usage_limit', pausedUntil: until, failureStreak: 0 })
    expect(errors()).toMatchObject([{ error: { text: `Paused until ${hhmm(until)} (your Claude usage limit). I'll carry on with this then.` } }])
    expect(f.bots.tools.work.list(botId).now).toMatchObject([{ workId, status: 'paused' }])
    expect(f.store.dispatch(workId, 3)).toMatchObject({ runId: null, send: { usageRetry: true } })
    // A tick before the reset changes nothing.
    await f.tickSchedules(new Date(f.clock.now + HOUR))
    expect(f.store.dispatch(workId, 3)!.runId).toBeNull()
    // The first tick after it ends the pause and carries the work on in its thread, on a model chosen again.
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + 60_000))
    expect(f.store.registry(botId)).toMatchObject({ pausedReason: null })
    expect(f.store.activation(workId)).toMatchObject({ status: 'running', selection: { instanceId: 'claude:main' } })
    expect(f.store.dispatch(workId, 3)!.runId).not.toBeNull()
    expect(f.store.dispatch(workId, 3)!.threadId).toBe(f.store.dispatch(workId, 1)!.threadId)

    // It meets the limit again, with its retries used: it waits again, in the same one line, and then continues.
    const later = new Date(Date.parse(until) + HOUR).toISOString()
    await runDispatch(f, workId, 3, limited(later))
    await flush()
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'usage_limit' })
    expect(errors()).toHaveLength(1)
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(later) + 60_000))
    const next = f.store.dispatch(workId, 4)!
    expect(next).toMatchObject({ kind: 'continue', threadId: f.store.dispatch(workId, 1)!.threadId })
    expect(next.prompt.text).toContain('A usage limit stopped you while you were working; it has reset now.')
    await runDispatch(f, workId, 4, { text: 'The Q7.' })
    expect(chatOf(f, botId).at(-1)).toMatchObject({ kind: 'run_report', text: 'The Q7.', replyTo: { id: message.id } })
    expect(f.store.activation(workId)).toMatchObject({ status: 'done' })
    expect(f.store.registry(botId)).toMatchObject({ failureStreak: 0 })
    // Carried on once: later ticks send nothing more.
    await f.tickSchedules(new Date(Date.parse(later) + 5 * 60_000))
    expect(f.store.dispatches(workId)).toHaveLength(4)
  })

  it('Stop wins: stopped work never carries on after the reset', async () => {
    await f.bots.reconcileOnStartup()
    const until = new Date(f.clock.now + HOUR).toISOString()
    const { workId } = await work()
    await limitedOut(workId, until)
    expect(await f.bots.service.workStop(botId, workId, 'local')).toEqual({ stopped: true })
    f.limited.clear()
    await f.tickSchedules(new Date(Date.parse(until) + 60_000))
    expect(f.store.activation(workId)).toMatchObject({ status: 'cancelled' })
    expect(f.store.dispatch(workId, 3)!.runId).toBeNull()
    expect(f.store.dispatches(workId)).toHaveLength(3)
  })

  it('survives a restart: the pause is kept, and the work carries on once after the reset', async () => {
    await f.bots.reconcileOnStartup()
    const until = new Date(f.clock.now + HOUR).toISOString()
    const { workId } = await work()
    await limitedOut(workId, until)
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush()
    expect(f.store.activation(workId)).toMatchObject({ status: 'blocked', endReason: 'usage_limit' })
    expect(f.store.dispatch(workId, 3)!.runId).toBeNull()
    f.limited.clear()
    f.clock.now = Date.parse(until) + 60_000
    await f.bots.maintain(new Date(f.clock.now))
    await flush()
    const sent = f.store.dispatch(workId, 3)!.runId
    expect(sent).not.toBeNull()
    await f.bots.maintain(new Date(f.clock.now + 60_000))
    expect(f.store.dispatches(workId)).toHaveLength(3)
    expect(f.store.dispatch(workId, 3)!.runId).toBe(sent)
  })
})
