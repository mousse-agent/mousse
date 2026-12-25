/**
 * Offered messages (issue #2490): while the owner chats from the PC with a bot of the Mac, that bot offers a message for
 * a bot of the PC (`bot_offer`), and the owner sends it from the PC, where the PC keeps it. Two real bot engines and
 * `bots.db`s, one per computer: the Mac's real gate (`remoteBotMethods`) and the PC's real router (`BotRouter`), whose
 * calls to the Mac go one way only, the PC calling. The PC's copy of the Mac bot's chat is what its stream carries to
 * the PC (`fittedBotPage` for the PC as reader).
 *
 * Rows:
 * - on the Mac: an offer only from a chat turn the owner's message from the PC started, the PC having said it takes
 *   offers; any other turn, a computer that takes none (an older PC, or the Mac's own window), a device that lost the
 *   bot, too many in a turn, or words too long are refused with nothing kept; a retry is the same offer
 * - each device's copy of the offer: only the PC's says it is the PC's, and none names a device
 * - on the PC: Send by a person at a window keeps the exact words once, as outside text, starting no turn; a repeat is
 *   the same message; the command line, another computer, a forged or changed offer, another device's offer, a bot made
 *   private or gone, a blocked computer and the hour's limit are each refused with nothing kept; an offer the copy lacks
 *   is read from the Mac, or refused while the Mac is offline; a second Send while one reads it is busy
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { BotRouter, offeredRowId } from '../../src/mms/bridge/routed/BotRouter'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { NetError, newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { fittedBotPage, remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import { BOT_OFFERS_FILE, BotSwitchStore } from '../../src/mms/bots/definitions/BotSwitchStore'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { botMessageFrom } from '../../src/shared/bots/personal/botMessages'
import { OFFERED_ROW_PREFIX, type BotOfferCard } from '../../src/shared/bots/personal/offers'
import { qualifyId } from '../../src/shared/threadRef'
import { botFixture, chatOf, createBot, flush, start, type BotFixture } from './botFixture'

interface Computer {
  node: NodeId
  f: BotFixture
  methods: RpcMethod[]
}

let mac: Computer
let pc: Computer
let loki: string
let alpha: string
let beta: string
let offers: BotSwitchStore
/** What the PC's router learns of the Mac's `bots.chat.send` (`net.info`). */
let macSendVersion: number
/** Whether the Mac reaches its device here: null once the PC no longer reaches Loki there. */
let pcLimitOnMac: 'accept_edits' | null
/** The PC's side: whether it lists Loki, reaches the Mac, blocked it, and its copy of Loki's chat. */
let listed: boolean
let macOnline: boolean
let blocked: Set<string>
let copy: () => unknown[]
let router: BotRouter
const macCalls: string[] = []
/** The Mac's bots whose "Messages from other computers' bots" switch is on: the owner's tags of other computers' bots wait in their outbox. */
const macOpen = new Set<string>()

function computer(options: Parameters<typeof botFixture>[0] = {}): Computer {
  const c = { node: newId('node') as NodeId } as Computer
  c.f = botFixture(options)
  c.methods = remoteBotMethods({ bots: () => c.f.bots.service, deviceLimit: () => 'accept_edits', reach: { level: () => 'use', canReach: () => true } })
  return c
}

/** A call from the PC to the Mac, as the Mac's dispatcher runs a new one. */
async function callMac(name: string, params: Record<string, unknown>): Promise<unknown> {
  macCalls.push(name)
  if (!macOnline) throw translateNetError(new NetError('peer_offline'), { node: mac.node, name: 'Mac mini' }, name) ?? new NetError('peer_offline')
  const context = { caller: { node: pc.node, user: 'usr_owner' }, signal: new AbortController().signal } as unknown as RpcContext
  const method = mac.methods.find((entry) => entry.method === name)
  if (!method) throw new NetError('forbidden')
  const valid = method.validate ? method.validate(params) : params
  method.authorize?.(valid, context)
  await method.authorizeNew?.(valid, context)
  return method.handle(valid, context)
}

