/**
 * What a bot holds for its owner past the limit between bots (issue #1443), over a real engine and a real `bots.db`: a
 * message to another bot past `MAX_BOT_EXCHANGE_MESSAGES` in one exchange, or the same wake set again, waits in the sender's
 * chat for the owner's Continue or Stop instead of being refused.
 *
 * What each case covers:
 * - a held message: what the bot is told, the card, nothing sent; Continue sends them in order and renews the budget
 * - Stop: nothing sent, a line the bot reads in its chat; a second answer, or one for another bot, is `hold_settled`
 * - an answer covers what was held when it came: what the bot holds while Continue sends waits under a new card
 * - a held wake: never set again beside it, even after the owner writes
 * - a reset, a delete and the purge: what was held goes, and nothing can send it
 * - a crash: what is held survives a restart, and Continue after a crash midway sends each message once
 * - who may answer: only a person at a Mousse window, on this computer or on another device (#2045), never the CLI or an
 *   agent; another device's answer only with its router's person mark, and a stale batch refused before it is taken
 * - two devices at once: an answer that meets one still sending is `hold_settled` before it is taken, never uncertain
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotChainHold } from '../../src/mms/bots/store/BotStore'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import type { RpcContext } from '../../src/mms/net/contracts'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { MAX_SAME_WAKES } from '../../src/shared/bots/personal/wakes'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture, atExchangeLimit } from './botFixture'

let f: BotFixture
let plusy: string
let alpha: string

beforeEach(async () => {
  f = botFixture()
  await f.bots.reconcileOnStartup()
  plusy = (await createBot(f, { name: 'Plusy', description: 'Test the app and report what breaks.', reply: 'Hello.' })).botId
  alpha = (await createBot(f, { name: 'Alpha', description: 'Keep track of bugs.', reply: 'Hello.' })).botId
})
afterEach(() => f.close())

const tools = new Map(botTools(() => ({ host: f.bots.tools })).map((tool) => [tool.name, tool]))
async function tool(name: string, prepared: PreparedBotTurn, threadId: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const ctx = {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: prepared.authority },
    toolCallId: `call-${Math.random()}`,
    signal: new AbortController().signal,
    transport: 'mcp'
  } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

const send = (from: string, turn: string, to: string, message: string) => f.bots.tools.bots!.send(from, turn, { to, message })
/** The rows other bots' messages left in `botId`'s chat, as their text. */
const received = (botId: string) => chatOf(f, botId).filter((message) => message.id.startsWith('bm_botmsg_')).map((message) => message.text)
const card = (botId: string) => f.bots.service.list().bots.find((bot) => bot.id === botId)!.chainHold
const answer = (botId: string, holdId: string, choice: 'continue' | 'stop') => f.bots.service.answerChainHold(botId, holdId, choice)

/**
 * Plusy past its limit: its owner asked Alpha to report, Alpha told Plusy, and the turn that message started runs in
 * Plusy's chat as the last of a long exchange between bots (`atExchangeLimit`).
 */
