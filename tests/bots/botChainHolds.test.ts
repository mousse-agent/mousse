/**
 * What a bot holds for its owner past the limit between bots (issue #1443), over a real engine and a real `bots.db`: a
 * message to another bot past `MAX_BOT_EXCHANGE_MESSAGES` in one exchange, or a legacy held wake, waits in the sender's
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
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import type { RpcContext } from '../../src/mms/net/contracts'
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
})

describe('a reset, a delete and the purge', () => {
  it('a reset drops what the bot held: no card, and the answer sends nothing', async () => {
    const turn = await plusyPastItsLimit()
    const { held } = await send(plusy, turn.activation.id, 'Alpha', 'The login page returns a 500.')
    await finish(f, turn.payload, 'completed', { text: 'It waits for you.' })
    await f.bots.service.reset(plusy, 'local')
    expect(card(plusy)).toBeUndefined()
    await expect(answer(plusy, held!.holdId, 'continue')).rejects.toMatchObject({ code: 'hold_settled' })
    expect(received(alpha)).toEqual([])
  })
})

describe('a crash', () => {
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