/** The PC's copy of Loki's chat, as its stream carries it to the PC. */
const streamCopy = (): unknown[] => fittedBotPage(mac.f.bots.service.chatList(loki, { limit: 100 }), loki, pc.node).messages

const window = { connection: { clientType: 'gui', id: 'w1' } } as unknown as HandlerContext
const cli = { connection: { clientType: 'cli', id: 'c1' } } as unknown as HandlerContext
const otherComputer = { connection: { clientType: 'bridge', id: 'bridge:n', bridgeCaller: { node: 'n', user: 'u' } } } as unknown as HandlerContext

beforeEach(async () => {
  macSendVersion = 3
  pcLimitOnMac = 'accept_edits'
  listed = true
  macOnline = true
  blocked = new Set()
  copy = streamCopy
  macCalls.length = 0
  macOpen.clear()
  mac = computer({ deviceLimit: () => pcLimitOnMac, deviceName: (node) => (node === pc?.node ? 'ANIMATRIX' : undefined), offerAccess: { open: (botId: string) => macOpen.has(botId) } as never })
  pc = { node: newId('node') as NodeId } as Computer
  offers = new BotSwitchStore(join(mac.f.base, 'pc-bots'), BOT_OFFERS_FILE)
  pc.f = botFixture({ offerAccess: offers })
  await mac.f.bots.reconcileOnStartup()
  await pc.f.bots.reconcileOnStartup()
  loki = (await createBot(mac.f, { name: 'Loki', description: 'Watch the Mac builds.', reply: 'Hello.' })).botId
  alpha = (await createBot(pc.f, { name: 'Alpha', description: 'Keep track of bugs.', reply: 'Hello.' })).botId
  beta = (await createBot(pc.f, { name: 'Beta', description: 'Plan the week.', reply: 'Hello.' })).botId
  router = new BotRouter({
    client: { callBot: (_node: NodeId, method: string, params: Record<string, unknown>) => callMac(method, params), botVersions: async () => ({ 'bots.chat.send': macSendVersion }) } as never,
    registry: {
      row: (node: NodeId, botId: string) => (listed && node === mac.node && botId === loki ? { name: 'Loki', node, botId } : undefined),
      rows: () => [],
      onChange: () => () => undefined,
      chats: { open: () => ({ close: () => {} }), live: () => true, writing: () => [], messages: () => copy() }
    } as never,
    localBots: () => pc.f.bots.service,
    online: () => macOnline,
    name: () => 'Mac mini',
    self: () => pc.node,
    enabled: () => true,
    emit: () => undefined,
    blocked: (node) => blocked.has(node),
    // The two computers share one clock: the Mac's fixture's.
    now: () => mac.f.clock.now
  })
})
afterEach(() => {
  mac.f.close()
  pc.f.close()
})

/** One of Loki's tools, called from its running turn as its runtime would. */
async function tool(prepared: PreparedBotTurn, threadId: string, name: string, args: Record<string, unknown>, toolCallId = `call-${Math.random()}`): Promise<{ text: string; isError?: boolean }> {
  const tools = new Map(botTools(() => ({ host: mac.f.bots.tools })).map((entry) => [entry.name, entry]))
  const ctx = { caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId, bot: prepared.authority }, toolCallId, signal: new AbortController().signal, transport: 'mcp' } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

/** The owner writes to Loki from a window of the PC, through its router; Loki's chat turn that message started, running. */
async function ownerFromPc(text: string, id: string) {
  await router.dispatch(window, 'bots.chat.send', { botId: qualifyId(mac.node, loki), text, clientRequestId: id })
  await flush()
  const activation = mac.f.store.laneActivations(loki, 'chat', ['running'])[0]!
  return { activation, ...(await start(mac.f, activation.id)) }
}

const offerOf = (row: { cards?: unknown[] }) => row.cards!.find((card) => (card as { type?: string }).type === 'offer') as BotOfferCard
const keptOnPc = (botId: string) => chatOf(pc.f, botId).filter((message) => message.id.startsWith(OFFERED_ROW_PREFIX))