async function plusyPastItsLimit() {
  await f.bots.service.chatSend({ botId: alpha, text: 'Tell Plusy everything.', clientRequestId: 'm1' })
  const told = await start(f, f.store.laneActivations(alpha, 'chat', ['running'])[0]!.id)
  await send(alpha, f.store.laneActivations(alpha, 'chat', ['running'])[0]!.id, 'Plusy', 'Finding 1.')
  await finish(f, told.payload, 'completed', { text: 'Told Plusy.' })
  await flush()
  const activation = f.store.laneActivations(plusy, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
  atExchangeLimit(f, activation.id)
  return { activation, ...(await start(f, activation.id)) }
}

describe('a message past the limit waits for the owner', () => {
  it('is held, not refused: the bot is told it waits, the chat shows Continue and Stop, and Continue sends them in order and lets it go on', async () => {
    const turn = await plusyPastItsLimit()
    const held = JSON.parse((await tool('bot_send', turn.prepared, turn.payload.threadId, { bot: 'Alpha', message: 'First: the login page returns a 500.' })).text)
    expect(held).toMatchObject({ status: 'held', to: 'Alpha', holdId: expect.stringMatching(/^bhold_/), note: expect.stringContaining('Continue and Stop') })
    // What it sends next waits behind it; the same words again join it (issue #2044).
    const second = await send(plusy, turn.activation.id, 'Alpha', 'Second: signup fails too.')
    expect(second).toMatchObject({ to: 'Alpha', held: { holdId: expect.any(String) } })
    expect(await send(plusy, turn.activation.id, 'Alpha', 'Second: signup fails too.')).toEqual({ to: 'Alpha', held: second.held, replayed: true, joined: true })
    expect(received(alpha)).toEqual([])
    expect(card(plusy)).toEqual({ holdId: held.holdId, held: 2, to: ['Alpha'], wakes: 0 })
    expect(f.bots.service.list().bots.find((bot) => bot.id === plusy)!.needsOwner).toBe(true)

    // The owner taps Continue a moment later.
    f.clock.now += 1_000
    expect(await answer(plusy, held.holdId, 'continue')).toEqual({ sent: 2, stopped: 0, failed: 0 })
    expect(received(alpha)).toEqual([expect.stringContaining('First: the login page'), expect.stringContaining('Second: signup fails')])
    expect(card(plusy)).toBeUndefined()
    // Continue started the exchange again, so the turn that was past the limit may go on.
    expect(await send(plusy, turn.activation.id, 'Alpha', 'Third: and the logout button.')).toEqual({ to: 'Alpha' })
    // What Continue sent, and what the turn sent after it, each open a new exchange (chain 1), so Alpha may answer them.
    const fromPlusy = f.store.listActivations(alpha).filter((row) => row.idempotencyKey.startsWith('botmsg:'))
    expect(fromPlusy.map((row) => row.trigger)).toEqual([0, 1, 2].map(() => expect.objectContaining({ fromBot: expect.objectContaining({ chain: 1 }) })))
    // A second answer to the same card does nothing.
    await expect(answer(plusy, held.holdId, 'stop')).rejects.toMatchObject({ code: 'hold_settled' })
  })

  it('Stop sends nothing and leaves the bot a line in its chat; a stale or another bot\'s batch is hold_settled', async () => {
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    await expect(answer(alpha, held!.holdId, 'continue')).rejects.toMatchObject({ code: 'hold_settled' })
    await expect(answer(plusy, 'bhold_unknown', 'continue')).rejects.toMatchObject({ code: 'hold_settled' })
    expect(await answer(plusy, held!.holdId, 'stop')).toEqual({ sent: 0, stopped: 1, failed: 0 })
    expect(received(alpha)).toEqual([])
    expect(chatOf(f, plusy).find((message) => message.id === `bm_chainhold_${held!.holdId}`)).toMatchObject({ author: 'bot', kind: 'notice', text: 'Not sent, as you chose Stop: the message to Alpha.' })
    expect(card(plusy)).toBeUndefined()
    await expect(answer(plusy, held!.holdId, 'continue')).rejects.toMatchObject({ code: 'hold_settled' })
    expect(received(alpha)).toEqual([])
  })

  it('the same message again while it waits joins it: the repeat\'s key replays that one message after Continue', async () => {
    const turn = await plusyPastItsLimit()
    const keyed = (requestKey: string, message = 'Signup fails.') => f.bots.tools.bots!.send(plusy, turn.activation.id, { to: 'Alpha', message, requestKey })
    const first = (await keyed('k1')).held!
    const repeat = JSON.parse((await tool('bot_send', turn.prepared, turn.payload.threadId, { bot: 'Alpha', message: 'Signup fails.' })).text)
    expect(repeat).toMatchObject({ status: 'held', holdId: first.holdId, joined: true, note: expect.stringContaining('joined it') })
    expect(await keyed('k2')).toEqual({ to: 'Alpha', held: first, replayed: true, joined: true })
    // The repeat's key names that message: other words under it are a conflict, not the held one's answer.
    await expect(keyed('k2', 'Login fails.')).rejects.toMatchObject({ code: 'client_request_id_conflict' })
    expect(card(plusy)).toMatchObject({ held: 1 })
    expect(await answer(plusy, first.holdId, 'continue')).toEqual({ sent: 1, stopped: 0, failed: 0 })
    expect(await keyed('k2')).toEqual({ to: 'Alpha', replayed: true, joined: true })
    expect(received(alpha)).toEqual([expect.stringContaining('Signup fails.')])
  })

  it('a hold never blocks the bot for good: a new exchange (the owner wrote) sends now, even the same words, while the old one waits', async () => {
    const turn = await plusyPastItsLimit()
    const first = (await send(plusy, turn.activation.id, 'Alpha', 'Signup fails.')).held!
    await finish(f, turn.payload, 'completed', { text: 'Held.' })
    await f.bots.service.chatSend({ botId: plusy, text: 'Tell Alpha again.', clientRequestId: 'o1' })
    const next = f.store.laneActivations(plusy, 'chat', ['running'])[0]!
    await start(f, next.id)
    expect(await send(plusy, next.id, 'Alpha', 'Signup fails.')).toEqual({ to: 'Alpha' })
    expect(received(alpha)).toEqual([expect.stringContaining('Signup fails.')])
    // The old exchange's message still waits for Continue or Stop.
    expect(card(plusy)).toMatchObject({ holdId: first.holdId, held: 1 })
  })

  it('one held before holds knew their chain is never joined: the same words are still refused, so Continue sends one', async () => {
    const turn = await plusyPastItsLimit()
    const first = (await send(plusy, turn.activation.id, 'Alpha', 'Signup fails.')).held!
    // As an older version kept it, without `budgetFrom`.
    const hold = f.store.chainHold(first.holdId)!
    const { budgetFrom: _dropped, ...legacy } = hold.payload as { budgetFrom?: number }
    f.store.updateHeldChainStep(first.holdId, legacy)
    await expect(send(plusy, turn.activation.id, 'Alpha', 'Signup fails.')).rejects.toMatchObject({ code: 'bot_message_loop' })
    expect(card(plusy)).toMatchObject({ held: 1 })
    expect(await answer(plusy, first.holdId, 'continue')).toEqual({ sent: 1, stopped: 0, failed: 0 })
    expect(received(alpha)).toEqual([expect.stringContaining('Signup fails.')])
  })

  it('a bot it was for that is gone by Continue: nothing is sent, and the bot reads why', async () => {
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    f.bots.pauseBot(alpha)
    expect(await answer(plusy, held!.holdId, 'continue')).toEqual({ sent: 0, stopped: 0, failed: 1 })
    expect(chatOf(f, plusy).find((message) => message.id === `bm_chainhold_${held!.holdId}`)?.text).toBe('Continue could not send the message to Alpha: Alpha is paused.')
    expect(received(alpha)).toEqual([])
  })
})

describe('what an answer covers', () => {
  it('Continue sends only what was held when the owner clicked: a message held while it sends waits under a new card', async () => {
    const turn = await plusyPastItsLimit()
    const first = (await send(plusy, turn.activation.id, 'Alpha', 'First.')).held!
    await send(plusy, turn.activation.id, 'Alpha', 'Second.')
    // While Continue sends the first, Plusy's turn sends a third: it waits behind the second, still held.
    const engine = f.bots as unknown as { continueHeld(hold: BotChainHold): Promise<boolean> }
    const continueHeld = engine.continueHeld.bind(f.bots)
    let third: { held?: { holdId: string } } | undefined
    engine.continueHeld = async (hold) => {
      const sent = await continueHeld(hold)
      third ??= await send(plusy, turn.activation.id, 'Alpha', 'Third.')
      return sent
    }
    expect(await answer(plusy, first.holdId, 'continue')).toEqual({ sent: 2, stopped: 0, failed: 0 })
    expect(received(alpha)).toEqual([expect.stringContaining('First.'), expect.stringContaining('Second.')])
    expect(third?.held).toBeDefined()
    expect(card(plusy)).toEqual({ holdId: third!.held!.holdId, held: 1, to: ['Alpha'], wakes: 0 })
  })

  it('a held wake is never set again beside it: not after the owner writes, and Continue sets one', async () => {
    const turnOf = async (text: string, id: string) => {
      await f.bots.service.chatSend({ botId: plusy, text, clientRequestId: id })
      const activation = f.store.laneActivations(plusy, 'chat', ['running'])[0]!
      return { activation, ...(await start(f, activation.id)) }
    }
    const due = () => new Date(f.clock.now + 5 * 60_000).toISOString()
    const wake = (from: string) => f.bots.tools.wakes!.add(plusy, from, { brief: 'Check the deploy.', dueAt: due() })
    let turn = await turnOf('Keep checking the deploy', 'w1')
    for (let n = 0; n < MAX_SAME_WAKES; n += 1) await wake(turn.activation.id)
    const held = await wake(turn.activation.id) as { held: { holdId: string } }
    expect(held.held.holdId).toMatch(/^bhold_/)
    await finish(f, turn.payload, 'completed', { text: 'Watching.' })
    // The owner writes: the count starts again, the held one still waits.
    f.clock.now += 60_000
    turn = await turnOf('Any news?', 'w2')
    const count = f.store.wakesSetSince(plusy, '').length
    await expect(wake(turn.activation.id)).rejects.toThrow('already waits for your owner')
    expect(await answer(plusy, held.held.holdId, 'continue')).toEqual({ sent: 1, stopped: 0, failed: 0 })
    expect(f.store.wakesSetSince(plusy, '').length).toBe(count + 1)
  })

  it('a wake held in a turn held to another device keeps that device through Continue: the turn it starts is held to it', async () => {
    await f.bots.service.chatSend({ botId: plusy, text: 'From my phone: keep checking the deploy', clientRequestId: 'p1', from: { limit: 'ask', node: 'n_phone' } })
    const activation = f.store.laneActivations(plusy, 'chat', ['running'])[0]!
    const turn = await start(f, activation.id)
    const due = new Date(f.clock.now + 5 * 60_000).toISOString()
    const wake = () => f.bots.tools.wakes!.add(plusy, activation.id, { brief: 'Check the deploy.', dueAt: due })
    for (let n = 0; n < MAX_SAME_WAKES; n += 1) await wake()
    const held = await wake() as { held: { holdId: string } }
    await finish(f, turn.payload, 'completed', { text: 'Watching.' })
    const wakeIds = () => f.store.all('SELECT id FROM bot_reminders WHERE bot_id = ? AND wake = 1', plusy).map((row) => String(row.id))
    const before = new Set(wakeIds())
    expect(await answer(plusy, held.held.holdId, 'continue')).toEqual({ sent: 1, stopped: 0, failed: 0 })
    const set = wakeIds().filter((id) => !before.has(id))
    expect(set).toHaveLength(1)
    expect(f.store.reminder(set[0]!)!.device).toEqual({ limit: 'ask', node: 'n_phone' })
  })
})

describe('a reset, a delete and the purge', () => {
  it('a reset drops what the bot held: no card, and the answer sends nothing', async () => {
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    await finish(f, turn.payload, 'completed', { text: 'It waits for you.' })
    await f.bots.service.reset(plusy)
    expect(card(plusy)).toBeUndefined()
    await expect(answer(plusy, held!.holdId, 'continue')).rejects.toMatchObject({ code: 'hold_settled' })
    expect(received(alpha)).toEqual([])
  })

  it('a delete removes its rows, and so does the purge 30 days on', async () => {
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    await finish(f, turn.payload, 'completed', { text: 'It waits for you.' })
    await f.bots.service.delete(plusy)
    expect(f.store.chainHold(held!.holdId)).toBeUndefined()
    // A row left by a build before this one goes with the purge.
    const left = f.store.holdChainStep(plusy, 'message', { to: alpha, toName: 'Alpha', message: 'Left behind.' })
    f.clock.now += 31 * 24 * 3_600_000
    expect(await f.bots.sweepDeleted()).toContain(plusy)
    expect(f.store.chainHold(left.holdId)).toBeUndefined()
  })
})

describe('a crash', () => {
  it('between the hold and the answer: the card is still there after a restart, and Continue sends it once', async () => {
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    await f.restart({ crashed: true })
    expect(card(plusy)).toMatchObject({ holdId: held!.holdId, held: 1 })
    expect(await answer(plusy, held!.holdId, 'continue')).toEqual({ sent: 1, stopped: 0, failed: 0 })
    await expect(answer(plusy, held!.holdId, 'continue')).rejects.toMatchObject({ code: 'hold_settled' })
    expect(received(alpha)).toEqual([expect.stringContaining('The login page returns a 500.')])
  })

  it('midway through Continue: what went is not sent again, and the rest goes on the next Continue', async () => {
    const turn = await plusyPastItsLimit()
    const first = (await send(plusy, turn.activation.id, 'Alpha', 'First.')).held!
    await send(plusy, turn.activation.id, 'Alpha', 'Second.')
    // Continue sent the first, then Mousse stopped before the second.
    const engine = f.bots as unknown as { continueHeld(hold: BotChainHold): Promise<boolean> }
    expect(await engine.continueHeld(f.store.chainHold(first.holdId)!)).toBe(true)
    await f.restart({ crashed: true })
    expect(received(alpha)).toEqual([expect.stringContaining('First.')])
    // The card now names what still waits; an answer to the old one says it was answered.
    const rest = card(plusy)!
    expect(rest).toMatchObject({ held: 1 })
    await expect(answer(plusy, first.holdId, 'continue')).rejects.toMatchObject({ code: 'hold_settled' })
    expect(await answer(plusy, rest.holdId, 'continue')).toEqual({ sent: 1, stopped: 0, failed: 0 })
    expect(received(alpha)).toEqual([expect.stringContaining('First.'), expect.stringContaining('Second.')])
  })
})

describe('who may answer', () => {
  const base = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } }

  it('only a person at a window on this computer: never the CLI, an agent, MCP or another device', async () => {
    const domains = new DomainHandlerRegistry()
    registerPersonalBotMethods(domains, () => f.bots.service)
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    const params = { botId: plusy, holdId: held!.holdId, answer: 'continue' }
    const callers = [
      ...['cli', 'agent', 'mcp', undefined].map((clientType) => ({ connection: { ...base.connection, clientType } })),
      { connection: { ...base.connection, clientType: 'gui', bridgeCaller: { node: 'phone' } } }
    ]
    for (const caller of callers) await expect(domains.dispatch(caller as unknown as HandlerContext, 'bots.chainHold.answer', params)).rejects.toMatchObject({ code: 'forbidden' })
    expect(card(plusy)).toMatchObject({ holdId: held!.holdId })
    expect(received(alpha)).toEqual([])
    const gui = { connection: { ...base.connection, clientType: 'gui' } } as unknown as HandlerContext
    await expect(domains.dispatch(gui, 'bots.chainHold.answer', { ...params, answer: 'maybe' })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await domains.dispatch(gui, 'bots.chainHold.answer', params)).toEqual({ sent: 1, stopped: 0, failed: 0 })
  })

  it('another device answers through its remote row, as a person only, and once', async () => {
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach: { level: () => 'use', canReach: () => true } })
    const row = methods.find((method) => method.method === 'bots.chainHold.answer')!
    const caller = { caller: { node: 'n_phone', user: 'u' } } as unknown as RpcContext
    const call = async (params: Record<string, unknown>) => {
      const valid = row.validate!(params)
      row.authorize?.(valid, caller)
      await row.authorizeNew?.(valid, caller)
      return row.handle(valid, caller)
    }
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    const params = { botId: plusy, holdId: held!.holdId, answer: 'continue' }
    // Without the mark a device's router sets only for a person's window, or with any other value: refused, nothing sent.
    await expect(call(params)).rejects.toMatchObject({ code: 'bad_request' })
    for (const mark of [{ window: 'agent' }, { window: true }])
      await expect(call({ ...params, ...mark })).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'person_only' } })
    expect(received(alpha)).toEqual([])
    expect(await call({ ...params, window: 'person' })).toEqual({ sent: 1, stopped: 0, failed: 0 })
    expect(received(alpha)).toEqual([expect.stringContaining('The login page returns a 500.')])
    // Again, or from another device: settled already, refused before the call is taken, and nothing is sent twice.
    await expect(call({ ...params, window: 'person' })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'hold_settled' } })
    expect(received(alpha)).toHaveLength(1)
  })

  it('an answer from a second device while the first still sends is refused before it is taken, not left uncertain', async () => {
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach: { level: () => 'use', canReach: () => true } })
    const row = methods.find((method) => method.method === 'bots.chainHold.answer')!
    const caller = { caller: { node: 'n_phone', user: 'u' } } as unknown as RpcContext
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    await send(plusy, turn.activation.id, 'Alpha', 'Signup fails too.')
    // The first answer's Continue waits on the receiving bot (its start, say) with what it took still `held`.
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const engine = f.bots as unknown as { continueHeld: (hold: BotChainHold) => Promise<boolean> }
    const real = engine.continueHeld.bind(engine)
    const spy = vi.spyOn(engine, 'continueHeld').mockImplementationOnce(async (hold) => (await gate, real(hold)))
    const first = answer(plusy, held!.holdId, 'continue')
    await vi.waitFor(() => expect(spy).toHaveBeenCalled())
    // The second device's check, run before the call is marked running: a plain refusal, so nothing is uncertain.
    const valid = row.validate!({ botId: plusy, holdId: card(plusy)!.holdId, answer: 'continue', window: 'person' })
    await expect(Promise.resolve().then(() => row.authorizeNew?.(valid, caller))).rejects.toMatchObject({ code: 'conflict', details: { reason: 'hold_settled' } })
    release()
    expect(await first).toEqual({ sent: 2, stopped: 0, failed: 0 })
    expect(received(alpha)).toHaveLength(2)
  })
})