/** Loki offers `message` in a turn the owner started from the PC; the row as the PC's copy has it. */
async function offered(message = 'The Mac build fails on the login page.', to = 'Alpha') {
  const turn = await ownerFromPc('If the build breaks, tell Alpha.', `m-${Math.random()}`)
  const answer = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message, to })
  expect(answer.isError, answer.text).toBeFalsy()
  const row = (streamCopy() as BotChatMessage[]).filter((entry) => entry.id.startsWith('bm_offer_')).at(-1)!
  return { turn, row, card: offerOf(row) }
}

const send = (ctx: HandlerContext, row: BotChatMessage, card: BotOfferCard, to: string, message = card.message) =>
  router.offerSend(ctx, { botId: qualifyId(mac.node, loki), messageId: row.id, seq: row.seq, offerId: card.offerId, message, to })

describe('the owner sends an offered message from the PC', () => {
  it('a person at a window keeps the exact words once in the bot picked, as outside text, and no turn starts', async () => {
    const { row, card } = await offered('Build 412 fails:\n  login page, step 3.')
    const turnsBefore = pc.f.store.listActivations(alpha).length
    const done = await send(window, row, card, alpha)
    expect(done).toMatchObject({ state: 'delivered', delivered: { to: { botId: alpha, name: 'Alpha' } } })
    expect(done).not.toHaveProperty('replayed')
    const kept = keptOnPc(alpha)
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({ id: offeredRowId(mac.node, loki, card.offerId), author: 'bot', kind: 'notice', text: '**Message from your bot Loki on Mac mini**, sent by you\n\n> Build 412 fails:\n>   login page, step 3.' })
    expect(botMessageFrom(kept[0]!)).toEqual({ name: 'Loki', computer: 'Mac mini', offered: true, message: 'Build 412 fails:\n  login page, step 3.' })
    // The bot's memory keeps it as from outside, and nothing runs.
    expect(pc.f.journal.find((entry) => entry.sourceKey === `bm:${kept[0]!.id}`)).toMatchObject({ external: true, who: 'tool' })
    expect(pc.f.store.listActivations(alpha)).toHaveLength(turnsBefore)

    // Again, from this window or another: the same message. To another bot: refused, naming where it went.
    expect(await send(window, row, card, alpha)).toMatchObject({ state: 'delivered', replayed: true })
    await expect(send(window, row, card, beta)).rejects.toMatchObject({ code: 'offer_sent', details: { to: { botId: alpha, name: 'Alpha' } } })
    expect(keptOnPc(alpha)).toHaveLength(1)
    expect(keptOnPc(beta)).toEqual([])
    // Alpha's chat cleared, and even Alpha deleted: still sent once, never again to Alpha or to another bot.
    await pc.f.bots.service.chatClear(alpha, 'local')
    expect(keptOnPc(alpha)).toEqual([])
    expect(await send(window, row, card, alpha)).toMatchObject({ state: 'delivered', replayed: true })
    await pc.f.bots.service.delete(alpha, 'local')
    await expect(send(window, row, card, beta)).rejects.toMatchObject({ code: 'offer_sent' })
    expect(keptOnPc(beta)).toEqual([])
    // Where it stands, read here alone.
    macCalls.length = 0
    macOnline = false
    expect(router.offerState(window, { botId: qualifyId(mac.node, loki), offerIds: [card.offerId] })).toMatchObject({ delivered: { [card.offerId]: { to: { botId: alpha } } } })
    expect(macCalls).toEqual([])
  })

  it.each([
    ['the command line', cli],
    ['another computer', otherComputer]
  ])('%s sends nothing', async (_who, ctx) => {
    const { row, card } = await offered()
    await expect(send(ctx, row, card, alpha)).rejects.toMatchObject({ code: 'forbidden' })
    expect(keptOnPc(alpha)).toEqual([])
  })
})
